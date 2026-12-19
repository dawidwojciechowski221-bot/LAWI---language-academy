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
      : endLesson(request, env, auth, lessonId);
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

  // Access list lives in the database (table app_users, managed by admins in the app).
  // RLS lets each user read only their own row, so no row means no access.
  const rows = await fetch(`${env.SUPABASE_URL}/rest/v1/app_users?select=email`, {
    headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${jwt}` },
  }).then((r) => (r.ok ? r.json() : []));
  if (!rows.length) throw new HttpError(403, "This account is not allowed");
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
            turn_detection: null, // the client picks manual (push-to-talk) or semantic VAD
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
    rates: RATES,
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

// USD per 1M tokens (gpt-realtime family list prices; cached-input discount ignored,
// so the figure is a slight over-estimate).
const RATES = { audio_in: 32, audio_out: 64, text_in: 4, text_out: 16 };
const SUMMARY_RATES = { in: 0.4, out: 1.6 }; // rough gpt-4.1-mini class pricing

function realtimeCost(u = {}) {
  const n = (k) => Math.max(0, Number(u[k]) || 0);
  return (
    (n("audio_in") * RATES.audio_in + n("audio_out") * RATES.audio_out +
      n("text_in") * RATES.text_in + n("text_out") * RATES.text_out) / 1e6
  );
}

async function endLesson(request, env, { jwt }, lessonId) {
  const body = await request.json().catch(() => ({}));
  const [lesson] = await sb(env, jwt, `lessons?id=eq.${lessonId}&select=started_at,status,mode,topic,path_id,learning_paths(language,level,profile_id)`);
  if (!lesson) throw new HttpError(404, "Lesson not found");
  if (lesson.status === "completed") return json({ already_done: true });

  const endedAt = new Date();
  const wall = Math.max(0, Math.round((endedAt - new Date(lesson.started_at)) / 1000));
  const seconds = Math.min(wall, Math.max(0, Math.round(Number(body.active_seconds) || wall)));
  const path = lesson.learning_paths;
  const usage = body.usage || {};
  const rtCost = realtimeCost(usage);

  const messages = await sb(env, jwt, `messages?lesson_id=eq.${lessonId}&select=role,content&order=id.asc&limit=400`);
  const studentTurns = messages.filter((m) => m.role === "student").length;

  let analysis = null;
  let summaryCost = 0;
  if (studentTurns >= 2) {
    try {
      const r = await analyzeLesson(env, { path, messages });
      analysis = r.analysis;
      summaryCost = r.cost;
    } catch (err) {
      console.error("analysis failed", String(err));
    }
  }

  await sb(env, jwt, `lessons?id=eq.${lessonId}`, {
    method: "PATCH",
    body: JSON.stringify({
      status: "completed",
      ended_at: endedAt.toISOString(),
      duration_seconds: seconds,
      summary: analysis?.summary || null,
    }),
    headers: { Prefer: "return=minimal" },
  });

  const saved = { mistakes: 0, vocabulary: 0, grammar: 0 };
  if (analysis) {
    const pathId = lesson.path_id;
    const mistakes = (analysis.mistakes || []).filter((x) => x?.original).slice(0, 15);
    if (mistakes.length) {
      await sb(env, jwt, "mistakes", {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify(mistakes.map((x) => ({
          path_id: pathId, lesson_id: lessonId,
          category: str(x.category, 40), original: str(x.original, 300),
          correction: str(x.correction, 300), explanation: str(x.explanation, 500),
        }))),
      });
      saved.mistakes = mistakes.length;
    }

    const vocab = (analysis.vocabulary || []).filter((x) => x?.term).slice(0, 25);
    for (const v of vocab) {
      const term = str(v.term, 120);
      const existing = await sb(env, jwt, `vocabulary?path_id=eq.${pathId}&term=eq.${encodeURIComponent(term)}&select=id,times_seen`);
      if (existing.length) {
        await sb(env, jwt, `vocabulary?id=eq.${existing[0].id}`, {
          method: "PATCH", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ times_seen: (existing[0].times_seen || 1) + 1 }),
        });
      } else {
        await sb(env, jwt, "vocabulary", {
          method: "POST", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ path_id: pathId, term, translation: str(v.translation, 200), example: str(v.example, 300) }),
        });
      }
      saved.vocabulary++;
    }

    const topics = (analysis.grammar_topics || []).filter((x) => x?.topic).slice(0, 8);
    for (const g of topics) {
      const topic = str(g.topic, 120);
      const mastery = Math.min(5, Math.max(0, Math.round(Number(g.mastery) || 0)));
      const existing = await sb(env, jwt, `grammar_topics?path_id=eq.${pathId}&topic=eq.${encodeURIComponent(topic)}&select=id`);
      const row = { mastery, last_practiced_at: endedAt.toISOString() };
      if (existing.length) {
        await sb(env, jwt, `grammar_topics?id=eq.${existing[0].id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(row) });
      } else {
        await sb(env, jwt, "grammar_topics", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ path_id: pathId, topic, ...row }) });
      }
      saved.grammar++;
    }

  }

  // progress for today
  const day = endedAt.toISOString().slice(0, 10);
  const minutes = Math.round(seconds / 60);
  const [prog] = await sb(env, jwt, `progress?path_id=eq.${lesson.path_id}&day=eq.${day}&select=id,minutes_studied,words_learned,lessons_completed`);
  if (prog) {
    await sb(env, jwt, `progress?id=eq.${prog.id}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        minutes_studied: prog.minutes_studied + minutes,
        words_learned: prog.words_learned + saved.vocabulary,
        lessons_completed: prog.lessons_completed + 1,
      }),
    });
  } else {
    await sb(env, jwt, "progress", {
      method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ path_id: lesson.path_id, day, minutes_studied: minutes, words_learned: saved.vocabulary, lessons_completed: 1 }),
    });
  }

  // cost log
  const rows = [{
    profile_id: path.profile_id, lesson_id: lessonId, provider: "openai",
    model: env.REALTIME_MODEL || "gpt-realtime-2.1", seconds,
    input_tokens: Math.round((usage.audio_in || 0) + (usage.text_in || 0)),
    output_tokens: Math.round((usage.audio_out || 0) + (usage.text_out || 0)),
    cost_usd: Number(rtCost.toFixed(4)),
  }];
  if (summaryCost) {
    rows.push({ profile_id: path.profile_id, lesson_id: lessonId, provider: "openai", model: "lesson-analysis", seconds: 0, input_tokens: 0, output_tokens: 0, cost_usd: Number(summaryCost.toFixed(4)) });
  }
  await sb(env, jwt, "usage_log", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(rows) });

  return json({
    duration_seconds: seconds,
    cost_usd: Number((rtCost + summaryCost).toFixed(3)),
    analysis,
    saved,
  });
}

const str = (v, n) => (v == null ? null : String(v).slice(0, n));

async function analyzeLesson(env, { path, messages }) {
  const lang = LANGUAGES[path.language] || LANGUAGES.nb;
  const transcript = messages
    .map((m) => `${m.role === "student" ? "UCZEŃ" : "NAUCZYCIEL"}: ${m.content}`)
    .join("\n")
    .slice(-24000);

  const system = `Analizujesz transkrypt lekcji języka ${lang.english} (poziom ucznia ${path.level}), prowadzonej dla Polaka. Zwróć WYŁĄCZNIE JSON o kształcie:
{"summary": string (2-4 zdania po polsku: czego dotyczyła lekcja, co poszło dobrze, nad czym pracować),
 "mistakes": [{"original": string (dokładnie to, co powiedział uczeń), "correction": string, "category": "gramatyka"|"słownictwo"|"szyk zdania"|"wymowa/zapis"|"inne", "explanation": string (po polsku, 1 zdanie)}],
 "vocabulary": [{"term": string (w języku docelowym, forma podstawowa), "translation": string (po polsku), "example": string (krótkie zdanie w języku docelowym)}],
 "grammar_topics": [{"topic": string (po polsku), "mastery": 0-5}],
 "level_suggestion": string|null}
Uwzględniaj tylko prawdziwe błędy ucznia widoczne w transkrypcie (transkrypcja mowy bywa niedokładna, więc pomijaj wątpliwe literówki). Słownictwo: tylko nowe lub trudne słowa, które pojawiły się na lekcji, maks. 15.`;

  const models = [env.SUMMARY_MODEL || "gpt-4.1-mini", "gpt-4o-mini"];
  let lastErr;
  for (const model of models) {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        response_format: { type: "json_object" },
        messages: [{ role: "system", content: system }, { role: "user", content: transcript }],
      }),
    });
    if (!res.ok) { lastErr = `${model}: ${res.status} ${await res.text()}`; continue; }
    const data = await res.json();
    const analysis = JSON.parse(data.choices[0].message.content);
    const u = data.usage || {};
    const cost = ((u.prompt_tokens || 0) * SUMMARY_RATES.in + (u.completion_tokens || 0) * SUMMARY_RATES.out) / 1e6;
    return { analysis, cost };
  }
  throw new Error(lastErr);
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
