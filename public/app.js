import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const $ = (id) => document.getElementById(id);
const LANG_NAMES = { nb: "Norsk (bokmål)", en: "English", de: "Deutsch", es: "Español", fr: "Français", pl: "Polski" };

let supabase;
let session = null;
let currentPath = null;
let currentProfile = null;
let lessonState = null;

let isAdmin = false;
const views = ["login", "setup", "dashboard", "lesson", "summary", "accounts", "password"];
function show(name) {
  for (const v of views) $(`view-${v}`).classList.toggle("hidden", v !== name);
  const inApp = ["setup", "dashboard", "summary", "accounts", "password"].includes(name);
  $("btn-logout").classList.toggle("hidden", name === "login");
  $("btn-password").classList.toggle("hidden", !inApp);
  $("btn-accounts").classList.toggle("hidden", !inApp || !isAdmin);
  window.scrollTo(0, 0);
}

async function init() {
  const cfg = await (await fetch("/api/config")).json();
  supabase = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
  const { data } = await supabase.auth.getSession();
  session = data.session;
  supabase.auth.onAuthStateChange((_e, s) => { session = s; });
  if (!session) return show("login");
  await loadHome();
}

// ---------- auth ----------
$("form-login").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("login-error").textContent = "";
  const { data, error } = await supabase.auth.signInWithPassword({
    email: $("login-email").value.trim(),
    password: $("login-password").value,
  });
  if (error) { $("login-error").textContent = "Nie udało się zalogować."; return; }
  session = data.session;
  await loadHome();
});

$("btn-logout").addEventListener("click", async () => {
  await endLesson(true);
  await supabase.auth.signOut();
  session = null; isAdmin = false; adminChecked = false;
  show("login");
});

// ---------- home / onboarding ----------
async function loadHome() {
  const { data: paths, error } = await supabase
    .from("learning_paths")
    .select("*, profiles(display_name)")
    .eq("active", true)
    .order("created_at", { ascending: true });
  if (error) { show("login"); $("login-error").textContent = "Błąd bazy danych."; return; }
  if (!paths.length) return show("setup");
  currentPath = paths[0];
  currentProfile = currentPath.profiles;
  $("dash-profile").textContent = currentProfile.display_name;
  $("dash-language").textContent = LANG_NAMES[currentPath.language] || currentPath.language;
  $("dash-level").textContent = currentPath.level;

  const { data: last } = await supabase
    .from("lessons").select("started_at, duration_seconds, mode, summary")
    .eq("path_id", currentPath.id).eq("status", "completed")
    .order("started_at", { ascending: false }).limit(1);
  $("dash-last").textContent = last?.length
    ? `${new Date(last[0].started_at).toLocaleString("pl-PL")} (${Math.round((last[0].duration_seconds || 0) / 60)} min)`
    : "Brak odbytych lekcji.";
  $("dash-summary").textContent = last?.[0]?.summary || "";
  $("card-last").classList.toggle("hidden", !last?.length);
  if (!adminChecked) {
    adminChecked = true;
    const { data: adm } = await supabase.rpc("is_admin");
    isAdmin = adm === true;
  }
  show("dashboard");
  loadCost().catch(() => {});
  loadStats().catch(() => {});
}

let adminChecked = false;

async function loadStats() {
  const pid = currentPath.id;
  const [prog, vocab, mist] = await Promise.all([
    supabase.from("progress").select("minutes_studied, lessons_completed").eq("path_id", pid),
    supabase.from("vocabulary").select("id", { count: "exact", head: true }).eq("path_id", pid),
    supabase.from("mistakes").select("id", { count: "exact", head: true }).eq("path_id", pid),
  ]);
  const rows = prog.data || [];
  $("st-lessons").textContent = rows.reduce((a, r) => a + (r.lessons_completed || 0), 0);
  $("st-minutes").textContent = rows.reduce((a, r) => a + (r.minutes_studied || 0), 0);
  $("st-words").textContent = vocab.count ?? 0;
  $("st-mistakes").textContent = mist.count ?? 0;
}

