import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const $ = (id) => document.getElementById(id);
const LANG_NAMES = { nb: "Norsk (bokmål)", en: "English", de: "Deutsch", es: "Español", fr: "Français", pl: "Polski" };

let supabase;
let session = null;
let currentPath = null;
let currentProfile = null;
let lessonState = null;

const views = ["login", "setup", "dashboard", "lesson"];
function show(name) {
  for (const v of views) $(`view-${v}`).classList.toggle("hidden", v !== name);
  $("btn-logout").classList.toggle("hidden", name === "login");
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
  session = null;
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
    .from("lessons").select("started_at, duration_seconds, mode")
    .eq("path_id", currentPath.id).eq("status", "completed")
    .order("started_at", { ascending: false }).limit(1);
  $("dash-last").textContent = last?.length
    ? `Ostatnia lekcja: ${new Date(last[0].started_at).toLocaleString("pl-PL")} (${Math.round((last[0].duration_seconds || 0) / 60)} min)`
    : "Brak odbytych lekcji.";
  show("dashboard");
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

// ---------- lesson ----------
$("btn-start-guided").addEventListener("click", () => startLesson("guided"));
$("btn-start-free").addEventListener("click", () => startLesson("free"));
$("btn-end").addEventListener("click", () => endLesson(false));
$("btn-mute").addEventListener("click", () => {
  if (!lessonState) return;
  const track = lessonState.stream.getAudioTracks()[0];
  track.enabled = !track.enabled;
  $("btn-mute").textContent = track.enabled ? "Wycisz mikrofon" : "Włącz mikrofon";
});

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
    $("btn-mute").textContent = "Wycisz mikrofon";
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
    };
    lessonState.timer = setInterval(tick, 1000);
    lessonState.flush = setInterval(flushMessages, 5000);

    dc.addEventListener("open", () => {
      // Quick turns for conversation; the teacher speaks first.
      dc.send(JSON.stringify({ type: "session.update", session: { type: "realtime", reasoning: { effort: "minimal" } } }));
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
    case "error":
      console.warn("Realtime error", ev.error);
      $("lesson-error").textContent = ev.error?.message || "Błąd sesji głosowej.";
      break;
  }
}

function tick() {
  if (!lessonState) return;
  const elapsed = Date.now() - lessonState.startedAt;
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
  lessonState.ending = true;
  const id = lessonState.id;
  await flushMessages();
  await cleanup();
  try { await api(`/api/lessons/${id}/end`); } catch {}
  if (!silent) await loadHome();
}

window.addEventListener("beforeunload", () => { if (lessonState) endLesson(true); });

init().catch((err) => { console.error(err); show("login"); $("login-error").textContent = "Błąd uruchamiania aplikacji."; });
