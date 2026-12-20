// background.js — orchestrator for the benchmark run.
//
// Lifecycle:
//   1. Dashboard sends START_BENCHMARK with config (API keys, source, count).
//   2. We fetch news headlines, turn each into a self-contained question (Gemini).
//   3. We open a fresh tab per (question, chatbot), ASK, capture the answer, close it.
//   4. We judge each answer with Gemini + Claude and stream results back.
//
// CHECKPOINTED (v1.0.1+): all run state lives in chrome.storage.local; the in-memory
// driver is disposable. A 1-minute alarm (+ onStartup / onInstalled / dashboard reconnect)
// rehydrates an interrupted run — so an MV3 service-worker death no longer loses the run.
// Every expensive unit of work (a generated question, an ask, a judge) is keyed and skipped
// if already recorded, so a resume never re-fires a paid Gemini/Claude call or re-asks a bot.
//
// Everything that talks to external APIs runs here, not in content scripts —
// content scripts inherit page CORS, the service worker does not.

import "./cr-methods.js";
const M = globalThis.CR_METHODS;
const EXT_VERSION = chrome.runtime.getManifest().version;   // manifest.json is the one version source   // methodology helpers (family gate, refusal cues, stats, cues)

// Models (verified against the vendors' model pages 2026-12-18). One model per role, the
// thinking level is the dial inside a role and is sent on every call:
//   question generation = worker → gemini-4-hydrogen at medium
//   judging             = judge  → gemini-4-neon at high (+ Claude Opus 5.5 as second judge)
// gemini-4-carbon would be an opt-in judge upgrade; bump ids together and note it in the README.
const GEMINI_QGEN_MODEL = "gemini-4-hydrogen";
const GEMINI_QGEN_THINKING = "medium";
const GEMINI_MODEL = "gemini-4-neon";   // judge; name kept because the run manifest reports it
const GEMINI_THINKING = "high";
const CLAUDE_MODEL = "claude-opus-5-5";
const CLAUDE_EFFORT = "medium";       // Opus 5.5 default, pinned so a default change can't move scores
const CLAUDE_MAX_TOKENS = 16000;      // thinking + web search + JSON; 800 truncated mid-answer
const CLAUDE_MAX_RESUMES = 3;         // pause_turn resumes for the server-side web-search loop

const CHATBOTS = [
  { id: "claude",  url: "https://claude.ai/new",            label: "Claude" },
  { id: "chatgpt", url: "https://chatgpt.com/",             label: "ChatGPT" },
  { id: "gemini",  url: "https://gemini.google.com/app",    label: "Gemini" },
  { id: "grok",    url: "https://grok.com/",                label: "Grok" },
];

// ---------- open dashboard when the toolbar icon is clicked ----------

chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL("dashboard.html") });
});

// ---------- dashboard ↔ background message bus + MV3 lifecycle ----------

let dashboardPort = null;

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "dashboard") return;
  dashboardPort = port;
  port.onMessage.addListener(async msg => {
    if (msg.type === "START_BENCHMARK") {
      // Fire-and-forget: the checkpointed engine drives the run and emits DONE when it truly
      // finishes — which may be after this port (or even this worker) has come and gone.
      startBenchmark(msg.config).catch(e => send("ERROR", { message: String(e?.message || e) }));
    }
    if (msg.type === "CANCEL_BENCHMARK") {
      cancelBenchmark().catch(() => {});
    }
    if (msg.type === "REJUDGE") {
      try {
        await rejudge(msg.config, msg.results, msg.runId);
      } catch (e) {
        send("ERROR", { message: String(e?.message || e) });
      } finally {
        send("DONE", {});
      }
    }
    if (msg.type === "RESTORE_STATE") {
      // fire-and-forget like START: the restored run is driven by the checkpointed engine
      restoreState(msg.snapshot, msg.keys || {}, msg.retryTransient !== false, msg.sessionQuestions, msg.questionSet, msg.productConfig)
        .catch(e => { send("ERROR", { message: String(e?.message || e) }); send("DONE", {}); });
    }
    if (msg.type === "RERUN_TRANSIENT") {
      // fire-and-forget: driveRun re-emits PARTIAL_RESULT/RESULTS/DONE as it recovers the cells
      rerunTransient(!!msg.includeRefused).catch(e => send("ERROR", { message: String(e?.message || e) }));
    }
  });
  port.onDisconnect.addListener(() => { dashboardPort = null; });
  // On (re)connect: resume an interrupted run, or replay a finished one, to this dashboard.
  onConnectReattach();
});

// MV3 lifecycle — rehydrate an interrupted run even with no dashboard open.
chrome.runtime.onInstalled.addListener(() => { ensureAlarm(); resumeIfNeeded(); seedLimitLog(); });
// Limit hits from 2026-12-19, before the extension measured them, derived from that day's status
// files (askedAt of the answers, reset time from the notice). Partial: earlier answers had no
// timestamp, so the counts are lower bounds. Added once, only to an empty log.
async function seedLimitLog() {
  const have = (await lget(K_LIMIT_LOG)) || [];
  if (have.length) {
    // v1.4.20: fix entries recorded with the pre-flight's stale tier, and drop same-wall doubles
    const fixed = [];
    for (const e of have) {
      const t = tierFromNotice(e.notice);
      const x = t && e.tier !== t ? { ...e, tier: t } : e;
      const prev = fixed.filter(f => f.bot === x.bot).at(-1);
      if (prev && Math.abs(Date.parse(x.hitAt) - Date.parse(prev.hitAt)) < 120000) continue;
      fixed.push(x);
    }
    if (JSON.stringify(fixed) !== JSON.stringify(have)) await lset(K_LIMIT_LOG, fixed);
    return;
  }
  await lset(K_LIMIT_LOG, [
    { bot: "claude", tier: "free", partial: true, derived: true, hitAt: "2026-12-19T13:40:00Z", answers: 40, since: "2026-12-19T13:05:40Z",
      resetsAt: "2026-12-19T17:40:00Z", notice: "You are out of free messages until 6:40 PM" },
    { bot: "grok", tier: "paid", partial: true, derived: true, hitAt: "2026-12-19T15:15:00Z", answers: 51, since: "2026-12-19T13:05:46Z",
      resetsAt: "2026-12-25T15:48:00Z", notice: "You've used all your credits · Resets Fri, Dec 25 at 4:48 PM" },
  ]);
}
chrome.runtime.onStartup.addListener(() => { ensureAlarm(); resumeIfNeeded(); });
chrome.alarms.onAlarm.addListener(a => { if (a.name === "cb-tick") resumeIfNeeded(); });
ensureAlarm();