async function loadCost() {
  const since = new Date(); since.setDate(1); since.setHours(0, 0, 0, 0);
  const { data } = await supabase.from("usage_log").select("cost_usd, created_at").gte("created_at", since.toISOString());
  const today = new Date().toDateString();
  let d = 0, m = 0;
  for (const r of data || []) {
    const c = Number(r.cost_usd) || 0;
    m += c;
    if (new Date(r.created_at).toDateString() === today) d += c;
  }
  $("dash-cost").textContent = `Koszt API (szac.): dziś $${d.toFixed(2)}, w tym miesiącu $${m.toFixed(2)}`;
}

$("form-setup").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("setup-error").textContent = "";
  try {
    const { data: profile, error: e1 } = await supabase
      .from("profiles").insert({ owner_id: session.user.id, display_name: $("setup-name").value.trim() })
      .select().single();
    if (e1) throw e1;
    const { error: e2 } = await supabase.from("learning_paths").insert({
      profile_id: profile.id, language: $("setup-language").value, level: $("setup-level").value,
    });
    if (e2) throw e2;
    await loadHome();
  } catch (err) {
    $("setup-error").textContent = "Nie udało się zapisać: " + (err.message || err);
  }
});

// ---------- accounts / password ----------
document.querySelectorAll("[data-back]").forEach((b) => b.addEventListener("click", () => loadHome()));
$("btn-password").addEventListener("click", () => {
  $("pw-new").value = $("pw-new2").value = ""; $("pw-msg").textContent = ""; $("pw-msg").className = "error";
  show("password");
});
$("form-password").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $("pw-msg");
  if ($("pw-new").value !== $("pw-new2").value) { msg.className = "error"; msg.textContent = "Hasła nie są takie same."; return; }
  const { error } = await supabase.auth.updateUser({ password: $("pw-new").value });
  if (error) { msg.className = "error"; msg.textContent = "Nie udało się zmienić hasła: " + error.message; return; }
  msg.className = "error ok"; msg.textContent = "Hasło zmienione.";
  $("pw-new").value = $("pw-new2").value = "";
});

async function renderAccounts() {
  const { data, error } = await supabase.rpc("admin_list_users");
  const ul = $("acc-list"); ul.innerHTML = "";
  if (error) { $("acc-msg").className = "error"; $("acc-msg").textContent = error.message; return; }
  for (const u of data) {
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = u.email;
    if (u.is_admin) { const t = document.createElement("span"); t.className = "tag"; t.textContent = "admin"; label.appendChild(t); }
    li.appendChild(label);
    if (!u.is_admin) {
      const b = document.createElement("button");
      b.className = "danger"; b.textContent = "Odbierz dostęp";
      b.addEventListener("click", async () => {
        if (!confirm(`Odebrać dostęp: ${u.email}? Dane tej osoby zostaną w bazie.`)) return;
        const { error: err } = await supabase.rpc("admin_remove_user", { p_email: u.email });
        if (err) { $("acc-msg").className = "error"; $("acc-msg").textContent = err.message; return; }
        renderAccounts();
      });
      li.appendChild(b);
    }
    ul.appendChild(li);
  }
}
$("btn-accounts").addEventListener("click", async () => {
  $("acc-msg").textContent = ""; $("acc-msg").className = "error";
  show("accounts");
  await renderAccounts();
});
$("form-account").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $("acc-msg");
  const { error } = await supabase.rpc("admin_add_user", { p_email: $("acc-email").value, p_password: $("acc-password").value });
  if (error) { msg.className = "error"; msg.textContent = error.message; return; }
  msg.className = "error ok"; msg.textContent = `Dodano konto: ${$("acc-email").value.trim().toLowerCase()}`;
  $("acc-email").value = $("acc-password").value = "";
  renderAccounts();
});

// ---------- lesson ----------
$("btn-start-guided").addEventListener("click", () => startLesson("guided"));
$("btn-start-free").addEventListener("click", () => startLesson("free"));
$("btn-end").addEventListener("click", () => endLesson(false));
$("btn-pause").addEventListener("click", () => togglePause());
$("btn-talk").addEventListener("click", () => toggleTalk());
$("btn-mode").addEventListener("click", () => {
  if (!lessonState) return;
  lessonState.manual = !lessonState.manual;
  try { localStorage.setItem("lawi-manual", lessonState.manual ? "1" : "0"); } catch {}
  if (lessonState.speaking) finishTalk(false);
  applyMode();
});
$("btn-sum-back").addEventListener("click", () => loadHome());
document.addEventListener("keydown", (e) => {
  if (e.code === "Space" && lessonState && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) {
    e.preventDefault();
    toggleTalk();
  }
});

