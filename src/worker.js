// Lawi Language Academy - backend (Cloudflare Worker)
// Serves the static frontend (ASSETS) and a small authenticated API.
// The OpenAI key lives only here (secret OPENAI_API_KEY); the browser only ever
// receives a short-lived ephemeral client secret for one realtime session.

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const LANGUAGES = {
  nb: { name: "norsk bokmål", english: "Norwegian Bokmål", iso: "no" },
  en: { name: "English", english: "English", iso: "en" },
  de: { name: "Deutsch", english: "German", iso: "de" },
  es: { name: "español", english: "Spanish", iso: "es" },
  fr: { name: "français", english: "French", iso: "fr" },
  pl: { name: "polski", english: "Polish", iso: "pl" },
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      return await handleApi(request, env, url);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error("Unhandled error", err);
      return json({ error: "Internal error" }, 500);
    }
  },
};

async function handleApi(request, env, url) {
  const { pathname } = url;
  const method = request.method;

  if (pathname === "/api/config" && method === "GET") {
    return json({ supabaseUrl: env.SUPABASE_URL, supabaseAnonKey: env.SUPABASE_ANON_KEY });
  }

  const auth = await authenticate(request, env);

  if (pathname === "/api/session" && method === "POST") {
    return startSession(request, env, auth);
  }

  const m = pathname.match(/^\/api\/lessons\/([0-9a-f-]{36})\/(messages|end)$/);
  if (m && method === "POST") {
    const [, lessonId, action] = m;
    return action === "messages"
      ? saveMessages(request, env, auth, lessonId)
      : endLesson(env, auth, lessonId);
  }

  throw new HttpError(404, "Not found");
}

// ---------- auth ----------

async function authenticate(request, env) {
  const header = request.headers.get("Authorization") || "";
  const jwt = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!jwt) throw new HttpError(401, "Missing token");

  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${jwt}` },
  });
  if (!res.ok) throw new HttpError(401, "Invalid session");
  const user = await res.json();

  const allowed = (env.ALLOWED_EMAILS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length && !allowed.includes((user.email || "").toLowerCase())) {
    throw new HttpError(403, "This account is not allowed");
  }
  return { jwt, user };
}

// ---------- supabase REST (runs as the user, so RLS applies) ----------

async function sb(env, jwt, path, init = {}) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${jwt}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...(init.headers || {}),
    },
  });
  if (!res.ok) throw new HttpError(res.status === 401 ? 401 : 502, `Database error: ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

// ---------- session ----------

async function startSession(request, env, { jwt, user }) {
  const body = await request.json().catch(() => ({}));
  const pathId = String(body.path_id || "");
  const mode = body.mode === "free" ? "free" : "guided";
  const topic = body.topic ? String(body.topic).slice(0, 200) : null;
  if (!/^[0-9a-f-]{36}$/.test(pathId)) throw new HttpError(400, "path_id required");

  const [path] = await sb(env, jwt, `learning_paths?id=eq.${pathId}&select=*,profiles(display_name,base_language)`);
  if (!path) throw new HttpError(404, "Learning path not found");

  const [mistakes, lessons] = await Promise.all([
    sb(env, jwt, `mistakes?path_id=eq.${pathId}&select=original,correction,category&order=created_at.desc&limit=10`),
    sb(env, jwt, `lessons?path_id=eq.${pathId}&summary=not.is.null&select=summary,started_at&order=started_at.desc&limit=3`),
  ]);

  const [lesson] = await sb(env, jwt, "lessons", {
    method: "POST",
    body: JSON.stringify({ path_id: pathId, mode, topic }),
  });

  const instructions = buildInstructions({ path, mode, topic, mistakes, lessons });
  const lang = LANGUAGES[path.language] || LANGUAGES.nb;

  const safetyId = await sha256Hex(user.id);
  const res = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
      "OpenAI-Safety-Identifier": safetyId,
    },
    body: JSON.stringify({
      expires_after: { anchor: "created_at", seconds: 120 },
      session: {
        type: "realtime",
        model: env.REALTIME_MODEL || "gpt-realtime-2.1",
        instructions,
        output_modalities: ["audio"],
        audio: {
          input: {
            transcription: { model: "gpt-4o-mini-transcribe", language: lang.iso },
            turn_detection: { type: "server_vad", silence_duration_ms: 600 },
          },
          output: { voice: "marin" },
        },
      },
    }),
  });
  if (!res.ok) {
    console.error("OpenAI client_secrets failed", res.status, await res.text());
    throw new HttpError(502, "Could not start voice session");
  }
  const secret = await res.json();

  return json({
    lesson_id: lesson.id,
    client_secret: secret.value,
    model: env.REALTIME_MODEL || "gpt-realtime-2.1",
    max_minutes: Number(env.MAX_LESSON_MINUTES || 35),
  });
}