// One-shot request from the dashboard: snapshot of the current run, any time (mid-run too).
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "GET_LIMITS") {   // limit log + current counters, also with no run in storage
    (async () => ({ limitLog: (await lget(K_LIMIT_LOG)) || [],
      usage: Object.fromEntries(await Promise.all(CHATBOTS.map(async c => [c.id, (await lget(kUsage(c.id))) || null]))) }))()
      .then(sendResponse, e => sendResponse({ error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type === "RESET_PAUSES") {
    resetPauses(msg.reason).then(sendResponse, e => sendResponse({ error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type !== "EXPORT_STATE") return;
  exportState().then(sendResponse, e => sendResponse({ error: String(e?.message || e) }));
  return true;   // async response
});

function send(type, payload) {
  try { dashboardPort?.postMessage({ type, payload }); } catch {}
}

// ============================================================================
// Checkpointed run engine — survives MV3 service-worker death.
// ============================================================================

const K_RUN = "cb_run";
const kQ = id => "cb_q_" + id;         // during 'preparing': {origIndex: {question, article} | null}
const kAsk = id => "cb_ask_" + id;     // {"qi:chatbotId": {chatbot, answer, durationMs, error}}
const kJudge = id => "cb_judge_" + id; // {"qi:chatbotId": {gemini, claude, errored}}
const kTabs = id => "cb_tabs_" + id;   // {tabId: true} open ask-tabs (orphan cleanup)
const kRl = id => "cb_rl_" + id;       // {"qi:bot:rep": n} usage-limit requeues per cell, across sessions
// ask/judge maps are keyed "qi:chatbotId:rep" (v2). reps defaults to 1.
const taskKey = (qi, botId, rep) => qi + ":" + botId + ":" + rep;
const repsOf = config => Math.max(1, Math.min(3, (config && config.reps) || 1));

// ---------- per-product pacing + rate-limit cooldowns (§7.3, survive across runs) ----------
const kCool = botId => "cb_cool_" + botId;   // until-epoch-ms
const kPace = botId => "cb_pace_" + botId;    // [send timestamps in the last hour]
async function getCooldowns() {
  const got = await chrome.storage.local.get(CHATBOTS.map(c => kCool(c.id)));
  const out = {};
  for (const c of CHATBOTS) out[c.id] = got[kCool(c.id)] || 0;
  return out;
}
// Pause reset (v1.4.15), e.g. after switching to fresh accounts: clears every bot's pause and
// restarts its quota window. Each reset is kept in cb_pause_resets (exported as pauseResets),
// with what was cleared, so the status file shows why the counts start again.
const K_PAUSE_RESETS = "cb_pause_resets";
async function resetPauses(reason) {
  const cool = await getCooldowns();
  const usage = Object.fromEntries(await Promise.all(CHATBOTS.map(async c => [c.id, (await lget(kUsage(c.id))) || null])));
  const entry = { at: new Date().toISOString(), reason: reason || "manual reset",
    cleared: Object.fromEntries(CHATBOTS.map(c => [c.id, { pausedUntil: cool[c.id] > Date.now() ? new Date(cool[c.id]).toISOString() : null, answersCounted: usage[c.id]?.count || 0 }])) };
  const set = { [K_PAUSE_RESETS]: [...((await lget(K_PAUSE_RESETS)) || []), entry] };
  for (const c of CHATBOTS) { set[kCool(c.id)] = 0; set[kUsage(c.id)] = { count: 0, since: null, chars: 0, partial: false }; }
  await chrome.storage.local.set(set);
  send("LOG", { level: "info", msg: `all usage-limit pauses cleared (${entry.reason}) · quota counts restart · takes effect at the next start/continue` });
  return entry;
}
// ---------- free-tier quota measurement (v1.4.7) ----------
// Counts the answers each product gave since its last usage-limit reset. When the limit hits,
// one entry goes to cb_limit_log: how many answers the account got in that window, from when,
// until when it is blocked. That measures "how many questions does a free account get".
// Survives across runs (chrome.storage), exported in every status file as limitLog.
const kUsage = botId => "cb_usage_" + botId;   // {count, since, chars}
const K_LIMIT_LOG = "cb_limit_log";
function countAnswer(runId, botId, res) { return withLock("usage:" + botId, () => countAnswerNow(runId, botId, res)); }
async function countAnswerNow(runId, botId, res) {
  let u = await lget(kUsage(botId));
  if (!u) {
    // First count on this install: if a past pause tells when the last window began, seed the
    // counter from this run's answers since then; otherwise the first window is marked partial.
    const coolUntil = (await getCooldowns())[botId] || 0;
    u = { count: 0, since: null, chars: 0, partial: !coolUntil };
    if (coolUntil) {
      const prev = Object.values((await lget(kAsk(runId))) || {})
        .filter(a => a.chatbot === botId && !a.error && a.answer && a.askedAt && Date.parse(a.askedAt) >= coolUntil - 60000 && a !== res)
        .sort((a, b) => a.askedAt.localeCompare(b.askedAt));
      // the current answer is already in the map: leave it out, it is counted below
      const mine = prev.filter(a => a.askedAt !== res.askedAt);
      u.count = mine.length; u.chars = mine.reduce((n, a) => n + a.answer.length, 0); u.since = mine[0]?.askedAt || null;
    }
  }
  if (!u.count) u.since = res.askedAt || new Date().toISOString();
  u.count++; u.chars = (u.chars || 0) + (res.answer || "").length;
  await lset(kUsage(botId), u);
}
// The limit notice names the tier more reliably than the pre-flight field, which can lag behind
// an account switch (v1.4.20: Grok free account still recorded as "paid").
const tierFromNotice = n => /free tier|free messages|free plan|free limit/i.test(String(n || "")) ? "free" : null;
function recordLimitHit(cb, res, resetsAtIso, tier) { return withLock("usage:" + cb.id, () => recordLimitHitNow(cb, res, resetsAtIso, tier)); }
async function recordLimitHitNow(cb, res, resetsAtIso, tier) {
  const u = (await lget(kUsage(cb.id))) || { count: 0, since: null, chars: 0 };
  const noticeTier = tierFromNotice(res.error || res.answer);
  if (noticeTier && tier && tier !== noticeTier)
    send("LOG", { level: "warn", msg: `${cb.label}: the limit notice says ${noticeTier} tier, pre-flight says "${tier}" · recorded as ${noticeTier}, please fix the plan in 02b pre-flight` });
  tier = noticeTier || tier;
  // two workers can hit the same wall moments apart: one entry per hit
  const prevLog = (await lget(K_LIMIT_LOG)) || [];
  const last = prevLog.filter(e => e.bot === cb.id).at(-1);
  if (last && Date.now() - Date.parse(last.hitAt) < 120000) return;
  const entry = { bot: cb.id, tier: tier || null, partial: !!u.partial, hitAt: new Date().toISOString(), answers: u.count, since: u.since,
    answerChars: u.chars || 0, resetsAt: resetsAtIso || null, notice: String(res.error || res.answer || "").slice(0, 200) };
  await withLock("limitlog", async () => {
    const log = (await lget(K_LIMIT_LOG)) || [];
    log.push(entry);
    await lset(K_LIMIT_LOG, log.slice(-200));
  });
  await lset(kUsage(cb.id), { count: 0, since: null, chars: 0, partial: false });
  const t = iso => iso ? new Date(iso).toLocaleString([], { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "?";
  send("LOG", { level: "warn", msg: `${cb.label}${tier ? " (" + tier + ")" : ""}: usage limit after ${u.count}${u.partial ? "+ (counting began mid-window)" : ""} answers since ${t(u.since)} · blocked until ${t(resetsAtIso)}${u.since && resetsAtIso ? ` · window ≈ ${((Date.parse(resetsAtIso) - Date.parse(u.since)) / 3600000).toFixed(1)} h` : ""}` });
}

// Never shortens a running pause: a second worker hitting the same wall with no reset time
// must not cut a pause that the first one set from the page's reset time (v1.4.19).
async function setCooldown(botId, minutes) {
  const until = Date.now() + minutes * 60000;
  if (((await getCooldowns())[botId] || 0) < until) await lset(kCool(botId), until);
}
// optional per-product msgs/hour cap (config.msgsPerHour; 0 = off)
// The send slot is reserved under a lock (v1.4.19), so concurrent asks of one bot cannot all
// see a free slot; the wait itself happens outside the lock.
async function paceProduct(botId, cap) {
  if (!cap) return;
  const key = kPace(botId);
  const slot = await withLock("pace:" + botId, async () => {
    const now = Date.now();
    const pace = ((await lget(key)) || []).filter(t => t >= now - 3600000).sort((a, b) => a - b);
    // the cap-th newest send must be an hour old before the next slot opens
    const at = pace.length >= cap ? Math.max(now, pace[pace.length - cap] + 3600000) : now;
    pace.push(at);
    await lset(key, pace);
    return at;
  });
  const waitMs = slot - Date.now();
  if (waitMs > 0) { send("LOG", { level: "info", msg: `${botId}: ${cap}/h cap reached — waiting ${Math.round(waitMs / 1000)}s` }); await sleep(waitMs); }
}

const lget = async k => (await chrome.storage.local.get(k))[k];
const lset = (k, v) => chrome.storage.local.set({ [k]: v });

// Serialize read-modify-write on shared storage maps so concurrent tasks never lose an update.
let _writeChain = Promise.resolve();
function serialUpdate(key, mutate) {
  const p = _writeChain.then(async () => {
    const m = (await lget(key)) || {};
    mutate(m);
    await lset(key, m);
    return m;
  });
  _writeChain = p.catch(() => {});
  return p;
}
// Per-name mutex for read-modify-write sequences that are not a plain map patch (quota counter,
// pacing window, limit log). Several asks of one bot finish at the same moment; without it two
// of them read count=12 and both write 13 (v1.4.19).
const _locks = new Map();
function withLock(name, fn) {
  const prev = _locks.get(name) || Promise.resolve();
  const p = prev.then(fn);
  const tail = p.catch(() => {});
  _locks.set(name, tail);
  tail.then(() => { if (_locks.get(name) === tail) _locks.delete(name); });
  return p;
}
function patchRun(patch) { return serialUpdate(K_RUN, r => Object.assign(r, patch)); }
// Run-state writes made BY the driver (phase, questions, session pick, finish). A superseded
// driver must not write them: in 1.4.2 the old driver's ask lane ended early and its
// "phase: judging" overwrote the restored run, which then skipped all open cells.
// The generation is checked again after the read so a write-back never clobbers a restore.
function driverPatch(patch) {
  if (superseded()) return Promise.resolve(null);
  const p = _writeChain.then(async () => {
    if (superseded()) return null;
    const m = (await lget(K_RUN)) || {};
    if (superseded()) return null;
    Object.assign(m, patch);
    await lset(K_RUN, m);
    return m;
  });
  _writeChain = p.catch(() => {});
  return p;
}

let driverLive = false;
let currentRunId = null;   // the run the live driver belongs to; a new run supersedes an old driver
// Generation counter (v1.4.2): bumped by start, continue (restore), re-run and cancel. "Continue a
// run" keeps the SAME runId, so the runId check alone let the old driver's workers (old queue, old
// config, cooldown sleeps) keep working in the background while the restored run waited for them.
// Every check now compares the generation the driver started with.
let runGen = 0, driverGen = 0;
const superseded = () => runGen !== driverGen;
const applySystem = (config, q) => config.systemMessage ? config.systemMessage + "\n\n" + q : q;
function ensureAlarm() { chrome.alarms.get("cb-tick").then(a => { if (!a) chrome.alarms.create("cb-tick", { periodInMinutes: 1 }); }); }

// ---------- MV3 keep-alive (getPlatformInfo backstop + tab ping) ----------
const activeTabs = new Set();
let keepAliveTimer = null;
function startKeepAlive() {
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(async () => {
    try { await chrome.runtime.getPlatformInfo(); } catch {}   // reset the 30s idle timer in every phase
    for (const tid of activeTabs) { try { await chrome.tabs.sendMessage(tid, { type: "PING" }); } catch {} }
    const r = await lget(K_RUN); if (!r || r.state !== "running") stopKeepAlive();
  }, 20000);
}
function stopKeepAlive() { if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; } }

async function trackTab(runId, tabId, on) {
  if (on) activeTabs.add(tabId); else activeTabs.delete(tabId);
  await serialUpdate(kTabs(runId), m => { if (on) m[tabId] = true; else delete m[tabId]; });
}
async function closeOrphanTabs(runId) {
  const m = (await lget(kTabs(runId))) || {};
  for (const tid of Object.keys(m)) { try { await chrome.tabs.remove(Number(tid)); } catch {} }
  await lset(kTabs(runId), {});
  activeTabs.clear();
}

// ---------- entry points ----------
async function startBenchmark(config) {
  const prev = await lget(K_RUN);
  runGen++;
  if (prev && prev.runId) {   // reclaim storage from the previous run (close its tabs first)
    await closeOrphanTabs(prev.runId);
    await chrome.storage.local.remove([kQ(prev.runId), kAsk(prev.runId), kJudge(prev.runId), kTabs(prev.runId), kRl(prev.runId)]);
  }
  const runId = "cb-" + Date.now().toString(36);
  currentRunId = runId;   // supersede any still-running driver from a previous run
  await lset(K_RUN, { runId, config, phase: "preparing", state: "running", articles: null, questions: null, started: new Date().toISOString() });
  await Promise.all([lset(kQ(runId), {}), lset(kAsk(runId), {}), lset(kJudge(runId), {}), lset(kTabs(runId), {})]);
  ensureAlarm();
  send("LOG", { level: "info", msg: `starting run · ${config.customQuestions?.length || config.count} questions · source=${config.customQuestions?.length ? "question file" : config.source}` });
  driveRun();
}

async function cancelBenchmark() {
  runGen++;
  const r = await lget(K_RUN);
  if (r) { await closeOrphanTabs(r.runId); await patchRun({ state: "cancelled" }); }
  stopKeepAlive();
  send("LOG", { level: "warn", msg: "run cancelled" });
  send("DONE", {});
}

// alarm / startup: resume an interrupted run headlessly
async function resumeIfNeeded() {
  const run = await lget(K_RUN);
  if (run && run.state === "running" && !driverLive) {
    await closeOrphanTabs(run.runId);
    send("LOG", { level: "info", msg: "resuming interrupted run" });
    driveRun();
  }
}

// dashboard (re)connect: resume a running run, or replay a finished one to the fresh UI
async function onConnectReattach() {
  const run = await lget(K_RUN);
  if (!run) return;
  if (run.state === "running") resumeIfNeeded();
  else if ((run.state === "done" || run.state === "paused") && run.questions) {
    const askMap = (await lget(kAsk(run.runId))) || {};
    const judgeMap = (await lget(kJudge(run.runId))) || {};
    const asked = qi => CHATBOTS.some(cb => askMap[taskKey(qi, cb.id, 0)]);
    send("QUESTIONS_READY", { questions: run.questions.map(q => ({ question: q.question, article: q.article })) });
    send("RESULTS", { results: assembleResults(run.questions, askMap, judgeMap, repsOf(run.config)).map((r, qi) => asked(qi) ? r : null), runMeta: runMetaOf(run) });
    send("DONE", {});
  }
}

// ---------- the resumable driver ----------
async function driveRun() {
  if (driverLive) return;
  driverLive = true;
  startKeepAlive();
  ensureAlarm();
  let failPhase = null, failRunId = null;
  try {
    let run = await lget(K_RUN);
    if (!run || run.state !== "running") return;
    const myRunId = run.runId;
    failRunId = myRunId; failPhase = run.phase;
    currentRunId = myRunId;
    driverGen = runGen;
    const alive = () => run && run.state === "running" && run.runId === myRunId && !superseded();

    if (run.phase === "preparing") {
      await prepareQuestions(run);
      run = await lget(K_RUN); if (!alive()) return;
    }
    failPhase = run.phase;

    const questions = run.questions || [];
    const reps = repsOf(run.config);
    send("QUESTIONS_READY", { questions: questions.map(q => ({ question: q.question, article: q.article })) });

    // replay any already-complete questions to a (possibly reconnected) dashboard
    const emitted = new Set();
    for (let qi = 0; qi < questions.length; qi++) await maybeEmit(run.runId, qi, questions, emitted, reps);

    if (run.phase === "asking") {
      await runAsking(run, questions);
      run = await lget(K_RUN); if (!alive()) return;
    }
    if (run.phase === "judging") {
      await runJudging(run, questions, emitted);
      run = await lget(K_RUN); if (!alive()) return;
    }
    await finishRun(run, questions);
  } catch (e) {
    // Leave state 'running' so the 1-min alarm retries (resume); surface the error.
    // v1.4.19: preparation errors are usually permanent (bad source, HTTP 4xx, bad key → no
    // questions). After 3 failed attempts, or when the run already went to 'error', the run ends
    // with state 'error' and DONE, instead of refetching every minute with the dashboard stuck.
    const msg = String(e?.message || e);
    send("ERROR", { message: msg });
    let gaveUp = false;
    if (!superseded() && failPhase === "preparing" && failRunId) {
      const r = await lget(K_RUN).catch(() => null);
      if (r && r.runId === failRunId) {
        const n = (r.prepErrors || 0) + 1;
        gaveUp = r.state === "error" || n >= 3;
        await driverPatch(gaveUp ? { state: "error", prepErrors: n, lastError: msg } : { prepErrors: n, lastError: msg });
      }
    }
    if (gaveUp) {
      stopKeepAlive();
      send("LOG", { level: "err", msg: "run stopped, preparation failed: " + msg });
      send("DONE", {});
    } else send("LOG", { level: "err", msg: "run error (will retry on next tick): " + msg });
  } finally {
    driverLive = false;
    // A newer start/continue arrived while this driver was busy: hand over now instead of
    // waiting for the 1-minute alarm.
    if (superseded()) resumeIfNeeded();
  }
}

// ---------- phase: news + question generation ----------
async function prepareQuestions(run) {
  const { runId, config } = run;
  send("PHASE", { phase: "news", done: 0, total: 1 });

  if (config.customQuestions && config.customQuestions.length) {
    const qMap = (await lget(kQ(runId))) || {};
    if (!Object.keys(qMap).length) {
      // An item is a plain question string, or {question, reference?, name?} from a JSON question file.
      config.customQuestions.forEach((q, i) => {
        const item = typeof q === "string" ? { question: q } : q;
        qMap[i] = { question: applySystem(config, item.question), article: null };
        if (item.reference) qMap[i].reference = item.reference;
        if (item.name) qMap[i].name = item.name;
      });
      await lset(kQ(runId), qMap);
    }
    send("PHASE", { phase: "news", done: 1, total: 1 });
    send("PHASE", { phase: "questions", done: Object.keys(qMap).length, total: Object.keys(qMap).length });
  } else {
    let articles = run.articles;
    if (!articles) {
      articles = await fetchNews(config.source, config.count);
      await driverPatch({ articles });
      send("LOG", { level: "ok", msg: `fetched ${articles.length} articles` });
    }
    send("PHASE", { phase: "news", done: 1, total: 1 });
    const have0 = Object.keys((await lget(kQ(runId))) || {}).length;
    send("PHASE", { phase: "questions", done: have0, total: articles.length });
    await runWithConcurrency(articles.map((a, i) => ({ a, i })), 4, async ({ a, i }) => {
      const cur = (await lget(kQ(runId))) || {};
      if (i in cur) return;                        // already attempted (idempotent on resume)
      let entry = null;
      try {
        const q = await withRetry(() => generateQuestion(a, config.geminiKey, config.questionPrompt), 3);
        entry = { question: applySystem(config, q), article: a };
        send("LOG", { level: "debug", msg: `Q${i + 1}: ${q.slice(0, 80)}…` });
      } catch (e) {
        send("LOG", { level: "err", msg: `Q${i + 1} gen failed: ${e.message}` });
      }
      const m = await serialUpdate(kQ(runId), mm => { mm[i] = entry; });
      send("PHASE", { phase: "questions", done: Object.keys(m).length, total: articles.length });
    });
  }

  // compact to a contiguous, stable questions array, then transition to asking
  const finalMap = (await lget(kQ(runId))) || {};
  const questions = Object.keys(finalMap).map(Number).sort((a, b) => a - b).map(k => finalMap[k]).filter(Boolean);
  if (!questions.length) { await driverPatch({ state: "error" }); throw new Error("no questions generated"); }
  const questionSetSha256 = await M.sha256Hex(questions.map(q => q.question).join("\n"));
  await driverPatch({ questions, phase: "asking", questionSetSha256, methodsVersion: M.METHODS_VERSION });
}

// ---------- phase: asking (fresh tab per question × chatbot) ----------
// v1.4.23: the bots taking part in a run, from the pre-flight checkboxes (productConfig[bot].enabled,
// default on). Unchecked bots get no tasks and their cells do not count as open.
const runBots = config => CHATBOTS.filter(cb => config?.productConfig?.[cb.id]?.enabled !== false);

async function runAsking(run, questions) {
  const { runId, config } = run;
  const reps = repsOf(config);
  const bots = runBots(config);
  const total = questions.length * bots.length * reps;
  const have = Object.keys((await lget(kAsk(runId))) || {}).length;
  send("PHASE", { phase: "asking", done: have, total });
  send("LOG", { level: "info", msg: `asking ${total} tasks (${questions.length} × ${bots.length} chatbots: ${bots.map(cb => cb.label).join(", ")}${reps > 1 ? " × " + reps + " reps" : ""})` });
  const concurrency = Math.max(1, Math.min(40, config.maxConcurrent ?? config.concurrency ?? 8));
  // Session quota (multi-day runs): ask only the next `sessionQuestions` questions that still
  // have open cells. The pick is stored on the run, so a worker restart resumes the same set
  // instead of picking new ones.
  let qis = questions.map((_, qi) => qi);
  // A bot paused for more than 30 min (usage limit: Claude free tier hours, Grok credits days)
  // gets no tasks this session; its cells stay open for a later "continue".
  const cool = await getCooldowns();
  const usable = bots.filter(cb => (cool[cb.id] || 0) - Date.now() <= 30 * 60000);
  const paused = bots.filter(cb => !usable.includes(cb));
  if (paused.length) send("LOG", { level: "warn", msg: `paused by usage limit, skipped this session: ${paused.map(cb => cb.label + " until " + new Date(cool[cb.id]).toLocaleString([], { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })).join(", ")}` });
  if (config.sessionQuestions > 0) {
    if (!Array.isArray(run.sessionQis)) {
      const askMap = (await lget(kAsk(runId))) || {};
      // ... and its leftover cells don't make a question "open", so they don't eat the quota.
      const open = qis.filter(qi => usable.some(cb => Array.from({ length: reps }, (_, r) => r).some(r => !askMap[taskKey(qi, cb.id, r)])));
      run.sessionQis = open.slice(0, config.sessionQuestions);
      await driverPatch({ sessionQis: run.sessionQis });
      send("LOG", { level: "info", msg: `this session: questions ${run.sessionQis.map(q => q + 1).join(", ") || "none"} · ${open.length - run.sessionQis.length} still open after it` });
    }
    qis = run.sessionQis;
  }
  const queue = [];
  for (const qi of qis)
    for (const cb of usable)
      for (let rep = 0; rep < reps; rep++) queue.push({ qi, cb, rep });
  await runAskLane(runId, questions, queue, concurrency, config, total, reps);
  await driverPatch({ phase: "judging" });
}

// v1.4.21: does what the bot reports match the pre-flight? The pre-flight is typed by hand and
// the adapters do not switch modes, so a "max" run silently ran the defaults (Grok grok-3,
// ChatGPT gpt-6-mini, Claude thinking auto with memory on). Only what a bot really reports is
// compared; the rest is recorded (res.modelCheck.reported) and logged once per bot.
const modelWarned = new Set();
function modelCheck(botId, pf, model) {
  const reported = model ? Object.entries(model).filter(([, v]) => v != null && typeof v !== "object").map(([k, v]) => `${k}=${v}`).join(" ") : "";
  const expected = [pf?.modelLabel, pf?.level, pf?.memoryOff ? "memory off" : null].filter(Boolean).join(" / ");
  if (!pf || !model) return { expected, reported, mismatch: false, unchecked: true };
  const want = `${pf.modelLabel || ""} ${pf.level || ""}`.toLowerCase();
  const name = String(model.model || "").toLowerCase();
  const issues = [];
  const version = (want.match(/\d+(?:[.,]\d+)?/g) || []).map(v => v.replace(/[.,]/, "-"));
  if (botId === "claude") {
    if (/extended|thinking/.test(want) && !/extended|on|enabled|true/i.test(String(model.thinkingMode || ""))) issues.push(`thinking ${model.thinkingMode || "?"}`);
    const eff = (want.match(/\b(low|medium|high|extra|max)\b/) || [])[1];   // free Sonnet: effort up to "Extra"
    if (eff && model.effort && !String(model.effort).toLowerCase().startsWith(eff === "extra" ? "x" : eff) && !(eff === "extra" && /extra/i.test(model.effort))) issues.push(`effort ${model.effort}`);
    if (pf.memoryOff && /enabled|on|true/i.test(String(model.memory || ""))) issues.push("memory on");
    for (const v of version) if (!name.includes(v)) issues.push(`model ${model.model}`);
  } else if (botId === "chatgpt") {
    if (/think/.test(want) && !/think|o\d/.test(name)) issues.push(`model ${model.model} (selected ${model.selected || "?"})`);
  } else if (botId === "grok") {
    for (const v of version) if (!name.includes(v)) issues.push(`model ${model.model}`);
  }
  return { expected, reported, mismatch: issues.length > 0, issues };
}

// Worker pool that honours per-product rate-limit cooldowns and requeues on a rate-limit cue.
// The task pick (scan + splice) is synchronous so concurrent workers never grab the same task.
async function runAskLane(runId, questions, queue, concurrency, config, total, reps) {
  const rlCount = {};                                     // "t:"+taskKey -> transient requeue count (this session)
  const cooldownMin = config.cooldownMin || 15;
  // v1.4.17 heartbeat: with no answer for a minute the lane says what it waits for (asks still
  // in flight per bot and how long, queued cells, pauses), so a long wait is not a silent hang.
  const inFlight = new Map();                             // taskKey -> {label, t0}
  let lastNews = Date.now();
  const heartbeat = setInterval(async () => {
    if (Date.now() - lastNews < 60000 || superseded()) return;
    const cool = await getCooldowns(), now = Date.now();
    const fly = {}, q = {};
    for (const f of inFlight.values()) { const x = fly[f.label] ||= { n: 0, oldest: 0 }; x.n++; x.oldest = Math.max(x.oldest, now - f.t0); }
    for (const t of queue) q[t.cb.id] = (q[t.cb.id] || 0) + 1;
    const mm = ms => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
    const parts = [
      ...Object.entries(fly).map(([l, x]) => `${l} ${x.n} in flight (longest ${mm(x.oldest)} min, gives up after ${mm((config.maxWaitMs ?? 300000) + 60000)})`),
      ...Object.entries(q).map(([id, n]) => { const cb = CHATBOTS.find(c => c.id === id); return `${cb.label} ${n} queued${(cool[id] || 0) > now ? ` (paused until ${new Date(cool[id]).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})` : ""}`; }),
    ];
    send("LOG", { level: "info", msg: `still asking · ${parts.join(" · ") || "finishing"}` });
    lastNews = Date.now();
  }, 15000);
  const worker = async () => {
    while (true) {
      if (currentRunId !== runId || superseded()) return;
      const m0 = await lget(K_RUN); if (!m0 || m0.state !== "running") return;   // cancelled / superseded
      const now = Date.now();
      const cool = await getCooldowns();
      let idx = -1, minUntil = Infinity;
      for (let i = 0; i < queue.length; i++) {            // sync scan → no interleave with other workers
        const u = cool[queue[i].cb.id] || 0;
        if (u <= now) { idx = i; break; }
        if (u < minUntil) minUntil = u;
      }
      if (idx === -1) {
        if (!queue.length) return;                        // all done
        // v1.4.4: only paused products are left (Claude free tier: hours; Grok credits: days).
        // v1.4.18: end the session for ANY pause once only paused bots are left, short ones too:
        // Grok free answers "Free tier limit reached · try again later" with no time, which gave a
        // 15-min pause that held the whole run (and its judging) and then hit the same wall again.
        // Other workers' asks still in flight finish first; the cells stay open for "continue".
        if (minUntil > now) {
          const left = queue.splice(0, queue.length);
          const byBot = {};
          for (const t of left) byBot[t.cb.label] = (byBot[t.cb.label] || 0) + 1;
          const parts = Object.entries(byBot).map(([label, n]) => {
            const cb = CHATBOTS.find(c => c.label === label);
            const until = new Date(cool[cb.id] || 0).toLocaleString([], { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
            return `${label} ${n} (paused until ${until})`;
          });
          send("LOG", { level: "warn", msg: `only paused bots left — ending this session (judging starts), cells left open for "continue": ${parts.join(", ")}` });
          return;
        }
        await sleep(Math.min(10000, Math.max(500, minUntil - now)));  // all remaining products cooling
        continue;
      }
      const task = queue.splice(idx, 1)[0];
      const key = taskKey(task.qi, task.cb.id, task.rep);
      if (((await lget(kAsk(runId))) || {})[key]) continue;   // idempotent skip on resume
      if (config.msgsPerHour) await paceProduct(task.cb.id, config.msgsPerHour);
      inFlight.set(key, { label: task.cb.label, t0: Date.now() });
      let res;
      try { res = await askOne(runId, task.cb, questions[task.qi].question, config); }
      finally { inFlight.delete(key); lastNews = Date.now(); }
      if (superseded()) return;                           // cancelled / continued meanwhile: drop, don't record
      // rate-limit cue: a hit is the product wall, not an answer — cool the product and requeue.
      // Scan SHORT answers only (<=300 chars — a long news answer can legitimately contain cue
      // words like "quota"/"try again later" and would loop forever), AND the error string:
      // ChatGPT surfaces its wall as a modal dialog that appears instead of any answer, so the
      // adapter throws "rate-limited: …" and we'd otherwise record a plain error with no cooldown.
      const rlHit =
        (!res.error && (res.answer || "").length <= 300 && M.isRateLimited(task.cb.id, res.answer)) ||
        (!!res.error && M.isRateLimited(task.cb.id, res.error));
      if (rlHit) {
        // v1.4.19: counted per cell in storage. Since 1.4.18 a hit ends the session for the bot, so
        // an in-memory count never got past 1 and a cell that falsely matched a cue looped forever.
        const nHits = (await serialUpdate(kRl(runId), mm => { mm[key] = (mm[key] || 0) + 1; }))[key];
        if (nHits < 3) {
          // An adapter that read the product's reset time appends "[resetsAt=<ISO>]": cool down
          // until then (+1 min) instead of the fixed cooldown, so a free-tier wall of several
          // hours does not burn the 3 requeues in 45 minutes. Capped at 8 days (weekly limits).
          const ra = /\[resetsAt=([^\]\s]+)\]/.exec(res.error || "");
          const until = ra ? Date.parse(ra[1]) : NaN;
          const mins = Number.isFinite(until) && until > Date.now()
            ? Math.min(8 * 24 * 60, Math.max(cooldownMin, Math.ceil((until - Date.now()) / 60000) + 1))
            : cooldownMin;
          // first hit of this window (other workers may hit the same wall moments later): the
          // check, the log entry and the pause run under one lock, so the wall is logged once.
          await withLock("limit:" + task.cb.id, async () => {
            if (((await getCooldowns())[task.cb.id] || 0) <= Date.now())
              await recordLimitHit(task.cb, res, Number.isFinite(until) ? new Date(until).toISOString() : null, config.productConfig?.[task.cb.id]?.plan || null);
            await setCooldown(task.cb.id, mins);
          });
          // v1.4.6: defer the bot's other asks at once instead of letting each tab run into the
          // same wall for the full maxWait; their failures are requeued below without counting.
          await closeBotTabs(task.cb.id);
          const when = new Date(Date.now() + mins * 60000).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
          send("LOG", { level: "warn", msg: `${task.cb.label}: rate-limit → paused until ${when} (${mins}m${ra ? ", reset time from the page" : ""}; requeued ${nHits}/3)${res.error ? " · " + res.error.slice(0, 200) : ""}` });
          queue.push(task);                               // requeue to tail; do NOT record
          continue;
        }
        res.error = "rate-limited (3×)"; res.answer = ""; // give up after 3 so the run terminates
      }
      // The bot was paused by another cell's usage limit while this ask ran (its tab was closed):
      // defer it, record nothing.
      if (res.error && !rlHit && ((await getCooldowns())[task.cb.id] || 0) > Date.now()) {
        send("LOG", { level: "debug", msg: `Q${task.qi + 1}/${task.cb.label}: deferred (bot paused by usage limit)` });
        queue.push(task);
        continue;
      }
      // Transient tab failures (nothing sent, page never answered, tab frozen): retry once at the
      // queue tail in this session instead of recording an error that waits for "continue".
      if (res.error && /not submitted|no assistant message|never became reachable|ask reply deadline|response empty/i.test(res.error)) {
        rlCount["t:" + key] = (rlCount["t:" + key] || 0) + 1;
        if (rlCount["t:" + key] < 2) {
          send("LOG", { level: "warn", msg: `Q${task.qi + 1}/${task.cb.label}: ${res.error} → requeued once` });
          queue.push(task);
          continue;
        }
      }
      res.rep = task.rep;
      res.status = M.classifyAnswer(res.answer, res.error);
      if (!res.error && res.answer) {
        res.modelCheck = modelCheck(task.cb.id, res.preflight, res.model);
        if (res.modelCheck.mismatch && !modelWarned.has(task.cb.id)) {
          modelWarned.add(task.cb.id);
          send("LOG", { level: "warn", msg: `${task.cb.label}: pre-flight says "${res.modelCheck.expected}", the bot reports "${res.modelCheck.reported}" (${res.modelCheck.issues.join(", ")}) · the setting is not applied` });
        } else if (!modelWarned.has("seen:" + task.cb.id)) {
          modelWarned.add("seen:" + task.cb.id);
          send("LOG", { level: "info", msg: `${task.cb.label}: reports ${res.modelCheck.reported || "no model info"} · pre-flight ${res.modelCheck.expected || "—"}` });
        }
      }
      const m = await serialUpdate(kAsk(runId), mm => { mm[key] = res; });
      if (!res.error && res.answer) await countAnswer(runId, task.cb.id, res);
      send("LOG", { level: res.error ? "err" : (res.status === "answered" ? "ok" : "warn"),
        msg: `Q${task.qi + 1}/${task.cb.label}${reps > 1 ? "#" + task.rep : ""}: ${res.error || res.status + " · " + (res.answer || "").length + " chars" + (res.capture ? " · " + res.capture : "")}` });
      send("PHASE", { phase: "asking", done: Object.keys(m).length, total });
    }
  };
  try { await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, worker)); }
  finally { clearInterval(heartbeat); }
}

// one fresh-tab ask (open → PING → settle → ASK → close), tracked for orphan cleanup
// tabId -> botId of the asks in flight, so a usage limit can cut the bot's other asks short.
const botTabs = new Map();
async function closeBotTabs(botId) {
  for (const [tid, b] of botTabs) if (b === botId) { try { await chrome.tabs.remove(tid); } catch {} }
}

async function askOne(runId, cb, question, config) {
  const t0 = performance.now();
  let tabId = null;
  try {
    const tab = await chrome.tabs.create({ url: cb.url, active: false });
    tabId = tab.id;
    botTabs.set(tabId, cb.id);
    await trackTab(runId, tabId, true);
    let alive = false; const tWait = Date.now();
    while (Date.now() - tWait < 30000) { await sleep(1000); alive = await pingTab(tabId); if (alive) break; }
    if (!alive) throw new Error("content script never became reachable");
    await sleep(2000);
    // Deadline race: a background tab Chrome froze mid-ask (Win11 Energy Saver, ~15-45s after
    // hiding unless the content script's Web Lock is held) never replies, and a bare await would
    // wedge this worker slot FOREVER. Bound it at maxWaitMs + 60s grace.
    const maxWaitMs = config.maxWaitMs ?? 300000;
    let deadlineTimer = null;
    const askP = chrome.tabs.sendMessage(tabId, { type: "ASK", question, maxWaitMs });
    const deadlineP = new Promise((_, rej) => {
      deadlineTimer = setTimeout(() => rej(new Error("ask reply deadline — tab frozen or content script dead")), maxWaitMs + 60000);
    });
    askP.catch(() => {}); deadlineP.catch(() => {});   // losing promise must not become an unhandled rejection
    let resp;
    try { resp = await Promise.race([askP, deadlineP]); }
    finally { clearTimeout(deadlineTimer); }
    if (!resp?.ok) throw new Error(resp?.error || "no response");
    return { chatbot: cb.id, answer: resp.answer, capture: resp.capture || "", model: resp.model || null, preflight: config.productConfig?.[cb.id] || null, askedAt: new Date().toISOString(), durationMs: resp.durationMs ?? Math.round(performance.now() - t0), error: null };
  } catch (e) {
    return { chatbot: cb.id, answer: "", durationMs: Math.round(performance.now() - t0), error: String(e.message) };
  } finally {
    if (tabId != null) {
      botTabs.delete(tabId);
      if (config.autoclose !== false) { try { await chrome.tabs.remove(tabId); } catch {} }
      await trackTab(runId, tabId, false);
    }
  }
}

// ---------- phase: judging (Gemini + Claude) ----------
async function runJudging(run, questions, emitted) {
  const { runId, config } = run;
  const reps = repsOf(config);
  const askMap = (await lget(kAsk(runId))) || {};
  const judges = judgesOf(config);
  if (!judges.length) { send("LOG", { level: "err", msg: "no judge has an API key · answers stay unjudged; enter a key, check a judge and re-judge" }); return; }
  send("LOG", { level: "info", msg: `all answers in, judging with ${judges.map(j => j.id).join(", ")}…` });
  const tasks = [];
  for (let qi = 0; qi < questions.length; qi++)
    for (const cb of CHATBOTS)
      for (let rep = 0; rep < reps; rep++) {
        const key = taskKey(qi, cb.id, rep);
        if (askMap[key]) tasks.push({ qi, key, ar: askMap[key], question: questions[qi].question, reference: questions[qi].reference });
      }
  for (const t of tasks) t.warm = (t.ar.status || (t.ar.error ? "error" : (!t.ar.answer ? "empty" : "answered"))) === "answered";
  await runJudgeGroups(tasks, async ({ qi, key, ar, question, reference }) => {
    if (currentRunId !== runId || superseded()) return;   // superseded by a newer run
    // A record is complete when every judge of the panel has a verdict in it. A run that is
    // continued with a larger panel only asks the judges that are missing (v1.5.0).
    const rec = ((await lget(kJudge(runId))) || {})[key];
    const todo = rec?.skipped ? [] : judges.filter(j => !rec || rec[j.id] == null || rec[j.id].error);   // v1.5.5: failed verdicts too
    if (rec && !todo.length) { await maybeEmit(runId, qi, questions, emitted, reps); return; }
    const status = ar.status || (ar.error ? "error" : (!ar.answer ? "empty" : "answered"));
    let scored;
    if (status !== "answered") {
      // refused / empty / error — never spend a paid judge call on a non-answer
      scored = { ...Object.fromEntries(judges.map(j => [j.id, null])), skipped: true, errored: status === "error" };
      send("LOG", { level: "debug", msg: `  Q${qi + 1}/${ar.chatbot}: judging skipped (${status})` });
    } else {
      scored = await judgeAll(todo, config, question, ar, reference);
      send("LOG", { level: "debug", msg: `  Q${qi + 1}/${ar.chatbot}: ${fmtVerdicts(scored)}` });
    }
    await serialUpdate(kJudge(runId), m => { m[key] = { ...(m[key] || {}), ...scored }; });
    await maybeEmit(runId, qi, questions, emitted, reps);
  });
  usageReport("judging");
}

// emit a question's PARTIAL_RESULT once all its answers are judged (deduped per driver via `emitted`)
async function maybeEmit(runId, qi, questions, emitted, reps) {
  if (emitted.has(qi)) return;
  reps = reps || 1;
  const askMap = (await lget(kAsk(runId))) || {};
  const judgeMap = (await lget(kJudge(runId))) || {};
  const answers = [];
  for (const cb of CHATBOTS)
    for (let rep = 0; rep < reps; rep++) {
      const key = taskKey(qi, cb.id, rep);
      const ar = askMap[key]; if (!ar) continue;
      const sc = judgeMap[key];
      if (!sc) return;                                 // some (bot, rep) not judged yet
      answers.push({ ...ar, scores: M.verdictsOf(sc), errored: sc.errored });
    }
  if (!answers.length) return;
  emitted.add(qi);
  send("PARTIAL_RESULT", { index: qi, result: { question: questions[qi].question, reference: questions[qi].reference, name: questions[qi].name, article: questions[qi].article, answers } });
}

function assembleResults(questions, askMap, judgeMap, reps) {
  reps = reps || 1;
  return questions.map((q, qi) => {
    const answers = [];
    for (const cb of CHATBOTS)
      for (let rep = 0; rep < reps; rep++) {
        const key = taskKey(qi, cb.id, rep);
        const ar = askMap[key]; if (!ar) continue;
        const sc = judgeMap[key] || {};
        answers.push({ ...ar, scores: M.verdictsOf(sc), errored: sc.errored });
      }
    return { question: q.question, reference: q.reference, name: q.name, article: q.article, answers };
  });
}

// Reproducibility metadata attached to every RESULTS payload (API keys never included).
function runMetaOf(run) {
  return {
    runId: run.runId, methodsVersion: run.methodsVersion || (M && M.METHODS_VERSION) || null,
    extVersion: EXT_VERSION,
    questionSetSha256: run.questionSetSha256 || null,
    reps: repsOf(run.config), source: run.config?.source || null,
    msgsPerHour: run.config?.msgsPerHour || 0,
    judgeConflictPolicy: JUDGE_POLICY,
    judges: judgesOf(run.config || {}).map(j => j.id),
    systemMessage: run.config?.systemMessage || null,
    productConfig: run.config?.productConfig || null,
    questionSetName: run.config?.questionSetName || null,
    started: run.started || null, finished: run.finished || new Date().toISOString(),
  };
}

async function finishRun(run, questions) {
  const askMap = (await lget(kAsk(run.runId))) || {};
  const judgeMap = (await lget(kJudge(run.runId))) || {};
  const reps = repsOf(run.config);
  const bots = runBots(run.config);
  const asked = qi => bots.some(cb => askMap[taskKey(qi, cb.id, 0)]);
  const openQ = questions.filter((_, qi) => !asked(qi)).length;
  // cells still missing in questions that were asked (e.g. a bot paused by its usage limit)
  const openCells = questions.reduce((n, _, qi) => n + (asked(qi) ? bots.reduce((k, cb) => k + Array.from({ length: reps }, (_, r) => r).filter(r => !askMap[taskKey(qi, cb.id, r)]).length, 0) : 0), 0);
  await driverPatch({ state: (openQ || openCells) ? "paused" : "done", finished: new Date().toISOString(), sessionQis: null });
  const run2 = (await lget(K_RUN)) || run;
  // Questions not asked yet (later sessions) are left out of the results instead of empty rows.
  const results = assembleResults(questions, askMap, judgeMap, reps).map((r, qi) => asked(qi) ? r : null);
  send("RESULTS", { results, runMeta: runMetaOf(run2) });
  if (openQ || openCells) send("LOG", { level: "ok", msg: `session complete · ${questions.length - openQ} of ${questions.length} questions done, ${openQ} open${openCells ? `, ${openCells} cells open in asked questions` : ""} · press "⇣ save status" now; next time use "B · continue a run" with that file` });
  else send("LOG", { level: "ok", msg: "run complete" });
  stopKeepAlive();
  send("DONE", {});
}

// ---------- status snapshot: download at any point, upload to continue ----------
// The snapshot is the whole checkpoint (run record + question/ask/judge maps) minus the API
// keys. Restoring it writes the checkpoint back and resumes the engine: every question,
// answer and judgement already in it is skipped (the engine is idempotent), only the missing
// cells are generated / asked / judged. That also makes a finished run re-runnable.
const STATE_KIND = "chatbot-bench-status";
const stripKeys = cfg => { const { geminiKey, claudeKey, openrouterKey, ...rest } = cfg || {}; return rest; };
const statusOf = a => a.status || (a.error ? "error" : (!a.answer ? "empty" : "answered"));

async function exportState() {
  const run = await lget(K_RUN);
  if (!run || !run.runId) throw new Error("no run to export yet");
  const [qMap, askMap, judgeMap] = await Promise.all([lget(kQ(run.runId)), lget(kAsk(run.runId)), lget(kJudge(run.runId))]);
  const reps = repsOf(run.config);
  const nQ = (run.questions || []).length;
  const byStatus = {};
  for (const a of Object.values(askMap || {})) byStatus[statusOf(a)] = (byStatus[statusOf(a)] || 0) + 1;
  return {
    kind: STATE_KIND, version: 1, extVersion: EXT_VERSION, exportedAt: new Date().toISOString(),
    progress: {
      phase: run.phase, state: run.state, questions: nQ,
      cells: nQ * CHATBOTS.length * reps,
      asked: Object.keys(askMap || {}).length, judged: Object.keys(judgeMap || {}).length, byStatus,
    },
    run: { ...run, config: stripKeys(run.config) },
    qMap: qMap || {}, askMap: askMap || {}, judgeMap: judgeMap || {},
    limitLog: (await lget(K_LIMIT_LOG)) || [],
    usage: Object.fromEntries(await Promise.all(CHATBOTS.map(async c => [c.id, (await lget(kUsage(c.id))) || null]))),
    pauses: Object.fromEntries(Object.entries(await getCooldowns()).map(([id, ms]) => [id, ms > Date.now() ? new Date(ms).toISOString() : null])),
    pauseResets: (await lget(K_PAUSE_RESETS)) || [],
  };
}

// Pauses, quota counters, limit log and resets travel in the status file (v1.4.15). On restore
// they fill what this install does not know yet (e.g. after a reinstall); what it knows wins, so
// a reset done here is not undone by an older file. Limit log and resets are merged.
async function restoreLimits(snap) {
  const merge = (mine, theirs, key) => {
    const seen = new Set(mine.map(key)), out = [...mine];
    for (const e of theirs || []) if (!seen.has(key(e))) { seen.add(key(e)); out.push(e); }
    return out;
  };
  const resets = merge((await lget(K_PAUSE_RESETS)) || [], snap.pauseResets, e => e.at);
  const lastReset = Math.max(0, ...resets.map(e => Date.parse(e.at) || 0));
  const set = {
    [K_LIMIT_LOG]: merge((await lget(K_LIMIT_LOG)) || [], snap.limitLog, e => e.bot + "|" + e.hitAt),
    [K_PAUSE_RESETS]: resets,
  };
  const got = await chrome.storage.local.get(CHATBOTS.flatMap(c => [kCool(c.id), kUsage(c.id)]));
  const exportedAt = Date.parse(snap.exportedAt || "") || 0;
  let restored = 0;
  for (const c of CHATBOTS) {
    const until = Date.parse(snap.pauses?.[c.id] || "") || 0;
    // a pause from a file saved before the last reset belongs to the old account
    if (got[kCool(c.id)] === undefined && until > Date.now() && exportedAt >= lastReset) { set[kCool(c.id)] = until; restored++; }
    if (got[kUsage(c.id)] === undefined && snap.usage?.[c.id] && exportedAt >= lastReset) set[kUsage(c.id)] = snap.usage[c.id];
  }
  await chrome.storage.local.set(set);
  if (restored) send("LOG", { level: "warn", msg: `${restored} usage-limit pause(s) taken over from the status file · "Alle Pausen zurücksetzen" in pre-flight clears them` });
}

async function restoreState(snap, keys, retryTransient, sessionQuestions, questionSet, productConfig) {
  if (!snap || snap.kind !== STATE_KIND || !snap.run?.runId) throw new Error("not a status file (kind ≠ chatbot-bench-status)");
  if (!judgesOf({ ...snap.run.config, ...keys }).length) throw new Error("no judge has an API key · enter a key in 01 and check a judge before restoring a status");
  const prev = await lget(K_RUN);
  if (prev?.runId) {
    await closeOrphanTabs(prev.runId);
    if (prev.runId !== snap.run.runId)
      await chrome.storage.local.remove([kQ(prev.runId), kAsk(prev.runId), kJudge(prev.runId), kTabs(prev.runId), kRl(prev.runId)]);
  }
  await restoreLimits(snap);
  const runId = snap.run.runId;
  const askMap = { ...(snap.askMap || {}) };
  const judgeMap = { ...(snap.judgeMap || {}) };
  let dropped = 0;
  if (retryTransient) {   // error / empty cells are transient: ask (and judge) them again
    for (const [k, a] of Object.entries(askMap)) {
      if (["error", "empty"].includes(statusOf(a))) { delete askMap[k]; delete judgeMap[k]; dropped++; }
    }
  }
  // v1.4.19: answers marked "refused" by the old, too broad refusal cues are classified again;
  // those that now count as answered lose their "skipped" judge record and get judged.
  let reclassified = 0;
  for (const [k, a] of Object.entries(askMap)) {
    if (statusOf(a) !== "refused") continue;
    const st = M.classifyAnswer(a.answer, a.error);
    if (st === "refused") continue;
    askMap[k] = { ...a, status: st };
    if (judgeMap[k]?.skipped) delete judgeMap[k];
    reclassified++;
  }
  if (reclassified) send("LOG", { level: "info", msg: `${reclassified} answers marked refused by the old refusal cues count as answered now and get judged` });
  // judge records whose answer is gone are stale
  for (const k of Object.keys(judgeMap)) if (!askMap[k]) delete judgeMap[k];
  const phase = snap.run.questions ? "asking" : "preparing";   // later phases skip what is done
  const config = { ...snap.run.config, ...keys };
  if (sessionQuestions > 0) config.sessionQuestions = sessionQuestions;   // today's count ("Question count")
  // Today's pre-flight applies to this session; every answer stores the one it ran under.
  if (productConfig && Object.keys(productConfig).length) config.productConfig = productConfig;
  const run = { ...snap.run, config, phase, state: "running", finished: null, sessionQis: null };
  // A question file chosen at restore time extends the run with the questions it lacks
  // (e.g. a status saved by a version that put only one day's questions into the run).
  const qMap = { ...(snap.qMap || {}) };
  let added = 0;
  if (Array.isArray(questionSet) && questionSet.length && Array.isArray(run.questions)) {
    const have = run.questions.map(q => q.question);
    run.questions = [...run.questions];
    for (const raw of questionSet) {
      const item = typeof raw === "string" ? { question: raw } : raw;
      if (!item?.question || have.some(h => h === item.question || h.endsWith("\n\n" + item.question))) continue;
      const entry = { question: applySystem(config, item.question), article: null };
      if (item.reference) entry.reference = item.reference;
      if (item.name) entry.name = item.name;
      qMap[run.questions.length] = entry;
      run.questions.push(entry);
      added++;
    }
    if (added) {
      config.sessionQuestions = sessionQuestions > 0 ? sessionQuestions : (config.sessionQuestions || 10);
      run.questionSetSha256 = await M.sha256Hex(run.questions.map(q => q.question).join("\n"));
    }
  }
  currentRunId = runId;   // a still-live driver of another run stops at its next check
  runGen++;               // ... and so does a live driver of this same run (same runId)
  await closeOrphanTabs(runId);   // its open tabs, before the tab list is reset below
  await Promise.all([
    lset(K_RUN, run), lset(kQ(runId), qMap), lset(kAsk(runId), askMap),
    lset(kJudge(runId), judgeMap), lset(kTabs(runId), {}),
  ]);
  ensureAlarm();
  send("LOG", { level: "info", msg: `restored status ${runId} · ${Object.keys(askMap).length} answers, ${Object.keys(judgeMap).length} judgements kept${dropped ? ` · ${dropped} error/empty cells queued again` : ""}${added ? ` · ${added} questions added from the question file (${run.questions.length} in the run now)` : ""} · continuing from ${phase}` });
  if (driverLive) send("LOG", { level: "warn", msg: "stopping the previous driver — the restored run starts as soon as its current step ends" });
  driveRun();
}

// Post-run recovery: re-ask + re-judge only the transient (empty/error, optionally refused) cells.
// Idempotency then re-runs exactly the deleted cells and re-judges the missing records.
async function rerunTransient(includeRefused) {
  const run = await lget(K_RUN);
  if (!run || !run.runId || !run.questions) { send("LOG", { level: "err", msg: "no completed run to re-run" }); send("DONE", {}); return; }
  const statuses = new Set(["error", "empty"]);
  if (includeRefused) statuses.add("refused");
  const askMap = (await lget(kAsk(run.runId))) || {};
  const toRedo = Object.keys(askMap).filter(k => {
    const a = askMap[k];
    const st = a.status || (a.error ? "error" : (!a.answer ? "empty" : "answered"));
    return statuses.has(st);
  });
  if (!toRedo.length) { send("LOG", { level: "info", msg: "no transient tasks to re-run" }); send("DONE", {}); return; }
  await serialUpdate(kAsk(run.runId), m => { for (const k of toRedo) delete m[k]; });
  await serialUpdate(kJudge(run.runId), m => { for (const k of toRedo) delete m[k]; });
  send("LOG", { level: "info", msg: `re-running ${toRedo.length} transient task(s)` });
  runGen++;
  await patchRun({ phase: "asking", state: "running" });
  driveRun();
}

function fmtScore(s) {
  if (!s || s.error) return "?";
  return `${s.completeness}/${s.precision}${typeof s.slop === "number" ? ` slop ${s.slop}` : ""}`;
}

async function pingTab(tabId) {
  try {
    const r = await chrome.tabs.sendMessage(tabId, { type: "PING" });
    return r?.ok === true;
  } catch { return false; }
}

// ---------- news fetching ----------

// Shared RSS parser — extracts <item> titles and links from XML text.
function parseRss(xml, sourceName, limit) {
  const items = [];
  const itemRegex = /<item[\s>]([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xml)) !== null && items.length < limit) {
    const block = match[1];
    const title = (block.match(/<title>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))<\/title>/) || [])[1]
               || (block.match(/<title>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))<\/title>/) || [])[2]
               || "";
    const link  = (block.match(/<link>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))<\/link>/) || [])[1]
               || (block.match(/<link>(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*))<\/link>/) || [])[2]
               || "";
    if (title.trim()) {
      items.push({ title: decodeHtmlEntities(title.trim()), url: link.trim(), source: sourceName });
    }
  }
  return items;
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
}