const send = (obj) => { try { if (lessonState?.dc.readyState === "open") lessonState.dc.send(JSON.stringify(obj)); } catch {} };
const setMic = (on) => { const t = lessonState?.stream.getAudioTracks()[0]; if (t) t.enabled = on; };

// Manual mode = the learner says explicitly when a turn starts and ends (no cut-offs while thinking).
// Auto mode = semantic VAD with low eagerness (waits longer before answering).
function applyMode() {
  const st = lessonState; if (!st) return;
  st.speaking = false;
  send({ type: "session.update", session: { type: "realtime", audio: { input: {
    turn_detection: st.manual ? null : { type: "semantic_vad", eagerness: "low" },
  } } } });
  setMic(!st.manual && !st.paused);
  $("btn-mode").textContent = st.manual ? "Tryb: ręczny" : "Tryb: automatyczny";
  renderTalk();
}

function renderTalk() {
  const st = lessonState; if (!st) return;
  const b = $("btn-talk");
  b.classList.toggle("hidden", !st.manual);
  b.disabled = st.paused;
  b.classList.toggle("live", st.speaking);
  b.textContent = st.speaking ? "Skończyłem mówić" : "Mów";
  $("talk-hint").textContent = st.manual
    ? (st.speaking ? "Słucham… myśl spokojnie, kliknij (lub Spacja), gdy skończysz." : "Kliknij (lub Spacja), gdy chcesz odpowiedzieć. Nauczyciel poczeka.")
    : "Tryb automatyczny: nauczyciel czeka dłużej, ale może odpowiedzieć w przerwie.";
}

function interruptTeacher() {
  if (lessonState?.teacherActive) send({ type: "response.cancel" });
  send({ type: "output_audio_buffer.clear" });
}

function toggleTalk() {
  const st = lessonState; if (!st || !st.manual || st.paused) return;
  if (!st.speaking) {
    interruptTeacher();
    send({ type: "input_audio_buffer.clear" });
    setMic(true);
    st.speaking = true;
    renderTalk();
  } else {
    finishTalk(true);
  }
}

function finishTalk(respond) {
  const st = lessonState; if (!st) return;
  setMic(false);
  st.speaking = false;
  if (respond) {
    send({ type: "input_audio_buffer.commit" });
    send({ type: "response.create" });
  } else {
    send({ type: "input_audio_buffer.clear" });
  }
  renderTalk();
}

function togglePause() {
  const st = lessonState; if (!st) return;
  if (!st.paused) {
    st.paused = true;
    st.pausedAt = Date.now();
    if (st.speaking) finishTalk(false);
    setMic(false);
    interruptTeacher();
    if (!st.manual) send({ type: "session.update", session: { type: "realtime", audio: { input: { turn_detection: null } } } });
    $("btn-pause").textContent = "Wznów";
    $("lesson-status").textContent = "Pauza";
  } else {
    st.pausedTotal += Date.now() - st.pausedAt;
    st.paused = false;
    $("btn-pause").textContent = "Pauza";
    $("lesson-status").textContent = "Rozmawiasz z nauczycielem";
    applyMode();
    send({ type: "response.create", response: { instructions: "Uczeń wrócił z krótkiej pauzy. W jednym zdaniu nawiąż do ostatniego pytania lub tematu i poczekaj na jego odpowiedź." } });
  }
  renderTalk();
}

function addMessage(role, text) {
  const el = document.createElement("div");
  el.className = `msg ${role}`;
  el.textContent = text;
  const box = $("transcript");
  box.appendChild(el);
  box.scrollTop = box.scrollHeight;
  return el;
}

async function api(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
    body: JSON.stringify(body || {}),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
  return res.json();
}