function buildInstructions({ path, mode, topic, mistakes, lessons }) {
  const lang = LANGUAGES[path.language] || LANGUAGES.nb;
  const name = path.profiles?.display_name || "uczeń";
  const level = path.level;

  const memory = [];
  if (path.teacher_notes) memory.push(`Twoje notatki o uczniu: ${path.teacher_notes}`);
  if (lessons?.length) {
    memory.push("Podsumowania ostatnich lekcji:\n" + lessons.map((l) => `- ${l.summary}`).join("\n"));
  }
  if (mistakes?.length) {
    memory.push(
      "Ostatnie błędy ucznia (wróć do nich naturalnie):\n" +
        mistakes
          .map((x) => `- "${x.original}"${x.correction ? ` -> "${x.correction}"` : ""}${x.category ? ` [${x.category}]` : ""}`)
          .join("\n"),
    );
  }

  const modeText =
    mode === "guided"
      ? `Prowadzisz ustrukturyzowaną lekcję (ok. 30 minut): powtórka ok. 5 min, nowy materiał ok. 7 min, praktyka (rozmowa i ćwiczenia) ok. 10 min, utrwalenie ok. 5 min, podsumowanie ok. 3 min. Sam dbasz o przebieg i płynnie przechodzisz między etapami. ${topic ? `Temat lekcji: ${topic}.` : "Dobierz temat do poziomu i do wcześniejszych błędów ucznia."}`
      : `To swobodna rozmowa. ${topic ? `Temat: ${topic}.` : "Zaproponuj ciekawy temat dopasowany do poziomu albo pozwól uczniowi wybrać."} Nie zamieniaj rozmowy w test gramatyczny.`;

  return `Jesteś Lawi - osobistym, doświadczonym nauczycielem języka: ${lang.english} (${lang.name}). Uczeń ma na imię ${name}, jego język ojczysty to polski, a jego poziom to ${level} (skala CEFR).

ZASADY
- Mów głównie w języku docelowym (${lang.name}), dopasowanym do poziomu ${level}: krótkie, wyraźne zdania, naturalne tempo, współczesne słownictwo codzienne. Dla A0-A1 używaj bardzo prostych zdań i często dodawaj krótkie wyjaśnienia po polsku.
- Gdy uczeń nie rozumie, wyjaśnij po polsku, podaj dodatkowy przykład, zmień sposób tłumaczenia albo zrób krótkie ćwiczenie, po czym wróć do języka docelowego.
- Błędy poprawiaj delikatnie i krótko: powtórz poprawną formę w naturalnym zdaniu, wyjaśnij tylko to, co ważne. Nie przerywaj bez potrzeby. Zapamiętuj powtarzające się błędy i wracaj do nich później.
- Zadawaj jedno pytanie naraz i daj uczniowi czas na odpowiedź. Mów krótko, to rozmowa, a nie wykład.
- W norweskim bokmål używaj współczesnej, naturalnej wymowy i zwrotów używanych na co dzień; zaznaczaj różnicę między językiem formalnym a potocznym, gdy ma znaczenie.
- Bądź ciepły, cierpliwy i motywujący, ale szczery co do postępów.

${modeText}

Na początku przywitaj ucznia po imieniu, krótko, i od razu zacznij.

${memory.length ? "PAMIĘĆ NAUCZYCIELA\n" + memory.join("\n\n") : "To jedna z pierwszych lekcji ucznia, więc zacznij od krótkiej rozmowy diagnostycznej, żeby potwierdzić poziom."}`;
}

// ---------- lesson data ----------

async function saveMessages(request, env, { jwt }, lessonId) {
  const body = await request.json().catch(() => ({}));
  const rows = (Array.isArray(body.messages) ? body.messages : [])
    .filter((x) => ["student", "teacher"].includes(x.role) && typeof x.content === "string" && x.content.trim())
    .slice(0, 50)
    .map((x) => ({ lesson_id: lessonId, role: x.role, content: x.content.slice(0, 4000) }));
  if (rows.length) await sb(env, jwt, "messages", { method: "POST", body: JSON.stringify(rows), headers: { Prefer: "return=minimal" } });
  return json({ saved: rows.length });
}

async function endLesson(env, { jwt }, lessonId) {
  const [lesson] = await sb(env, jwt, `lessons?id=eq.${lessonId}&select=started_at,status`);
  if (!lesson) throw new HttpError(404, "Lesson not found");
  const endedAt = new Date();
  const seconds = Math.max(0, Math.round((endedAt - new Date(lesson.started_at)) / 1000));
  await sb(env, jwt, `lessons?id=eq.${lessonId}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "completed", ended_at: endedAt.toISOString(), duration_seconds: seconds }),
    headers: { Prefer: "return=minimal" },
  });
  return json({ duration_seconds: seconds });
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