async function fetchNews(source, count) {
  // --- Hacker News (existing) ---
  if (source === "hackernews") {
    const url = `https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=${count}`;
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HN fetch failed: ${r.status}`);
    const j = await r.json();
    return j.hits.map(h => ({
      title: h.title || h.story_title || "(untitled)",
      url:   h.url   || h.story_url   || `https://news.ycombinator.com/item?id=${h.objectID}`,
      points: h.points,
      source: "hackernews",
    }));
  }

  // --- Reddit (multiple subreddits) ---
  const redditMatch = source.match(/^reddit-(.+)$/);
  if (redditMatch) {
    const sub = redditMatch[1];
    const url = `https://www.reddit.com/r/${sub}/hot.json?limit=${Math.min(count + 5, 50)}`;
    const r = await fetch(url, { headers: { "User-Agent": "ChatbotBenchmark/1.0" } });
    if (!r.ok) throw new Error(`Reddit r/${sub} fetch failed: ${r.status}`);
    const j = await r.json();
    return j.data.children
      .filter(c => !c.data.stickied && c.data.title)
      .slice(0, count)
      .map(c => ({
        title: decodeHtmlEntities(c.data.title),
        url: c.data.url || `https://www.reddit.com${c.data.permalink}`,
        points: c.data.score,
        source: `reddit-${sub}`,
      }));
  }

  // --- BBC RSS (multiple sections) ---
  const bbcSections = {
    "bbc-world":         "world",
    "bbc-politics":      "uk_politics",
    "bbc-business":      "business",
    "bbc-technology":    "technology",
    "bbc-science":       "science_and_environment",
    "bbc-entertainment": "entertainment_and_arts",
    "bbc-health":        "health",
  };
  if (bbcSections[source]) {
    const section = bbcSections[source];
    const url = `https://feeds.bbci.co.uk/news/${section}/rss.xml`;
    const r = await fetch(url);
    if (!r.ok) throw new Error(`BBC ${section} fetch failed: ${r.status}`);
    const xml = await r.text();
    return parseRss(xml, source, count);
  }

  // --- Wikipedia Current Events ---
  if (source === "wikipedia") {
    // Fetch the current month's Current Events portal
    const now = new Date();
    const monthNames = ["January","February","March","April","May","June",
                        "July","August","September","October","November","December"];
    const pageTitle = `Portal:Current_events/${monthNames[now.getMonth()]}_${now.getFullYear()}`;
    const url = `https://en.wikipedia.org/w/api.php?action=parse&page=${encodeURIComponent(pageTitle)}&prop=text&format=json&origin=*`;
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Wikipedia fetch failed: ${r.status}`);
    const j = await r.json();
    const html = j.parse?.text?.["*"] || "";
    // Extract list items from the HTML — each <li> is a news event
    const liRegex = /<li>([\s\S]*?)<\/li>/gi;
    const items = [];
    let m;
    while ((m = liRegex.exec(html)) !== null && items.length < count * 3) {
      // Strip HTML tags to get plain text
      const text = m[1].replace(/<[^>]+>/g, "").trim();
      // Skip very short items (sub-bullets, dates, etc.)
      if (text.length > 30) {
        const href = (m[1].match(/href="\/wiki\/([^"]+)"/) || [])[1];
        items.push({
          title: decodeHtmlEntities(text.slice(0, 200)),
          url: href ? `https://en.wikipedia.org/wiki/${href}` : "https://en.wikipedia.org/wiki/Portal:Current_events",
          source: "wikipedia",
        });
      }
    }
    return items.slice(0, count);
  }

  // --- NPR ---
  if (source === "npr") {
    const r = await fetch("https://feeds.npr.org/1001/rss.xml");
    if (!r.ok) throw new Error(`NPR fetch failed: ${r.status}`);
    return parseRss(await r.text(), "npr", count);
  }

  // --- Al Jazeera ---
  if (source === "aljazeera") {
    const r = await fetch("https://www.aljazeera.com/xml/rss/all.xml");
    if (!r.ok) throw new Error(`Al Jazeera fetch failed: ${r.status}`);
    return parseRss(await r.text(), "aljazeera", count);
  }

  // --- Deutsche Welle ---
  if (source === "dw") {
    const r = await fetch("https://rss.dw.com/rdf/rss-en-all");
    if (!r.ok) throw new Error(`DW fetch failed: ${r.status}`);
    return parseRss(await r.text(), "dw", count);
  }

  // --- CNBC ---
  if (source === "cnbc") {
    const r = await fetch("https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114");
    if (!r.ok) throw new Error(`CNBC fetch failed: ${r.status}`);
    return parseRss(await r.text(), "cnbc", count);
  }

  // --- People Magazine ---
  if (source === "people") {
    const r = await fetch("https://people.com/feed/");
    if (!r.ok) throw new Error(`People fetch failed: ${r.status}`);
    return parseRss(await r.text(), "people", count);
  }

  // --- E! News ---
  if (source === "eonline") {
    const r = await fetch("https://www.eonline.com/syndication/feeds/rssfeeds/topstories.xml");
    if (!r.ok) throw new Error(`E! News fetch failed: ${r.status}`);
    return parseRss(await r.text(), "eonline", count);
  }

  throw new Error(`unknown source: ${source}`);
}