async function startLesson(mode) {
  $("dash-error").textContent = "";
  $("btn-start-guided").disabled = $("btn-start-free").disabled = true;
  try {
    // Ask for the mic first, in direct response to the click.
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const topic = $("dash-topic").value.trim() || undefined;
    const info = await api("/api/session", { path_id: currentPath.id, mode, topic });

    $("transcript").innerHTML = "";
    $("lesson-error").textContent = "";
    $("lesson-mode").textContent = mode === "guided" ? "Lekcja prowadzona" : "Swobodna rozmowa";
    $("lesson-status").textContent = "Łączenie…";
    $("lesson-status").classList.add("pulse");
    $("btn-pause").textContent = "Pauza";
    $("lesson-cost").textContent = "≈ $0.00";
    show("lesson");

    const pc = new RTCPeerConnection();
    const audio = document.createElement("audio");
    audio.autoplay = true;
    pc.ontrack = (e) => { audio.srcObject = e.streams[0]; };
    pc.addTrack(stream.getAudioTracks()[0], stream);
    const dc = pc.createDataChannel("oai-events");

    lessonState = {
      id: info.lesson_id, pc, dc, stream, audio,
      startedAt: Date.now(), pending: [], teacherEl: null, ending: false,
      maxMs: info.max_minutes * 60_000,
      rates: info.rates,
      manual: (() => { try { return localStorage.getItem("lawi-manual") !== "0"; } catch { return true; } })(),
      speaking: false, paused: false, pausedAt: 0, pausedTotal: 0, teacherActive: false,
      usage: { audio_in: 0, text_in: 0, audio_out: 0, text_out: 0 },
    };
    setMic(false); // nothing is sent until the mode is applied
    lessonState.timer = setInterval(tick, 1000);
    lessonState.flush = setInterval(flushMessages, 5000);

    dc.addEventListener("open", () => {
      // Quick turns for conversation; the teacher speaks first.
      dc.send(JSON.stringify({ type: "session.update", session: { type: "realtime", reasoning: { effort: "minimal" } } }));
      applyMode();
      dc.send(JSON.stringify({ type: "response.create" }));
      $("lesson-status").textContent = "Rozmawiasz z nauczycielem";
      $("lesson-status").classList.remove("pulse");
    });
    dc.addEventListener("message", (e) => onEvent(JSON.parse(e.data)));
    pc.addEventListener("connectionstatechange", () => {
      if (["failed", "disconnected", "closed"].includes(pc.connectionState) && lessonState && !lessonState.ending) {
        $("lesson-status").textContent = "Połączenie przerwane";
      }
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const sdpRes = await fetch("https://api.openai.com/v1/realtime/calls", {
      method: "POST",
      body: offer.sdp,
      headers: { Authorization: `Bearer ${info.client_secret}`, "Content-Type": "application/sdp" },
    });
    if (!sdpRes.ok) throw new Error("Nie udało się połączyć z nauczycielem.");
    await pc.setRemoteDescription({ type: "answer", sdp: await sdpRes.text() });
  } catch (err) {
    await cleanup();
    show("dashboard");
    $("dash-error").textContent = err.message || "Błąd uruchamiania lekcji.";
  } finally {
    $("btn-start-guided").disabled = $("btn-start-free").disabled = false;
  }
}

function onEvent(ev) {
  switch (ev.type) {
    case "conversation.item.input_audio_transcription.completed":
      if (ev.transcript?.trim()) {
        addMessage("student", ev.transcript.trim());
        lessonState.pending.push({ role: "student", content: ev.transcript.trim() });
      }
      break;
    case "response.output_audio_transcript.delta":
      if (!lessonState.teacherEl) lessonState.teacherEl = addMessage("teacher", "");
      lessonState.teacherEl.textContent += ev.delta || "";
      $("transcript").scrollTop = $("transcript").scrollHeight;
      break;
    case "response.output_audio_transcript.done":
      if (ev.transcript?.trim()) {
        if (lessonState.teacherEl) lessonState.teacherEl.textContent = ev.transcript.trim();
        else addMessage("teacher", ev.transcript.trim());
        lessonState.pending.push({ role: "teacher", content: ev.transcript.trim() });
      }
      lessonState.teacherEl = null;
      break;
    case "response.created":
      lessonState.teacherActive = true;
      break;
    case "response.done": {
      lessonState.teacherActive = false;
      const u = ev.response?.usage;
      if (u) {
        const U = lessonState.usage;
        U.audio_in += u.input_token_details?.audio_tokens || 0;
        U.text_in += u.input_token_details?.text_tokens || 0;
        U.audio_out += u.output_token_details?.audio_tokens || 0;
        U.text_out += u.output_token_details?.text_tokens || 0;
        $("lesson-cost").textContent = "≈ $" + costOf(U, lessonState.rates).toFixed(2);
      }
      break;
    }
    case "error":
      if (["response_cancel_not_active", "input_audio_buffer_commit_empty"].includes(ev.error?.code)) break;
      console.warn("Realtime error", ev.error);
      $("lesson-error").textContent = ev.error?.message || "Błąd sesji głosowej.";
      break;
  }
}

const costOf = (u, r) => (u.audio_in * r.audio_in + u.audio_out * r.audio_out + u.text_in * r.text_in + u.text_out * r.text_out) / 1e6;
function activeMs() {
  const st = lessonState;
  return Date.now() - st.startedAt - st.pausedTotal - (st.paused ? Date.now() - st.pausedAt : 0);
}

function tick() {
  if (!lessonState) return;
  const elapsed = activeMs();
  const s = Math.floor(elapsed / 1000);
  $("lesson-timer").textContent = `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  if (elapsed >= lessonState.maxMs) endLesson(false); // hard cap protects the API budget
}

async function flushMessages() {
  if (!lessonState || !lessonState.pending.length) return;
  const batch = lessonState.pending.splice(0);
  try { await api(`/api/lessons/${lessonState.id}/messages`, { messages: batch }); }
  catch { lessonState.pending.unshift(...batch); }
}

async function cleanup() {
  if (!lessonState) return;
  const s = lessonState;
  clearInterval(s.timer); clearInterval(s.flush);
  try { s.dc.close(); } catch {}
  try { s.pc.close(); } catch {}
  s.stream.getTracks().forEach((t) => t.stop());
  s.audio.srcObject = null;
  lessonState = null;
}

async function endLesson(silent) {
  if (!lessonState) return;
  const st = lessonState;
  st.ending = true;
  const id = st.id;
  const payload = { usage: st.usage, active_seconds: Math.round(activeMs() / 1000) };
  await flushMessages();
  await cleanup();
  if (silent) { try { await api(`/api/lessons/${id}/end`, payload); } catch {} return; }

  $("sum-meta").textContent = "";
  $("sum-text").textContent = "Zapisuję lekcję i przygotowuję podsumowanie…";
  $("sum-mistakes").innerHTML = ""; $("sum-vocab").innerHTML = "";
  show("summary");
  try {
    const r = await api(`/api/lessons/${id}/end`, payload);
    const a = r.analysis;
    $("sum-meta").textContent = `Czas: ${Math.max(1, Math.round(r.duration_seconds / 60))} min · koszt ≈ $${Number(r.cost_usd).toFixed(2)}`;
    $("sum-text").textContent = a?.summary || "Za mało materiału na podsumowanie (lekcja była bardzo krótka).";
    for (const m of a?.mistakes || []) {
      const li = document.createElement("li");
      li.textContent = `„${m.original}” → „${m.correction || "?"}”${m.explanation ? ` – ${m.explanation}` : ""}`;
      $("sum-mistakes").appendChild(li);
    }
    for (const v of a?.vocabulary || []) {
      const li = document.createElement("li");
      li.textContent = `${v.term} – ${v.translation || ""}${v.example ? ` (${v.example})` : ""}`;
      $("sum-vocab").appendChild(li);
    }
    if (!(a?.mistakes || []).length) { const li = document.createElement("li"); li.textContent = "Brak zapisanych błędów."; $("sum-mistakes").appendChild(li); }
  } catch (err) {
    $("sum-text").textContent = "Lekcja zakończona, ale nie udało się zapisać podsumowania: " + (err.message || err);
  }
}

window.addEventListener("beforeunload", () => { if (lessonState) endLesson(true); });

init().catch((err) => { console.error(err); show("login"); $("login-error").textContent = "Błąd uruchamiania aplikacji."; });