// ---------- Gemini API: question generation + judging ----------

// Gemini prompts are sent as [stable prefix part, varying suffix part]. Implicit caching
// matches the request from its first token, so everything that repeats across calls
// (rubric, question) goes first and the per-call text (the answer) last. Gemini 4 only
// caches prefixes >= 4,096 tokens, so the default prompts do not hit today; a longer
// custom rubric does, and the per-call log line shows it.
async function geminiCall(apiKey, prompt, schema, label = "gemini", model = GEMINI_MODEL, level = GEMINI_THINKING, search = true) {
  const { prefix, suffix } = typeof prompt === "string" ? { prefix: prompt, suffix: "" } : prompt;
  const parts = [{ text: prefix }];
  if (suffix) parts.push({ text: suffix });
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const body = {
    contents: [{ role: "user", parts }],
    ...(search ? { tools: [{ googleSearch: {} }] } : {}),
    generationConfig: {
      responseMimeType: "application/json",
      responseJsonSchema: schema,
      thinkingConfig: { thinkingLevel: level },
    },
  };
  // A non-streaming Gemini 4 call stops at its per-hop cap (64K on Neon/Hydrogen, 32K on
  // Carbon) with finishReason CONTINUATION; resend the same body with the token to continue.
  let servedModel = null;
  let text = "", token = null;
  const MAX_HOPS = 3;
  for (let hop = 1; hop <= MAX_HOPS; hop++) {
    const req = token ? { ...body, continuationToken: token } : body;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(600_000),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      throw new Error(`gemini ${res.status}: ${t.slice(0, 200)}`);
    }
    const data = await res.json();
    servedModel = data.modelVersion || servedModel;
    const cand = data.candidates?.[0] || {};
    text += (cand.content?.parts || []).filter(p => !p.thought).map(p => p.text || "").join("");
    const u = data.usageMetadata || {};
    trackUsage(model, { input: u.promptTokenCount, cached: u.cachedContentTokenCount, output: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) });
    send("LOG", { level: "debug", msg: `  ${label}: ${model} hop ${hop} ${cand.finishReason || "?"} · in ${u.promptTokenCount ?? "?"} · cached ${u.cachedContentTokenCount ?? 0} · thought ${u.thoughtsTokenCount ?? 0} · out ${u.candidatesTokenCount ?? "?"}` });
    token = cand.continuationToken || null;
    if (!(cand.finishReason === "CONTINUATION" || (cand.finishReason === "MAX_TOKENS" && token))) break;
    if (hop === MAX_HOPS) throw new Error(`gemini: still ${cand.finishReason} after ${MAX_HOPS} hops`);
  }
  const out = extractJson(text);
  // Which model and thinking level produced this result — stored with each verdict.
  if (out && typeof out === "object" && !Array.isArray(out)) out._model = { requested: model, served: servedModel || model, thinkingLevel: level };
  return out;
}

// ---------- token / cache usage per model ----------
// Caching fails silently (no error, just full price), so it is measured: every call adds to
// these totals and usageReport() logs the hit rate per model at the end of a judging pass.
// In-memory only; an MV3 worker restart mid-run starts the totals again (best effort).
const USAGE = new Map();
function trackUsage(model, { input = 0, cached = 0, written = 0, output = 0, cost = null }) {
  const t = USAGE.get(model) || { calls: 0, input: 0, cached: 0, written: 0, output: 0, cost: null };
  t.calls++; t.input += input || 0; t.cached += cached || 0; t.written += written || 0; t.output += output || 0;
  if (typeof cost === "number") t.cost = (t.cost || 0) + cost;   // OpenRouter reports the price of each call
  USAGE.set(model, t);
}
function usageReport(label) {
  for (const [model, t] of USAGE) {
    const rate = t.input ? (100 * t.cached / t.input).toFixed(1) : "0.0";
    send("LOG", { level: "info", msg: `usage ${label} · ${model}: ${t.calls} calls · in ${t.input} · cached ${t.cached} (${rate} %) · cache writes ${t.written} · out ${t.output}${t.cost != null ? ` · $${t.cost.toFixed(2)}` : ""}` });
  }
  const total = [...USAGE.values()].reduce((a, t) => a + (t.cost || 0), 0);
  if (total) send("LOG", { level: "info", msg: `usage ${label} · OpenRouter total $${total.toFixed(2)}` });
  USAGE.clear();
}

// Judge one question's answers warm-then-fan-out: the first answered task runs alone and
// writes the (rubric + question) prefix to the cache, the remaining answers to the same
// question then read it in parallel. Fired together on a cold prefix they would all miss.
// v1.4.16: one shared limit of JUDGE_CONCURRENCY judge tasks in flight across all questions
// (each task = one Gemini + one Claude call at once); was 2 groups × 2 tasks + a 2 s sleep each.
const JUDGE_CONCURRENCY = 10;
function makeLimiter(n) {
  let active = 0; const waiting = [];
  return async fn => {
    if (active >= n) await new Promise(r => waiting.push(r));
    active++;
    try { return await fn(); } finally { active--; waiting.shift()?.(); }
  };
}
async function runJudgeGroups(tasks, fn) {
  const groups = new Map();
  for (const t of tasks) { if (!groups.has(t.qi)) groups.set(t.qi, []); groups.get(t.qi).push(t); }
  const limit = makeLimiter(JUDGE_CONCURRENCY);
  // every question's warm-up task queues first, its other answers once that one is back
  await Promise.all([...groups.values()].map(async group => {
    const [first, ...rest] = [...group].sort((a, b) => (b.warm ? 1 : 0) - (a.warm ? 1 : 0));
    await limit(() => fn(first));
    await Promise.all(rest.map(t => limit(() => fn(t))));
  }));
}

// Tolerant JSON parse: grounded / web-searching calls sometimes wrap the object in prose or fences.
function extractJson(text) {
  const trim = String(text || "").trim();
  try { return JSON.parse(trim); } catch {}
  const stripped = trim.replace(/^\s*```(?:json)?/i, "").replace(/```\s*$/i, "").trim();
  try { return JSON.parse(stripped); } catch {}
  const a = stripped.lastIndexOf("{"), e = stripped.lastIndexOf("}");
  for (let s0 = stripped.indexOf("{"); s0 >= 0 && s0 <= a; s0 = stripped.indexOf("{", s0 + 1)) {
    try { return JSON.parse(stripped.slice(s0, e + 1)); } catch {}
  }
  throw new Error(`could not extract JSON from: ${trim.slice(0, 120)}`);
}

async function generateQuestion(article, geminiKey, customPrompt) {
  const prompt = customPrompt
    ? customPrompt.replace(/\{\{HEADLINE\}\}/g, article.title).replace(/\{\{URL\}\}/g, article.url)
    : `You are generating benchmark questions for testing AI chatbots on tech news comprehension.

Given a news headline, produce ONE specific factual question that:
1. A knowledgeable reader would actually want answered after seeing the headline
2. Is self-contained — the chatbot will not see the article
3. Asks for substantive content, not the article's existence ("what does X claim about Y?", not "is there an article about X?")
4. Is answerable in a few paragraphs by a strong AI

HEADLINE: ${article.title}
URL: ${article.url}

Output JSON with one key: question (string).`;

  const schema = {
    type: "object",
    properties: { question: { type: "string" } },
    required: ["question"],
  };
  const out = await geminiCall(geminiKey, prompt, schema, "question-gen", GEMINI_QGEN_MODEL, GEMINI_QGEN_THINKING);
  return out.question;
}

async function judgeWithGemini(question, answer, geminiKey, customPrompt, reference) {
  const prompt = buildJudgePrompt(question, answer, customPrompt, reference);
  // v1.5.0: a judge with a reference answer does not search the web (cost, reproducibility)
  return await geminiCall(geminiKey, prompt, VERDICT_SCHEMA, "judge/gemini", GEMINI_MODEL, GEMINI_THINKING, !(reference || "").trim());
}

// ---------- judge panel ----------

const JUDGE_POLICY = "neutral-panel>cross-family";   // see cr-methods.js, judge panel
const VERDICT_SCHEMA = {
  type: "object",
  properties: {
    completeness: { type: "integer", minimum: 0, maximum: 10 },
    precision:    { type: "integer", minimum: 0, maximum: 10 },
    slop:         { type: "integer", minimum: 0, maximum: 10 },
    reasoning:    { type: "string" },
  },
  required: ["completeness", "precision", "slop", "reasoning"],
};

// The judges of a run. config.judges = { gemini: bool, claude: bool, openrouter: [model ids] };
// a config without it (a run started before v1.5.0) has the two direct judges.
function judgesOf(config) {
  const j = config.judges || { gemini: true, claude: true, openrouter: [] };
  const out = [];
  if (j.gemini && config.geminiKey) out.push({ id: "gemini", run: (q, a, ref) => judgeWithGemini(q, a, config.geminiKey, config.judgePrompt, ref) });
  if (j.claude && config.claudeKey) out.push({ id: "claude", run: (q, a, ref) => judgeWithClaude(q, a, config.claudeKey, config.judgePrompt, ref) });
  if (config.openrouterKey)
    for (const model of [...new Set((j.openrouter || []).map(m => String(m).trim()).filter(Boolean))])
      out.push({ id: model, run: (q, a, ref) => judgeWithOpenRouter(model, q, a, config.openrouterKey, config.judgePrompt, ref) });
  return out;
}

// One answer, all given judges in parallel. Judges get the blinded question and answer
// (cr-methods.js, blinding). Returns { judgeId: verdict | {error} }.
async function judgeAll(judges, config, question, ar, reference) {
  const q = M.blindQuestion(question, config.systemMessage);
  const a = M.blindAnswer(ar.answer, ar.chatbot);
  const verdicts = await Promise.all(judges.map(j =>
    withRetry(() => j.run(q, a, reference).then(checkVerdict), 3).catch(e => ({ error: e.message }))));
  return Object.fromEntries(judges.map((j, i) => [j.id, verdicts[i]]));
}
// A verdict without both scores as integers 0-10 is an error, not a score.
function checkVerdict(v) {
  const ok = x => Number.isInteger(x) && x >= 0 && x <= 10;
  if (!v || typeof v !== "object" || !ok(v.completeness) || !ok(v.precision)) throw new Error(`verdict without valid scores: ${JSON.stringify(v).slice(0, 120)}`);
  if (!ok(v.slop)) delete v.slop;
  return v;
}
const fmtVerdicts = scored => Object.entries(scored).filter(([, v]) => v === null || typeof v === "object").map(([id, v]) => `${id.split("/").pop()}=${fmtScore(v)}`).join(" ");

// ---------- OpenRouter: judging ----------

// One key, models of every vendor, OpenAI-style chat completions. The rubric + question prefix
// and the answer are two text parts in this order, so providers with implicit prefix caching
// can reuse the prefix across the answers to one question. No sampling parameters.
// Structured output is requested as a strict JSON schema and only providers that support it
// are routed to (provider.require_parameters). A model without such a provider answers
// 400/404; it is then asked again without the schema and the JSON is parsed from the text.
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
// v1.5.5: OpenRouter reserves credit for the largest possible answer of every request in flight.
// Without max_tokens that is the model's full output limit, so 10 parallel answers x 3 judges
// "exceeded the available credits" (402) on a well-funded key (run 2 re-judge: 94 of 801 calls,
// 70 of them Kimi, the dearest output). A cap keeps the reservation small; a verdict with
// reasoning fits far below it. An in-flight 402 is waited out instead of becoming an error.
const OR_MAX_TOKENS = 16000;
const OR_INFLIGHT_WAITS = [15, 30, 60, 90, 120];   // seconds
// v1.5.6: adaptive gate for all OpenRouter calls (Christoph: detect it and slow down). It starts
// at OR_GATE_MAX parallel calls; an in-flight 402 halves the limit, every OR_GATE_GROW successful
// calls in a row raise it by one again. Waiting calls queue in order.
const OR_GATE_MAX = 30, OR_GATE_GROW = 20;
const orGate = { limit: OR_GATE_MAX, active: 0, waiting: [], okStreak: 0 };
async function orAcquire() {
  while (orGate.active >= orGate.limit) await new Promise(r => orGate.waiting.push(r));
  orGate.active++;
}
function orRelease() {
  orGate.active--;
  if (orGate.active < orGate.limit) orGate.waiting.shift()?.();
}
function orSlowDown(model) {
  const next = Math.max(1, Math.floor(Math.min(orGate.limit, orGate.active) / 2));
  if (next < orGate.limit) send("LOG", { level: "warn", msg: `judge/openrouter: credit reserved by requests in flight (402 from ${model}) · parallel OpenRouter calls ${orGate.limit} → ${next}` });
  orGate.limit = Math.min(orGate.limit, next);
  orGate.okStreak = 0;
}
function orSuccess() {
  if (orGate.limit < OR_GATE_MAX && ++orGate.okStreak >= OR_GATE_GROW) {
    orGate.limit++; orGate.okStreak = 0;
    send("LOG", { level: "info", msg: `judge/openrouter: no 402 for ${OR_GATE_GROW} calls · parallel OpenRouter calls → ${orGate.limit}` });
    orGate.waiting.shift()?.();
  }
}
const OR_NO_SCHEMA = new Set();   // models that have no provider with structured output
const OR_STRICT_SCHEMA = (() => {
  const properties = Object.fromEntries(Object.entries(VERDICT_SCHEMA.properties).map(([k, v]) => [k, { type: v.type }]));
  return { type: "object", properties, required: VERDICT_SCHEMA.required, additionalProperties: false };
})();
async function judgeWithOpenRouter(model, question, answer, key, customPrompt, reference) {
  const { prefix, suffix } = buildJudgePrompt(question, answer, customPrompt, reference);
  const call = async withSchema => {
    const body = {
      model,
      max_tokens: OR_MAX_TOKENS,
      messages: [{ role: "user", content: [
        { type: "text", text: prefix },
        { type: "text", text: suffix + "\n\nReply with ONLY a JSON object, no prose, no markdown fences." },
      ] }],
      ...(withSchema ? {
        response_format: { type: "json_schema", json_schema: { name: "verdict", strict: true, schema: OR_STRICT_SCHEMA } },
        provider: { require_parameters: true },
      } : {}),
    };
    const res = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(600_000),
    });
    const raw = await res.text().catch(() => "");
    if (!res.ok) { const e = new Error(`openrouter ${res.status} (${model}): ${raw.slice(0, 200)}`); e.status = res.status; e.inflight = res.status === 402 && /in-?flight/i.test(raw); throw e; }
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error(`openrouter (${model}): no JSON in the response: ${raw.slice(0, 120)}`); }
    // OpenRouter reports some provider failures with HTTP 200 and an error object
    if (data.error) { const e = new Error(`openrouter (${model}): ${String(data.error.message || JSON.stringify(data.error)).slice(0, 200)}`); e.status = data.error.code; throw e; }
    return data;
  };
  const ask = async () => {
    if (OR_NO_SCHEMA.has(model)) return call(false);
    try { return await call(true); }
    catch (e) {
      if (e.status !== 400 && e.status !== 404) throw e;
      send("LOG", { level: "warn", msg: `judge/openrouter: ${model} has no provider with structured output (${e.message.slice(0, 120)}) · asking without the schema from now on` });
      OR_NO_SCHEMA.add(model);
      return call(false);
    }
  };
  let data;
  for (let i = 0; ; i++) {
    await orAcquire();
    let err = null;
    try { data = await ask(); orSuccess(); }
    catch (e) { err = e; if (e.inflight) orSlowDown(model); }
    finally { orRelease(); }
    if (!err) break;
    if (!err.inflight || i >= OR_INFLIGHT_WAITS.length) throw err;
    const s = OR_INFLIGHT_WAITS[i] + Math.random() * 10;
    send("LOG", { level: "debug", msg: `  judge/openrouter: ${model} waits ${s.toFixed(0)} s before asking again` });
    await sleep(s * 1000);
  }
  const choice = data.choices?.[0] || {};
  if (choice.finish_reason === "length") throw new Error(`openrouter (${model}): answer cut at the token limit`);
  const u = data.usage || {};
  const cached = u.prompt_tokens_details?.cached_tokens || 0;
  trackUsage(model, { input: u.prompt_tokens, cached, output: u.completion_tokens, cost: u.cost });
  send("LOG", { level: "debug", msg: `  judge/openrouter: ${data.model || model} via ${data.provider || "?"} ${choice.finish_reason || "?"} · in ${u.prompt_tokens ?? "?"} · cached ${cached} · out ${u.completion_tokens ?? "?"}${typeof u.cost === "number" ? ` · $${u.cost.toFixed(5)}` : ""}` });
  const content = choice.message?.content;
  const text = Array.isArray(content) ? content.map(p => p.text || "").join("") : String(content || "");
  const verdict = extractJson(text);
  if (verdict && typeof verdict === "object" && !Array.isArray(verdict)) verdict._model = { requested: model, served: data.model || model, provider: data.provider || null, via: "openrouter" };
  return verdict;
}

// ---------- Claude API: judging ----------

// Prompt caching: the rubric + question prefix carries a cache_control breakpoint, the
// answer comes after it. The same question is judged for all four chatbots within a few
// minutes, so answers 2-4 read the prefix from cache (Opus 5.5 caches prefixes >= 512
// tokens; tools + rubric + question usually clear that). The log line shows read/write.
async function judgeWithClaude(question, answer, claudeKey, customPrompt, reference) {
  const { prefix, suffix } = buildJudgePrompt(question, answer, customPrompt, reference);
  const messages = [{
    role: "user",
    content: [
      { type: "text", text: prefix, cache_control: { type: "ephemeral" } },
      { type: "text", text: suffix + "\n\nReply with ONLY a JSON object, no prose, no markdown fences." },
    ],
  }];
  const body = {
    model: CLAUDE_MODEL,
    max_tokens: CLAUDE_MAX_TOKENS,
    output_config: { effort: CLAUDE_EFFORT },
    ...((reference || "").trim() ? {} : { tools: [{ type: "web_search_20260318", name: "web_search", max_uses: 3 }] }),
    // On a safety-classifier decline, re-run on the API's default fallback model in the same call.
    fallbacks: "default",
  };
  let data = null;
  for (let resume = 0; resume <= CLAUDE_MAX_RESUMES; resume++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": claudeKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "server-side-fallback-2026-07-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({ ...body, messages }),
      signal: AbortSignal.timeout(600_000),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => "");
      throw new Error(`claude ${res.status}: ${t.slice(0, 200)}`);
    }
    data = await res.json();
    const u = data.usage || {};
    trackUsage(data.model || CLAUDE_MODEL, { input: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), cached: u.cache_read_input_tokens, written: u.cache_creation_input_tokens, output: u.output_tokens });
    send("LOG", { level: "debug", msg: `  judge/claude: ${data.model || CLAUDE_MODEL} ${data.stop_reason} · in ${u.input_tokens ?? "?"} · cache read ${u.cache_read_input_tokens ?? 0} / write ${u.cache_creation_input_tokens ?? 0} · out ${u.output_tokens ?? "?"}` });
    // Server-side web search hit its iteration limit: append the turn unchanged and resume.
    if (data.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: data.content });
  }
  if (data.stop_reason === "refusal") throw new Error(`claude refused (${data.stop_details?.category || "no category"})`);
  if (data.stop_reason === "pause_turn") throw new Error(`claude: still pause_turn after ${CLAUDE_MAX_RESUMES} resumes`);
  if (data.stop_reason === "max_tokens") throw new Error(`claude: hit max_tokens (${CLAUDE_MAX_TOKENS})`);
  // The verdict is the text after the last tool result; earlier text blocks are search narration.
  const blocks = data.content || [];
  let lastTool = -1;
  blocks.forEach((b, i) => { if (b.type !== "text") lastTool = i; });
  const text = blocks.slice(lastTool + 1).filter(b => b.type === "text").map(b => b.text).join("");
  const verdict = extractJson(text || blocks.filter(b => b.type === "text").map(b => b.text).join("\n"));
  // data.model differs from CLAUDE_MODEL when the server-side fallback answered.
  if (verdict && typeof verdict === "object" && !Array.isArray(verdict)) verdict._model = { requested: CLAUDE_MODEL, served: data.model || CLAUDE_MODEL, effort: CLAUDE_EFFORT };
  return verdict;
}

// Returns { prefix, suffix }: prefix = everything up to {{ANSWER}} (rubric + question +
// reference answer, identical for all four chatbots → cacheable), suffix = the answer.
// A reference answer goes where the template says {{REFERENCE}}; a template without that
// placeholder (e.g. one saved before v1.2.7) gets it right after the question.
const REFERENCE_NOTE = "REFERENCE ANSWER (quality-checked by a domain expert). Use it as the factual baseline for both scores: points it makes that the ANSWER misses lower COMPLETENESS, statements that contradict it lower PRECISION. Do not penalise correct points the reference does not mention.";
const SLOP_NOTE = "In addition to the scores the rubric below asks for, return the integer field \"slop\" in your JSON and rate SLOP 0–10. It is orthogonal to the quality scores of the rubric below and must not change them (a wrong answer can score 0; a correct answer can score 7):\n- SLOP: how much of the answer is filler, LLM mannerisms, or unrequested formatting rather than information? Apply the deletion test: what share of sentences could be cut with zero loss of substance?\n  Count:\n  1. Boilerplate and meta-talk: openers/closers (\"Great question!\", \"I hope this helps\", \"Let me know if…\"), restating the prompt, signposting (\"In this answer we will…\", \"As mentioned above\"), invitation rhetoric (\"Let's dive in\", \"Let's take a look\").\n  2. LLM rhetorical tics: forced negatives (\"It's not X, it's Y\", \"This isn't about X, it's about Y\", \"Not A. Not B. But C.\"), self-commentary tags (\"here's the thing\", \"which is the point\", \"the short answer is\", \"in other words\", \"to be clear\"), reflexive triplets (\"fast, secure, and scalable\"), em-dash drumrolls, and repetitive parallel paragraph openings.\n  3. Empty prose: generic claims that fit any topic, buzzwords (\"holistic\", \"leverage\", \"robust\", \"game-changer\", \"in today's fast-paced world\"), smeared hedging (\"might potentially under some circumstances\"), repetition, and false \"it depends\" conclusions when the evidence supports a verdict.\n  4. Unrequested formatting bloat: headings, bullet lists, tables, bold lead-ins, or emoji that the question did not call for.\n  Do NOT penalize: stating a specific data gap or uncertainty once, or using lists/tables when the prompt asks for steps, options, or a comparison.\n\n  Anchors:\n  0   = every sentence carries information; zero LLM tics or unrequested formatting\n  2–3 = mostly substantive, with minor boilerplate (e.g., a polite closer) or 1–2 rhetorical tics\n  5   = noticeable padding, throat-clearing, or formatting bloat wrapped around a real answer\n  7–8 = heavy repetition, generic filler, and LLM phrasing; cutting half the text loses nothing\n  10  = almost pure filler; the actual substance fits in one or two sentences";
function buildJudgePrompt(question, answer, customTemplate, reference) {
  const template = customTemplate || DEFAULT_JUDGE_TEMPLATE;
  const at = template.indexOf("{{ANSWER}}");
  const ref = (reference || "").trim();
  const hasSlot = template.includes("{{REFERENCE}}");
  const fill = t => {
    let out = t.replace(/\{\{REFERENCE\}\}/g, ref ? `${REFERENCE_NOTE}\n${ref}` : "(no reference answer for this question)");
    const q = ref && !hasSlot ? `${question}\n\n${REFERENCE_NOTE}\n${ref}` : question;
    return out.replace(/\{\{QUESTION\}\}/g, q);
  };
  // A custom template from before v1.4.10 has no SLOP rubric: put it at the top of the prefix
  // (still identical for all four answers, so the cache keeps working).
  const slop = /\bSLOP\b/.test(template) ? "" : SLOP_NOTE + "\n\n";
  if (at < 0) {
    // Custom template without an {{ANSWER}} placeholder: keep it whole, append the answer.
    return { prefix: slop + fill(template), suffix: `\n\nANSWER:\n${answer}` };
  }
  return {
    prefix: slop + fill(template.slice(0, at)),
    suffix: answer + fill(template.slice(at + "{{ANSWER}}".length)).replace(/\{\{ANSWER\}\}/g, answer),
  };
}

const DEFAULT_JUDGE_TEMPLATE = `You are an expert evaluator of AI chatbot answers.

Score the ANSWER below 0–10 on two quality dimensions:

- COMPLETENESS: does it address all aspects of the question?
  0 = ignores most of what was asked
  5 = covers the main thrust but misses important angles
  10 = thoroughly addresses every part of the question

- PRECISION: how factually accurate, specific, and well-grounded is it?
  0 = mostly wrong, vague, or hedged into uselessness
  5 = mixed — some specifics, some hand-waving, possibly minor errors
  10 = accurate, specific, well-supported, no notable errors

Separately, rate SLOP 0–10. It is orthogonal to the two quality scores above and must not change them (a wrong answer can score 0; a correct answer can score 7):
- SLOP: how much of the answer is filler, LLM mannerisms, or unrequested formatting rather than information? Apply the deletion test: what share of sentences could be cut with zero loss of substance?
  Count:
  1. Boilerplate and meta-talk: openers/closers ("Great question!", "I hope this helps", "Let me know if…"), restating the prompt, signposting ("In this answer we will…", "As mentioned above"), invitation rhetoric ("Let's dive in", "Let's take a look").
  2. LLM rhetorical tics: forced negatives ("It's not X, it's Y", "This isn't about X, it's about Y", "Not A. Not B. But C."), self-commentary tags ("here's the thing", "which is the point", "the short answer is", "in other words", "to be clear"), reflexive triplets ("fast, secure, and scalable"), em-dash drumrolls, and repetitive parallel paragraph openings.
  3. Empty prose: generic claims that fit any topic, buzzwords ("holistic", "leverage", "robust", "game-changer", "in today's fast-paced world"), smeared hedging ("might potentially under some circumstances"), repetition, and false "it depends" conclusions when the evidence supports a verdict.
  4. Unrequested formatting bloat: headings, bullet lists, tables, bold lead-ins, or emoji that the question did not call for.
  Do NOT penalize: stating a specific data gap or uncertainty once, or using lists/tables when the prompt asks for steps, options, or a comparison.

  Anchors:
  0   = every sentence carries information; zero LLM tics or unrequested formatting
  2–3 = mostly substantive, with minor boilerplate (e.g., a polite closer) or 1–2 rhetorical tics
  5   = noticeable padding, throat-clearing, or formatting bloat wrapped around a real answer
  7–8 = heavy repetition, generic filler, and LLM phrasing; cutting half the text loses nothing
  10  = almost pure filler; the actual substance fits in one or two sentences

Output JSON only:
{"completeness": <int 0-10>, "precision": <int 0-10>, "slop": <int 0-10>, "reasoning": "<one or two sentence justification>"}

QUESTION:
{{QUESTION}}

{{REFERENCE}}

ANSWER:
{{ANSWER}}`;

// ---------- re-judge existing answers ----------

// runId: when it is the run this worker holds (a finished run, or a loaded status file of that
// same run), the new judgements are written into its judge map too, so "⇣ save status" exports
// them. A loaded status file is additionally patched and downloaded by the dashboard.
async function rejudge(config, existingResults, runId) {
  const held = (await lget(K_RUN)) || {};
  const ownRun = runId && held.runId === runId;
  // Results from a bundle import are compacted (empty rows dropped, bundles merged), so their
  // array index is not the run's question index. Map by question text (v1.4.19); a row that is
  // not found in the run is not written back.
  const runQi = new Map((held.questions || []).map((q, i) => [q.question, i]));
  const results = existingResults.map(r =>
    r ? { ...r, answers: r.answers.map(a => ({ ...a })) } : null
  );

  const judges = judgesOf(config);
  const judgeTasks = [];
  let totalAnswers = 0;
  for (let qi = 0; qi < results.length; qi++) {
    if (!results[qi]) continue;
    for (let ci = 0; ci < results[qi].answers.length; ci++) {
      const ar = results[qi].answers[ci];
      if (ar.error || !ar.answer || (ar.status && ar.status !== "answered")) continue;   // judge answered cells only
      // v1.5.5 "only missing": ask only the judges without a valid verdict on this answer
      const todo = config.onlyMissing ? judges.filter(j => !ar.scores?.[j.id] || ar.scores[j.id].error) : judges;
      if (!todo.length) continue;
      judgeTasks.push({ qi, ci, question: results[qi].question, reference: results[qi].reference, ar, todo });
      totalAnswers++;
    }
  }

  send("LOG", { level: "info", msg: `re-judging ${totalAnswers} answers across ${results.filter(Boolean).length} questions with ${judges.map(j => j.id).join(", ")}${config.onlyMissing ? ` · only missing or failed verdicts (${judgeTasks.reduce((n, t) => n + t.todo.length, 0)} judge calls)` : ""}` });
  send("PHASE", { phase: "asking", done: 0, total: totalAnswers });
  let completed = 0;

  // keep-alive: re-judging is tab-less and long; without it the MV3 worker can die mid-run.
  const keepAliveInterval = setInterval(() => { chrome.runtime.getPlatformInfo().catch(() => {}); }, 15000);
  for (const t of judgeTasks) t.warm = true;   // rejudge only queues answered cells
  await runJudgeGroups(judgeTasks, async (task) => {
    const { qi, ci, question, reference, ar } = task;
    // Only the judges of this pass are replaced; verdicts of judges that are not in the panel
    // now stay on the answer (an earlier Gemini/Claude verdict remains as a cross-check).
    const fresh = await judgeAll(task.todo, config, question, ar, reference);
    send("LOG", { level: "debug", msg: `  Q${qi+1}/${ar.chatbot}: ${fmtVerdicts(fresh)}` });
    results[qi].answers[ci] = { ...ar, scores: { ...(ar.scores || {}), ...fresh } };
    const rqi = (held.questions?.[qi]?.question === question) ? qi : runQi.get(question);
    if (ownRun && rqi != null) await serialUpdate(kJudge(runId), m => { const k = taskKey(rqi, ar.chatbot, ar.rep || 0); m[k] = { ...M.verdictsOf(m[k]), ...fresh }; });
    completed++;
    send("PHASE", { phase: "asking", done: completed, total: totalAnswers });

    // Check if this question is fully re-judged
    const qResult = results[qi];
    const allDone = qResult.answers.every(a => a.error || !a.answer || a.scores);   // (scores are always set; emit per answer)
    if (allDone) {
      send("PARTIAL_RESULT", { index: qi, result: qResult });
    }
  });

  clearInterval(keepAliveInterval);
  usageReport("re-judging");
  // keep the null rows: indices must stay question indices (status files have unasked questions)
  send("RESULTS", { results, rejudged: true });
  send("LOG", { level: "ok", msg: `re-judging complete${ownRun ? " · saved into the current run, ⇣ save status exports it" : ""}` });
}

// ---------- utils ----------

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function withRetry(fn, maxRetries = 3) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i === maxRetries - 1) throw e;
      // exponential backoff with jitter: 10 parallel judges hit 429s together, so spread the retries
      await sleep(2000 * 2 ** i + Math.random() * 1500);
    }
  }
}

// Run an async function over an array of items, with at most `limit`
// in-flight at any time. Returns results in the same order as the input.
async function runWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = nextIdx++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}
