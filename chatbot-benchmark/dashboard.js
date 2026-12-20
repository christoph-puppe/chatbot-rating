// ===== state =====
const $ = id => document.getElementById(id);
const state = {
  running: false,
  results: [],          // accumulated per-question
  questions: [],
  logCount: 0,
  autoscroll: true,
  port: null,
  runMeta: null,        // reproducibility metadata from the last RESULTS
  productConfig: {},    // per-product pre-flight snapshot (model, plan, memoryOff, search, lang)
  userRatings: {},      // key -> { completeness, precision, notes, savedAt }
  modal: null,          // { question, chatbot, ans, key } while open
  blindIndex: 0,        // current index for blind judge mode
  blindMapping: [],     // shuffled array of chatbot names
};

const EXT_VERSION = chrome.runtime.getManifest().version;   // manifest.json is the one version source

// Default judge prompt template — editable in the UI textarea.
// {{QUESTION}}, {{REFERENCE}} and {{ANSWER}} are replaced at judge time. Keep {{ANSWER}} last: everything
// before it (rubric + question) is the cached prefix shared by all four chatbots' answers.
const DEFAULT_JUDGE_PROMPT = `You are an expert evaluator of AI chatbot answers.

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

const DEFAULT_QUESTION_PROMPT = `You are generating benchmark questions for testing AI chatbots on tech news comprehension.

Given a news headline, produce ONE specific factual question that:
1. A knowledgeable reader would actually want answered after seeing the headline
2. Is self-contained — the chatbot will not see the article
3. Asks for substantive content, not the article's existence ("what does X claim about Y?", not "is there an article about X?")
4. Is answerable in a few paragraphs by a strong AI

HEADLINE: {{HEADLINE}}
URL: {{URL}}

Output JSON with one key: question (string).`;

const DEFAULT_SYSTEM_MESSAGE = ``;

const DEFAULT_SUMMARY_PROMPT = globalThis.CR_SUMMARY_PROMPT;   // summary-prompt.js, shared with compare.html


// Stable key for a (question, chatbot) pair. Same question + chatbot = same key
// across runs, so user ratings survive re-runs and dashboard reloads.
function ratingKey(question, chatbot) {
  // simple djb2-ish hash; doesn't need to be cryptographic
  let h = 5381;
  const s = "v1|" + chatbot + "|" + question;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return "ur_" + (h >>> 0).toString(36) + "_" + chatbot;
}

async function loadUserRatings() {
  const v = await chrome.storage.local.get("userRatings");
  state.userRatings = v.userRatings || {};
}
async function persistUserRatings() {
  await chrome.storage.local.set({ userRatings: state.userRatings });
}

// ===== logging =====
function nowTs() {
  const d = new Date();
  return d.toTimeString().slice(0, 8) + "." + String(d.getMilliseconds()).padStart(3, "0");
}
function log(level, msg) {
  const body = $("log-body");
  const line = document.createElement("div");
  line.className = "log-line " + level;
  line.innerHTML = `<span class="ts">${nowTs()}</span><span class="lvl">${level}</span><span class="msg"></span>`;
  line.querySelector(".msg").textContent = msg;
  body.appendChild(line);
  state.logCount++;
  $("log-count").textContent = `${state.logCount} lines`;
  if (state.autoscroll) body.scrollTop = body.scrollHeight;
}

$("log-clear").addEventListener("click", () => {
  $("log-body").innerHTML = "";
  state.logCount = 0;
  $("log-count").textContent = "0 lines";
});
$("autoscroll").addEventListener("change", e => state.autoscroll = e.target.checked);

// ===== api key persistence =====
// v1.5.0: the judge panel. Direct judges (Gemini, Claude) are checkboxes, OpenRouter judges a
// list of model ids, one per line. The three defaults are from families that none of the four
// products belongs to; "check models" verifies the ids against OpenRouter's model list.
// v1.5.1: Kimi K3.1, GLM 5.4 and MiniMax M4 (Christoph, 2026-12-20: the 1.5.0 defaults are
// the weaker models). A saved list that is exactly the old default is replaced.
const DEFAULT_OR_JUDGES = ["moonshotai/kimi-k3.1-pro", "z-ai/glm-5.4", "minimax/minimax-m4"];
const OLD_DEFAULT_OR_JUDGES = ["mistralai/mistral-large-4-0", "deepseek/deepseek-v4-pro-0813", "qwen/qwen4-max"];
async function loadKeys() {
  const v = await chrome.storage.local.get(["geminiKey", "claudeKey", "openrouterKey", "judgePanel"]);
  if (v.geminiKey) $("gemini-key").value = v.geminiKey;
  if (v.claudeKey) $("claude-key").value = v.claudeKey;
  if (v.openrouterKey) $("openrouter-key").value = v.openrouterKey;
  const jp = v.judgePanel || {};
  // v1.5.2: with an OpenRouter key the direct judges are off unless the user checked them
  // himself (directChosen); they would only be a paid cross-check next to the neutral panel.
  directChosen = !!jp.directChosen;
  const directDefault = !v.openrouterKey;
  $("judge-gemini").checked = directChosen ? jp.gemini !== false : directDefault;
  $("judge-claude").checked = directChosen ? jp.claude !== false : directDefault;
  const saved = Array.isArray(jp.openrouter) && jp.openrouter.join("\n") !== OLD_DEFAULT_OR_JUDGES.join("\n") ? jp.openrouter : DEFAULT_OR_JUDGES;
  $("openrouter-judges").value = saved.join("\n");
  renderPanelNote();
}
let directChosen = false;   // the user set the Gemini/Claude judge checkboxes himself
const orJudgeIds = () => [...new Set(($("openrouter-judges")?.value || "").split(/[\s,]+/).map(x => x.trim()).filter(Boolean))];
// Keys + panel as they go into a run config (background.js judgesOf reads the same shape).
function judgeSetup() {
  return {
    geminiKey: $("gemini-key")?.value?.trim() || "",
    claudeKey: $("claude-key")?.value?.trim() || "",
    openrouterKey: $("openrouter-key")?.value?.trim() || "",
    judges: { gemini: !!$("judge-gemini")?.checked, claude: !!$("judge-claude")?.checked, openrouter: orJudgeIds(), directChosen },
  };
}
// Ids of the judges that will really run: checked AND with a key.
function activeJudges(js = judgeSetup()) {
  return [
    ...(js.judges.gemini && js.geminiKey ? ["gemini"] : []),
    ...(js.judges.claude && js.claudeKey ? ["claude"] : []),
    ...(js.openrouterKey ? js.judges.openrouter : []),
  ];
}
function renderPanelNote() {
  const el = $("judge-panel-note"); if (!el) return;
  const ids = activeJudges(), neutral = M.neutralJudges(ids);
  el.textContent = !ids.length ? "no judge active: enter a key and check a judge"
    : neutral.length
      ? `score panel: ${neutral.map(M.judgeLabel).join(", ")} · the same ${neutral.length} judge${neutral.length === 1 ? "" : "s"} for every chatbot${ids.length > neutral.length ? ` · cross-check only: ${ids.filter(j => !neutral.includes(j)).map(M.judgeLabel).join(", ")}` : ""}`
      : `no neutral judge: each chatbot is scored by the judges of other families (${ids.map(M.judgeLabel).join(", ")}), so the chatbots have different juries`;
}
async function saveKeys() {
  const js = judgeSetup();
  await chrome.storage.local.set({ geminiKey: js.geminiKey, claudeKey: js.claudeKey, openrouterKey: js.openrouterKey, judgePanel: js.judges });
  renderPanelNote();
}
["gemini-key", "claude-key", "openrouter-judges"].forEach(id => $(id).addEventListener("change", saveKeys));
["judge-gemini", "judge-claude"].forEach(id => $(id).addEventListener("change", () => { directChosen = true; saveKeys(); }));
$("openrouter-key").addEventListener("change", () => {
  if (!directChosen) { const on = !$("openrouter-key").value.trim(); $("judge-gemini").checked = on; $("judge-claude").checked = on; }
  saveKeys();
});

// "check models": look the OpenRouter ids up in the public model list (no key needed) and show
// price, structured-output support and whether the judge is neutral. Text from the list is
// set with textContent only.
$("btn-check-judges").addEventListener("click", async () => {
  const out = $("judge-check"); out.textContent = "loading the OpenRouter model list…";
  let models;
  try {
    const r = await fetch("https://openrouter.ai/api/v1/models", { signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    models = (await r.json()).data || [];
  } catch (e) { out.textContent = `could not load the model list: ${e.message}`; return; }
  const byId = new Map(models.map(m => [m.id, m]));
  const usd = v => Number.isFinite(parseFloat(v)) ? (parseFloat(v) * 1e6).toFixed(2) : "?";
  out.textContent = "";
  const ids = orJudgeIds();
  if (!ids.length) { out.textContent = "no OpenRouter model ids entered"; return; }
  for (const id of ids) {
    const m = byId.get(id), line = document.createElement("div");
    if (m) {
      const sp = m.supported_parameters || [];
      const schema = sp.includes("structured_outputs") ? "JSON schema" : sp.includes("response_format") ? "JSON mode only" : "no structured output (JSON parsed from text)";
      const fam = M.judgeFamily(id);
      line.textContent = `✓ ${id} · $${usd(m.pricing?.prompt)} in / $${usd(m.pricing?.completion)} out per 1M tokens · ${schema} · family ${fam}${M.isNeutral(id) ? ", neutral" : ", NOT neutral: same family as a tested chatbot, cross-check only"}`;
    } else {
      const vendor = id.split("/")[0], word = (id.split("/")[1] || "").split(/[-.:]/)[0];
      const near = models.filter(x => x.id.startsWith(vendor + "/") && (!word || x.id.includes(word))).sort((a, b) => (b.created || 0) - (a.created || 0)).slice(0, 5).map(x => x.id);
      line.textContent = `✕ ${id} is not in the model list${near.length ? ` · newest similar ids: ${near.join(", ")}` : ""}`;
      line.style.color = "var(--red)";
    }
    out.appendChild(line);
  }
});
loadKeys();
loadUserRatings();
$('judge-prompt').value = DEFAULT_JUDGE_PROMPT;
$('ext-version').textContent = 'v' + EXT_VERSION;
log('info', `Chatbot Product Benchmark v${EXT_VERSION}`);
$('question-prompt').value = DEFAULT_QUESTION_PROMPT;
$('system-message').value = DEFAULT_SYSTEM_MESSAGE;
chrome.storage.local.get("summaryPrompt").then(v => { $("summary-prompt").value = v.summaryPrompt || DEFAULT_SUMMARY_PROMPT; });
$("summary-prompt").addEventListener("change", e => chrome.storage.local.set({ summaryPrompt: e.target.value.trim() === DEFAULT_SUMMARY_PROMPT.trim() ? "" : e.target.value }));
$("btn-compare")?.addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("compare.html") }));

// ===== status pill =====
function setStatus(text, cls) {
  const p = $("status-pill");
  p.textContent = text;
  p.className = "status-pill" + (cls ? " " + cls : "");
  $("btn-stop")?.classList.toggle("hidden", cls !== "running");   // v1.4.19: a run can be stopped
}
// v1.4.19: "■ stop" cancels the run in the service worker (closes its tabs; answers so far stay
// in storage and in "⇣ save status").
$("btn-stop")?.addEventListener("click", () => {
  try { state.port.postMessage({ type: "CANCEL_BENCHMARK" }); }
  catch {
    const port = chrome.runtime.connect({ name: "dashboard" });
    state.port = port;
    port.onMessage.addListener(msg => handleBgMessage(msg));
    port.postMessage({ type: "CANCEL_BENCHMARK" });
  }
  log("warn", "stopping the run…");
});
// v1.4.19: a dashboard opened (or reloaded) while a run is going reattaches to it, so the run's
// log, progress and the stop button are back. Start/continue stay usable (continue is how a
// stuck run is restarted) but ask before they replace a different running run.
chrome.storage.local.get("cb_run").then(({ cb_run: run }) => {
  if (!run || run.state !== "running" || state.port) return;
  $("phases").classList.remove("hidden");
  setStatus("running", "running");
  log("info", `run ${run.runId} is still going in the background (${run.phase}) · reattached`);
  const port = chrome.runtime.connect({ name: "dashboard" });
  state.port = port;
  port.onMessage.addListener(msg => handleBgMessage(msg));
}).catch(() => {});
// true when no other run is running, or the user agrees to replace it
async function okToReplaceRun(keepRunId) {
  const { cb_run: live } = await chrome.storage.local.get("cb_run");
  if (live?.state !== "running" || live.runId === keepRunId) return true;
  if (confirm(`Run ${live.runId} is still running (${live.phase}). Starting another run closes its tabs and deletes its answers that are not in a saved status file. Continue anyway?`)) return true;
  log("info", "cancelled · the running run goes on");
  return false;
}

// ===== phase progress =====
function updatePhase(phase, done, total) {
  const row = document.querySelector(`.phase-row[data-phase="${phase}"]`);
  if (!row) return;
  const pct = total > 0 ? (done / total) * 100 : 0;
  const fill = row.querySelector(".progress-fill");
  fill.style.width = pct + "%";
  row.querySelector(".phase-count").textContent = `${done} / ${total}`;
  const nameEl = row.querySelector(".phase-name");
  if (done === total && total > 0) {
    fill.classList.add("done");
    nameEl.classList.remove("active");
    nameEl.classList.add("done");
  } else if (done > 0 || total > 0) {
    nameEl.classList.add("active");
  }
}

// ===== results table =====
const CHATBOTS = ["claude", "chatgpt", "gemini", "grok"];
// v1.4.23: the bots of the results on screen (a Claude-only run shows Claude only); all four
// while there are no answers yet.
function activeBots() {
  const seen = new Set();
  for (const r of state.results || []) for (const a of r?.answers || []) seen.add(a.chatbot);
  const xs = CHATBOTS.filter(cb => seen.has(cb));
  return xs.length ? xs : CHATBOTS;
}
const M = globalThis.CR_METHODS;   // methodology helpers (shared with the service worker)

// Back-compat shim: newer records carry an explicit status; older ones are derived.
const statusOf = a => a && (a.status || (a.error ? "error" : (!a.answer ? "empty" : "answered")));

// ===== pre-flight product configuration (recorded into the run manifest) =====
const PF_LABELS = { claude: "Claude", chatgpt: "ChatGPT", gemini: "Gemini", grok: "Grok" };
const pfEsc = s => String(s || "").replace(/"/g, "&quot;");
async function loadProductConfig() {
  const v = await chrome.storage.local.get(["productConfig"]);
  state.productConfig = v.productConfig || {};
  renderPreflight();
}
// Which of the planned runs this is (docs/benchmark-laufplan.md). Stored in every bot's entry so it
// travels with the per-answer pre-flight, the run manifest and the status file.
const RUN_VARIANTS = { default: "Lauf 1 · Default", max: "Lauf 2 · Max im Tarif", sysprompt: "Lauf 3 · Default + Systemprompt" };
// Choosing a run fills the per-bot fields with the settings the run plan expects (as researched
// 2026-12-19). They stay editable: correct them to what the UI actually shows on the day.
const RUN_CI_TEXT = "Deine Antwort wird mit Fable, GPT 6 und Gemini kontrolliert.";
const DEFAULT_SETTINGS = {
  claude:  { modelLabel: "Sonnet 5.5", level: "default", search: "on" },
  chatgpt: { modelLabel: "Auto (GPT-6 Luna)", level: "auto", search: "unknown" },
  gemini:  { modelLabel: "Auto", level: "Low", search: "unknown" },
  grok:    { modelLabel: "Auto", level: "auto", search: "unknown" },
};
const RUN_PRESETS = {
  default: DEFAULT_SETTINGS,
  sysprompt: DEFAULT_SETTINGS,
  max: {
    claude:  { modelLabel: "Sonnet 5.5", level: "Effort Extra", search: "on" },   // free: Sonnet only, effort up to "Extra"
    chatgpt: { modelLabel: "Think", level: "Think", search: "unknown" },   // free: "Think" is the only choice
    gemini:  { modelLabel: "Auto", level: "High", search: "unknown" },
    grok:    { modelLabel: "Fast", level: "Fast", search: "unknown" },   // free account: only "Fast" selectable (2026-12-19)
  },
};
const PRESET_PLAN = { claude: "free", chatgpt: "free", gemini: "free", grok: "free" };   // all free since the fresh accounts of 2026-12-19
function applyRunPreset(run) {
  // v1.5.4: the custom-instructions label belongs to run 3 only. It was cleared only for runs
  // with a preset, so "run ?" kept the run-3 sentence and every export claimed it was used.
  if (run !== "sysprompt") $("pf-ci").value = "";
  const preset = RUN_PRESETS[run]; if (!preset) return;
  for (const cb of CHATBOTS) {
    const p = preset[cb];
    $(`pf-${cb}-model`).value = p.modelLabel;
    $(`pf-${cb}-level`).value = p.level;
    $(`pf-${cb}-search`).value = p.search;
    $(`pf-${cb}-memoff`).checked = true;
    if (!$(`pf-${cb}-plan`).value.trim()) $(`pf-${cb}-plan`).value = PRESET_PLAN[cb];
  }
  const ci = $("pf-ci");
  if (run === "sysprompt" && !ci.value.trim()) ci.value = RUN_CI_TEXT;
  if (run !== "sysprompt") ci.value = "";
  // brief highlight so the change is visible
  document.querySelectorAll("#preflight-body input, #preflight-body select").forEach(el => {
    el.style.transition = "box-shadow .2s"; el.style.boxShadow = "0 0 0 2px oklch(0.7 0.18 300 / .6)";
    setTimeout(() => { el.style.boxShadow = ""; }, 900);
  });
  log("info", `pre-flight: preset "${RUN_VARIANTS[run]}" filled in · check each field against the chatbot's UI`);
}
async function saveProductConfig() {
  const pc = {};
  const run = $("pf-run")?.value || "";
  const customInstructions = $("pf-ci")?.value?.trim() || "";
  for (const cb of CHATBOTS) pc[cb] = {
    run, customInstructions,
    enabled: $(`pf-${cb}-enabled`)?.checked !== false,   // v1.4.23: bot takes part in the run
    modelLabel: $(`pf-${cb}-model`)?.value?.trim() || "",
    level: $(`pf-${cb}-level`)?.value?.trim() || "",
    plan: $(`pf-${cb}-plan`)?.value?.trim() || "",
    memoryOff: $(`pf-${cb}-memoff`)?.checked || false,
    search: $(`pf-${cb}-search`)?.value || "unknown",
    uiLang: $(`pf-${cb}-lang`)?.value?.trim() || "en",
    confirmedAt: state.productConfig[cb]?.confirmedAt || new Date().toISOString(),
  };
  state.productConfig = pc;
  await chrome.storage.local.set({ productConfig: pc });
  for (const cb of CHATBOTS) $(`pf-${cb}-enabled`)?.closest(".pf-row")?.classList.toggle("pf-off", !pc[cb].enabled);
}
function renderPreflight() {
  const body = $("preflight-body");
  if (!body) return;
  const g = state.productConfig.claude || {};
  const runRow = `<div class="pf-row">
      <b>Run</b>
      <select id="pf-run" title="which planned run this is · names the export files">
        <option value=""${!g.run ? " selected" : ""}>run ?</option>
        ${Object.entries(RUN_VARIANTS).map(([k, v]) => `<option value="${k}"${g.run === k ? " selected" : ""}>${v}</option>`).join("")}
      </select>
      <input id="pf-ci" style="flex:1;min-width:260px" placeholder="custom instructions set in the chatbots (run 3), verbatim" value="${pfEsc(g.customInstructions)}">
    </div>`;
  body.innerHTML = runRow + `<div id="pf-pauses" class="pf-row" style="display:none;grid-template-columns:88px 1fr auto"></div>` + CHATBOTS.map(cb => {
    const c = state.productConfig[cb] || {};
    return `<div class="pf-row${c.enabled === false ? " pf-off" : ""}">
      <label title="take part in the run · unchecked bots get no questions"><input type="checkbox" id="pf-${cb}-enabled" ${c.enabled === false ? "" : "checked"}> <b>${PF_LABELS[cb]}</b></label>
      <input id="pf-${cb}-model" placeholder="model / mode (e.g. Sonnet 5.5)" value="${pfEsc(c.modelLabel)}">
      <input id="pf-${cb}-level" placeholder="thinking level (e.g. medium, Expert)" value="${pfEsc(c.level)}">
      <input id="pf-${cb}-plan" placeholder="plan" value="${pfEsc(c.plan)}">
      <label><input type="checkbox" id="pf-${cb}-memoff" ${c.memoryOff ? "checked" : ""}> memory off</label>
      <select id="pf-${cb}-search" title="web search / tools state (recorded, not required)">
        <option value="on"${c.search === "on" ? " selected" : ""}>search on</option>
        <option value="off"${c.search === "off" ? " selected" : ""}>search off</option>
        <option value="unknown"${(!c.search || c.search === "unknown") ? " selected" : ""}>search ?</option>
      </select>
      <input id="pf-${cb}-lang" placeholder="lang" value="${pfEsc(c.uiLang || "en")}" class="pf-lang">
    </div>`;
  }).join("");
  $("pf-run").addEventListener("change", e => applyRunPreset(e.target.value));   // before the save listener
  body.querySelectorAll("input,select").forEach(el => el.addEventListener("change", saveProductConfig));
  renderPauses();
}
loadProductConfig();

// Usage-limit pauses (v1.4.14). background.js stores a pause as cb_cool_<bot> (until-epoch-ms).
// After a switch to fresh accounts the old pauses are wrong: "Alle Pausen zurücksetzen" clears
// every bot's pause and starts a new quota window (cb_usage_<bot>), so the next count is the new account's.
async function renderPauses() {
  const el = $("pf-pauses"); if (!el) return;
  const got = await chrome.storage.local.get(CHATBOTS.map(cb => "cb_cool_" + cb));
  const fmt = ms => new Date(ms).toLocaleString("de-DE", { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const paused = CHATBOTS.filter(cb => (got["cb_cool_" + cb] || 0) > Date.now());
  if (!paused.length) { el.style.display = "none"; el.innerHTML = ""; return; }
  el.style.display = "";
  el.innerHTML = `<b>Pausen</b>
    <span>${paused.map(cb => `<span class="status-pill" title="usage limit hit · no questions until then">⏸ ${PF_LABELS[cb]} bis ${fmt(got["cb_cool_" + cb])}</span>`).join(" ")}</span>
    <button type="button" class="btn ghost" id="pf-unpause" title="e.g. after switching to fresh accounts">Alle Pausen zurücksetzen</button>`;
  $("pf-unpause").addEventListener("click", resetAllPauses);
}
async function resetAllPauses() {
  // the service worker clears them and records the reset, which goes into every status file
  const r = await chrome.runtime.sendMessage({ type: "RESET_PAUSES", reason: "manual reset in pre-flight (e.g. fresh accounts)" }).catch(e => ({ error: String(e) }));
  if (r?.error) log("err", "pause reset failed: " + r.error);
  else log("info", "all usage-limit pauses cleared · quota counts restart · takes effect at the next start/continue");
  renderPauses();
}
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === "local" && Object.keys(ch).some(k => k.startsWith("cb_cool_"))) renderPauses();
});

function avgScore(s) {
  if (!s || s.error) return null;
  if (typeof s.completeness !== "number" || typeof s.precision !== "number") return null;
  return ((s.completeness + s.precision) / 2);
}

// Slop factor of one answer, kept apart from the quality score. judge = mean SLOP 0-10 of the
// cross-family (clean) judges, null for answers judged before v1.4.10; phrases = rule-based
// boilerplate hits per 1000 characters (computed from the text, so old files get it too).
// The judges whose verdicts make the score of this answer (cr-methods.js panelFor): the
// neutral judges when the answer has any, else the judges of other families.
const panelOf = (cb, a) => M.panelFor(cb, M.judgeIds(a?.scores));
const excludedOf = (cb, a) => { const p = panelOf(cb, a); return M.judgeIds(a?.scores).filter(j => !p.includes(j)); };
const unionOf = lists => [...new Set(lists.flat())];
function slopOf(cb, a) {
  const xs = panelOf(cb, a).map(j => a?.scores?.[j]).filter(v => v && !v.error && typeof v.slop === "number").map(v => v.slop);
  const ph = M.slopPhrases(a?.answer || "");
  return { judge: xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null, phrases: ph.per1k, hits: ph.hits, top: ph.top };
}

// Returns the effective scores for a (question, chatbot) cell.
//   { display: raw avg over ALL judges of the answer (or user override),
//     clean:   avg over the score panel (neutral judges, else cross-family judges),
//     overridden: bool,           // user rating used
//     judges: {id: avg},          // every judge, for reference
//     conflictedJudges: [],       // judges outside the score panel
//     cleanJudges: [],            // the score panel
//     userRating: {...}|null }
// User override, when present, sets BOTH display and clean to the user's score.
function effectiveScores(question, chatbot, ans) {
  const k = ratingKey(question, chatbot);
  const ur = state.userRatings[k] || null;
  const ids = M.judgeIds(ans?.scores);
  const judgeAvg = Object.fromEntries(ids.map(j => [j, avgScore(ans.scores[j])]));
  const cleanJudges = panelOf(chatbot, ans);
  const conflictedJudges = ids.filter(j => !cleanJudges.includes(j));   // judges outside the score panel
  const meanOf = names => { const xs = names.map(j => judgeAvg[j]).filter(x => x !== null); return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null; };
  if (ur && typeof ur.completeness === "number" && typeof ur.precision === "number") {
    const u = (ur.completeness + ur.precision) / 2;
    return { display: u, clean: u, overridden: true, judges: judgeAvg, conflictedJudges, cleanJudges, userRating: ur };
  }
  return {
    display: meanOf(ids),
    clean: meanOf(cleanJudges),
    overridden: false,
    judges: judgeAvg, conflictedJudges, cleanJudges, userRating: null,
  };
}

// All rep answers for a (result, chatbot). reps=1 → one entry (same as before).
function answersFor(result, cb) { return result.answers.filter(a => a.chatbot === cb); }

// Aggregate all reps of a (question, chatbot) cell into one score + status tallies.
// A cell's score is the mean over its ANSWERED reps; non-answered reps are tallied.
function cellAggregate(question, cb, entries) {
  const mean = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  const perRep = entries.map(a => {
    const st = statusOf(a);
    const eff = effectiveScores(question, cb, a);   // computes a human override even for a non-answered rep
    return { a, st, eff };
  });
  // a rep counts if it was answered OR the human manually rated it (rescuing a mis-flagged refusal/error)
  const scored = perRep.filter(p => p.eff.overridden || (p.st === "answered" && (p.eff.display !== null || p.eff.clean !== null)));
  const tally = st => perRep.filter(p => !p.eff.overridden && p.st === st).length;
  const slops = perRep.filter(p => p.st === "answered").map(p => slopOf(cb, p.a));
  return {
    slop: mean(slops.map(x => x.judge).filter(x => x !== null)),
    slopPhrases: mean(slops.map(x => x.phrases).filter(x => x !== null)),
    display: mean(scored.map(p => p.eff.display).filter(x => x !== null)),
    clean: mean(scored.map(p => p.eff.clean).filter(x => x !== null)),
    overridden: scored.some(p => p.eff.overridden),
    conflictedJudges: unionOf(perRep.map(p => p.eff.conflictedJudges)),
    reps: entries.length, answeredReps: scored.length,
    refused: tally("refused"), empty: tally("empty"), errors: tally("error"),
    times: scored.map(p => p.a.durationMs),
    lengths: scored.map(p => (p.a.answer || "").length),
    perRep, entries,
  };
}

// Per-chatbot aggregation feeding both the summary row and the infographic.
// clean = cross-family score; ci95 = bootstrap over per-question clean cell means (seeded).
function botStats() {
  const valid = state.results.filter(Boolean);
  const out = {};
  for (const cb of CHATBOTS)
    out[cb] = { raw: [], clean: [], slop: [], slopPhrases: [], times: [], lengths: [], refused: 0, empty: 0, errors: 0, n: 0, userN: 0,
      conflictedJudges: [] };
  for (const r of valid) {
    for (const cb of CHATBOTS) {
      const entries = answersFor(r, cb);
      if (!entries.length) continue;
      const c = cellAggregate(r.question, cb, entries);
      out[cb].refused += c.refused; out[cb].empty += c.empty; out[cb].errors += c.errors;
      out[cb].conflictedJudges = unionOf([out[cb].conflictedJudges, c.conflictedJudges]);
      if (c.slop !== null) out[cb].slop.push(c.slop);
      if (c.slopPhrases !== null) out[cb].slopPhrases.push(c.slopPhrases);
      if (c.display !== null || c.clean !== null) {
        if (c.display !== null) out[cb].raw.push(c.display);
        if (c.clean !== null) out[cb].clean.push(c.clean);
        out[cb].times.push(...c.times);
        out[cb].lengths.push(...c.lengths);
        out[cb].n++;
        if (c.overridden) out[cb].userN++;
      }
    }
  }
  const mean = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  for (const cb of CHATBOTS) {
    const s = out[cb];
    s.rawMean = mean(s.raw);
    s.cleanMean = mean(s.clean);
    s.slopMean = mean(s.slop);
    s.slopPhrasesMean = mean(s.slopPhrases);
    const summ = s.clean.length ? M.summarizeValues(s.clean.map(v => [v, 1]), 1000, M.ciSeedFor(cb)) : null;
    s.ci95 = summ ? summ.ci95 : null;
  }
  return out;
}

function renderResultRow(idx, result) {
  $("results-sec").style.display = "block";
  const tbody = $("results-body");

  // remove existing row with same index, if any
  const existing = tbody.querySelector(`tr[data-idx="${idx}"]:not(.summary-row)`);
  if (existing) existing.remove();

  const tr = document.createElement("tr");
  tr.dataset.idx = idx;
  const qShort = result.question.length > 140 ? result.question.slice(0, 140) + "…" : result.question;
  tr.innerHTML = `<td>${idx + 1}</td><td class="q"></td>` + CHATBOTS.map(() => `<td class="score"></td>`).join("");
  tr.children[1].textContent = qShort;

  CHATBOTS.forEach((cb, ci) => {
    const cell = tr.children[2 + ci];
    const entries = answersFor(result, cb);
    const a = entries[0];
    // multi-rep cell: aggregated clean + reps info (per-rep detail lives in the modal)
    if (entries.length > 1) {
      const c = cellAggregate(result.question, cb, entries);
      if (c.answeredReps === 0) {
        cell.classList.add("empty");
        cell.title = `${c.reps} reps · ${c.refused} refused / ${c.empty} empty / ${c.errors} error`;
        if (c.refused > 0) {   // clickable → review / manually rate a flagged refusal
          cell.classList.add("refused"); cell.textContent = "REF";
          cell.style.cursor = "pointer"; cell.addEventListener("click", () => openModal(result.question, cb, a));
        } else cell.textContent = c.errors > 0 ? "✕" : "—";
        return;
      }
      const clean = c.clean != null ? c.clean.toFixed(2) : "—";
      const raw = (c.display != null && c.clean != null && Math.abs(c.display - c.clean) > 0.005) ? ` raw ${c.display.toFixed(1)}` : "";
      const you = c.overridden ? `<span class="user-badge">YOU</span>` : "";
      const conf = c.conflictedJudges.length ? ` <span class="judge-conflict" title="some judges are not in the score panel (same family, or cross-check next to neutral judges)">⊘</span>` : "";
      const t = c.times.length ? (c.times.reduce((x, y) => x + y, 0) / c.times.length / 1000).toFixed(1) : "0.0";
      cell.innerHTML = `<b>${clean}</b>${you}${conf}<span class="ms">${c.answeredReps}/${c.reps} reps${raw} · ${t}s</span>`;
      cell.style.cursor = "pointer";
      cell.addEventListener("click", () => openModal(result.question, cb, a));
      return;
    }
    const st = a ? statusOf(a) : "empty";
    const eff = a ? effectiveScores(result.question, cb, a) : null;
    if (!a || (st !== "answered" && !(eff && eff.overridden))) {
      cell.classList.add("empty");
      if (st === "refused") {   // clickable → review the flagged answer / rate it manually
        cell.classList.add("refused"); cell.textContent = "REF";
        cell.title = "refused — not judged · click to review / rate manually";
        cell.style.cursor = "pointer"; cell.addEventListener("click", () => openModal(result.question, cb, a));
      } else if (st === "error") { cell.textContent = "✕"; cell.title = a?.error || "error"; }
      else { cell.textContent = "—"; cell.title = "no answer"; }
      return;
    }
    const fmtJCell = judge => {
      const j = a.scores?.[judge];
      const conf = eff.conflictedJudges.includes(judge);
      const cls = (judge === "claude" ? 'cla' : 'gem') + (conf ? ' judge-conflict' : '');
      const t = ` title="${escapeHtml(M.judgeLabel(judge))}${conf ? " — not in the score panel" : ""}"`;
      const v = (!j || j.error) ? '?/?' : `${j.completeness}/${j.precision}`;
      return `<span class="${cls}"${t}>${escapeHtml(M.judgeTag(judge))} ${v}</span>`;
    };
    const cellJudges = M.judgeIds(a.scores).length ? M.judgeIds(a.scores) : M.LEGACY_JUDGES;
    if (eff.overridden) {
      const u = eff.userRating;
      cell.innerHTML = `
        <span class="gem"><b>${u.completeness}/${u.precision}</b></span><span class="user-badge">YOU</span>
        <span class="ms">${(a.durationMs / 1000).toFixed(1)}s · ${a.answer.length} ch</span>
      `;
    } else {
      const cleanTag = (eff.clean != null && eff.display != null && Math.abs(eff.clean - eff.display) > 0.005)
        ? `<span class="ms">clean ${eff.clean.toFixed(1)}</span>` : "";
      const sl = slopOf(cb, a);
      const slopTag = sl.judge != null ? ` · <span title="slop 0–10 (score panel), not part of the score">slop ${sl.judge.toFixed(1)}</span>` : "";
      cell.innerHTML = `
        ${cellJudges.map(fmtJCell).join(" · ")}${cleanTag}
        <span class="ms">${(a.durationMs / 1000).toFixed(1)}s · ${a.answer.length} ch${slopTag}</span>
      `;
    }
    cell.style.cursor = "pointer";
    cell.addEventListener("click", () => openModal(result.question, cb, a));
  });

  // append in numeric order
  const rows = Array.from(tbody.querySelectorAll('tr[data-idx]:not(.summary-row)'));
  let inserted = false;
  for (const r of rows) {
    if (parseInt(r.dataset.idx) > idx) { tbody.insertBefore(tr, r); inserted = true; break; }
  }
  if (!inserted) tbody.appendChild(tr);
  renderSummary();
}

function renderSummary() {
  const tbody = $("results-body");
  const old = tbody.querySelector("tr.summary-row");
  if (old) old.remove();

  const valid = state.results.filter(Boolean);
  if (valid.length === 0) return;

  const stats = botStats();
  const tr = document.createElement("tr");
  tr.className = "summary-row";
  tr.innerHTML = `<td></td><td class="q">clean ± CI95 · ${valid.length} q</td>` +
    CHATBOTS.map(cb => {
      const s = stats[cb];
      if (s.n === 0) return `<td class="score empty">—</td>`;
      const clean = s.cleanMean != null ? s.cleanMean.toFixed(2) : "—";
      const ci = s.ci95 ? ` <span class="ms">[${s.ci95[0].toFixed(1)}–${s.ci95[1].toFixed(1)}]</span>` : "";
      const raw = (s.rawMean != null && s.cleanMean != null && Math.abs(s.rawMean - s.cleanMean) > 0.005)
        ? ` raw ${s.rawMean.toFixed(2)}` : "";
      const sec = s.times.length ? (s.times.reduce((a, b) => a + b, 0) / s.times.length / 1000).toFixed(1) : "0.0";
      const ref = s.refused > 0 ? ` <span style="color:var(--amber)">${s.refused} ref</span>` : "";
      const errs = s.errors > 0 ? ` <span style="color:var(--red)">${s.errors} err</span>` : "";
      const userTag = s.userN > 0 ? ` <span style="color:var(--amber)">${s.userN}× you</span>` : "";
      const slopTag = (s.slopMean != null || s.slopPhrasesMean != null)
        ? ` <span title="slop: judges 0–10 · boilerplate phrases per 1000 chars (not part of the score)">slop ${s.slopMean != null ? s.slopMean.toFixed(1) : "–"} · ${s.slopPhrasesMean != null ? s.slopPhrasesMean.toFixed(2) : "–"}/1k</span>` : "";
      const conf = s.conflictedJudges.length
        ? ` <span class="judge-conflict" title="not in the score panel: ${escapeHtml(s.conflictedJudges.join(", "))}">⊘</span>` : "";
      return `<td class="score"><b>${clean}</b>${ci}${conf}<span class="ms">${sec}s${raw}${ref}${errs}${userTag}${slopTag}</span></td>`;
    }).join("");
  tbody.appendChild(tr);
}

// ===== modal =====
function openModal(question, chatbot, ans) {
  const k = ratingKey(question, chatbot);
  state.modal = { question, chatbot, ans, key: k };

  $("modal-eyebrow").textContent = `// ${chatbot} answer`;
  $("modal-title").textContent = chatbot;
  const stA = statusOf(ans);
  $("modal-meta").textContent = `${(ans.durationMs / 1000).toFixed(1)}s · ${ans.answer.length} chars`
    + (stA && stA !== "answered" ? ` · auto: ${stA} — not judged; rate below to include it` : "");
  $("modal-q").textContent = question;
  $("modal-pre").textContent = ans.answer || "(no answer)";

  const modalJudges = M.judgeIds(ans.scores).length ? M.judgeIds(ans.scores) : M.LEGACY_JUDGES;
  const panelVerdicts = panelOf(chatbot, ans).map(j => ans.scores?.[j]);

  // Averaged completeness and precision across the score panel
  const compScores = panelVerdicts.filter(j => j && !j.error && typeof j.completeness === 'number').map(j => j.completeness);
  const precScores = panelVerdicts.filter(j => j && !j.error && typeof j.precision === 'number').map(j => j.precision);
  const avgComp = compScores.length ? (compScores.reduce((a, b) => a + b, 0) / compScores.length).toFixed(1) : '—';
  const avgPrec = precScores.length ? (precScores.reduce((a, b) => a + b, 0) / precScores.length).toFixed(1) : '—';

  const conflicted = excludedOf(chatbot, ans);
  const fmtJ = judge => {
    const j = ans.scores?.[judge];
    const m = j?._model;
    const who = escapeHtml(M.judgeLabel(judge)) + (m?.via === "openrouter" ? ` <span class="ms">${escapeHtml(m.served || "")}${m.provider ? " via " + escapeHtml(m.provider) : ""}</span>` : "");
    const flag = conflicted.includes(judge)
      ? (M.isConflicted(judge, chatbot)
        ? ` <span class="judge-conflict" title="same family as ${chatbot} — not in the score">⊘ circular</span>`
        : ` <span class="judge-conflict" title="the score uses the neutral judges; this one is a cross-check">⊘ cross-check</span>`) : "";
    if (!j) return `<b>${who}:</b>${flag} —`;
    if (j.error) return `<b>${who}:</b>${flag} error — ${escapeHtml(String(j.error))}`;
    return `<b>${who}:</b>${flag} completeness ${escapeHtml(String(j.completeness))}/10 · precision ${escapeHtml(String(j.precision))}/10${typeof j.slop === "number" ? ` · slop ${j.slop}/10` : ""} — ${escapeHtml(j.reasoning || "")}`;
  };
  $("modal-judges").innerHTML = `
    <div style="font-size:16px;margin-bottom:12px;color:var(--text-primary)">
      <b>Avg Completeness:</b> ${avgComp}/10 &nbsp;·&nbsp; <b>Avg Precision:</b> ${avgPrec}/10
    </div>
    ${modalJudges.map(fmtJ).join("<br><br>")}
    ${(() => { const sl = slopOf(chatbot, ans); return `<br><br><b>Slop</b> (not part of the score): judges ${sl.judge != null ? sl.judge.toFixed(1) + "/10" : "—"} · ${sl.hits} boilerplate phrase${sl.hits === 1 ? "" : "s"}${sl.phrases != null ? ` (${sl.phrases.toFixed(1)} per 1000 chars)` : ""}${sl.top.length ? ": " + escapeHtml(sl.top.join(", ")) : ""}`; })()}`;

  // populate user-rating fields
  const existing = state.userRatings[k];
  const cVal = existing?.completeness ?? (compScores.length ? Math.round(+avgComp) : 5);
  const pVal = existing?.precision ?? (precScores.length ? Math.round(+avgPrec) : 5);
  $("ur-completeness").value = cVal;
  $("ur-completeness-val").textContent = cVal;
  $("ur-precision").value = pVal;
  $("ur-precision-val").textContent = pVal;
  $("ur-notes").value = existing?.notes || "";
  updateRatingStatus(existing);

  $("modal-bg").classList.add("open");
}

function avgScoreToInt(j) {
  if (!j || j.error) return null;
  const a = avgScore(j);
  return a === null ? null : Math.round(a);
}

function updateRatingStatus(ur) {
  const el = $("user-rating-status");
  if (ur && ur.savedAt) {
    const d = new Date(ur.savedAt);
    el.textContent = `your rating saved · ${d.toLocaleString()}`;
    el.classList.add("saved");
  } else {
    el.textContent = "not yet rated";
    el.classList.remove("saved");
  }
}

$("ur-completeness").addEventListener("input", e => $("ur-completeness-val").textContent = e.target.value);
$("ur-precision").addEventListener("input", e => $("ur-precision-val").textContent = e.target.value);

$("ur-save").addEventListener("click", async () => {
  if (!state.modal) return;
  const k = state.modal.key;
  const rating = {
    completeness: parseInt($("ur-completeness").value),
    precision: parseInt($("ur-precision").value),
    notes: $("ur-notes").value.trim(),
    savedAt: Date.now(),
  };
  state.userRatings[k] = rating;
  await persistUserRatings();
  updateRatingStatus(rating);
  // re-render the affected row + summary
  const idx = state.results.findIndex(r => r && r.question === state.modal.question);
  if (idx >= 0) renderResultRow(idx, state.results[idx]);
});

$("ur-clear").addEventListener("click", async () => {
  if (!state.modal) return;
  const k = state.modal.key;
  if (!state.userRatings[k]) return;
  delete state.userRatings[k];
  await persistUserRatings();
  updateRatingStatus(null);
  const idx = state.results.findIndex(r => r && r.question === state.modal.question);
  if (idx >= 0) renderResultRow(idx, state.results[idx]);
});

$("modal-close").addEventListener("click", () => {
  $("modal-bg").classList.remove("open");
  state.modal = null;
});
$("modal-bg").addEventListener("click", e => {
  if (e.target === $("modal-bg")) {
    $("modal-bg").classList.remove("open");
    state.modal = null;
  }
});

// The judges of a setup (buildSetup) as one readable list.
function judgeNames(setup) {
  const ids = Object.keys(setup?.judges || {}).length ? M.judgeIds(setup.judges) : M.LEGACY_JUDGES;
  const names = ids.map(M.judgeLabel);
  return names.length > 1 ? names.slice(0, -1).join(", ") + " and " + names.at(-1) : names[0];
}
// Judge id → model as served, read from the verdicts of the current results.
function resultJudgeModels() {
  const out = {};
  for (const r of state.results) if (r) for (const a of r.answers) for (const j of M.judgeIds(a.scores)) {
    const m = a.scores[j]?._model;
    if (!out[j] || m) out[j] = m ? (m.served || m.requested) : (out[j] || { gemini: "gemini-4-neon", claude: "claude-opus-5-5" }[j] || j);
  }
  return Object.keys(out).length ? out : { gemini: "gemini-4-neon", claude: "claude-opus-5-5" };
}

// ===== CSV export =====
function toCsv() {
  // one block of columns per judge that has a verdict anywhere in the results (legacy first)
  const csvJudges = (ids => ids.length ? ids : M.LEGACY_JUDGES)(M.judgeIds(Object.fromEntries(
    state.results.filter(Boolean).flatMap(r => r.answers.flatMap(a => M.judgeIds(a.scores))).map(j => [j, {}]))));
  const jcol = j => j.replace(/[^A-Za-z0-9]+/g, "_");
  const head = ["#", "rep", "question", "url"];
  for (const cb of CHATBOTS) {
    head.push(
      ...csvJudges.flatMap(j => [`${cb}_${jcol(j)}_completeness`, `${cb}_${jcol(j)}_precision`]),
      `${cb}_user_completeness`, `${cb}_user_precision`, `${cb}_user_notes`,
      `${cb}_avg`, `${cb}_clean_avg`, `${cb}_avg_source`, `${cb}_excluded_judge`,
      `${cb}_status`, `${cb}_duration_ms`, `${cb}_chars`, `${cb}_error`,
      ...csvJudges.map(j => `${cb}_${jcol(j)}_slop`), `${cb}_slop_phrases_per1k`
    );
  }
  let maxReps = 1;
  for (const r of state.results) if (r) for (const a of r.answers) maxReps = Math.max(maxReps, (a.rep || 0) + 1);
  const rows = [head];
  state.results.forEach((r, i) => {
    if (!r) return;
    for (let rep = 0; rep < maxReps; rep++) {
    const row = [i + 1, rep, r.question, r.article?.url || ""];
    for (const cb of CHATBOTS) {
      const a = r.answers.find(x => x.chatbot === cb && (x.rep || 0) === rep);
      if (!a) { row.push(...Array(12 + 3 * csvJudges.length).fill("")); continue; }
      const eff = effectiveScores(r.question, cb, a);
      const ur = eff.userRating;
      row.push(
        ...csvJudges.flatMap(j => [a.scores?.[j]?.completeness ?? "", a.scores?.[j]?.precision ?? ""]),
        ur?.completeness ?? "", ur?.precision ?? "", ur?.notes ?? "",
        eff.display !== null ? eff.display.toFixed(2) : "",
        eff.clean !== null ? eff.clean.toFixed(2) : "",
        eff.overridden ? "user" : (eff.display !== null ? "judges" : ""),
        eff.conflictedJudges.join("|"),
        statusOf(a) || "",
        a.durationMs ?? "", a.answer?.length ?? 0, a.error || "",
        ...csvJudges.map(j => a.scores?.[j]?.slop ?? ""), a.answer ? (M.slopPhrases(a.answer).per1k ?? "") : ""
      );
    }
    rows.push(row);
    }
  });
  const man = buildRunManifest();
  const meta = [
    `# chatbot-rating · run ${man.runId || ""} · methods ${man.methodsVersion || ""} · ext ${man.extVersion} · ${man.runDate}`,
    `# source ${man.source || ""} · reps ${man.reps} · msgs/hour ${man.msgsPerHour} · judge_conflict ${man.judgeConflictPolicy}`,
    `# question_set_sha256 ${man.questionSetSha256 || ""} · judges ${Object.values(man.judgeModels).join(" + ")}`,
    ...CHATBOTS.map(cb => `# product_config ${cb}: ${JSON.stringify(man.productConfig?.[cb] || {})}`),
  ];
  return meta.join("\n") + "\n" + rows.map(r => r.map(csvCell).join(",")).join("\n");
}
function csvCell(v) {
  if (v == null) return "";
  const s = String(v);
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}
$("btn-export").addEventListener("click", async () => {
  dlFile(await exportName("results", "csv", buildRunManifest().productConfig), "\uFEFF" + toCsv(), "text/csv;charset=utf-8");
});

// ===== infographic export =====

const CHATBOT_LABELS = {
  claude: "Claude",
  chatgpt: "ChatGPT",
  gemini: "Gemini",
  grok: "Grok",
};

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

// Median of an array (returns null for empty).
function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length / 2;
  return s.length % 2 ? s[Math.floor(m)] : (s[m - 1] + s[m]) / 2;
}

// What a chatbot reported about itself on one answer, as one short label.
function modelLabelOf(m) {
  if (!m || typeof m !== "object" || m.error) return null;
  const parts = [m.model || m.mode || null];
  if (m.selected && m.selected !== m.model) parts.push(`gewählt ${m.selected}`);
  if (m.thinkingMode) parts.push(`thinking ${m.thinkingMode}`);
  if (m.effort) parts.push(`effort ${m.effort}`);
  if (m.thinkingMs != null) parts.push("thinking");
  const label = parts.filter(Boolean).join(", ");
  return label || null;
}
const countLabels = xs => {
  const c = {};
  for (const x of xs) if (x) c[x] = (c[x] || 0) + 1;
  return Object.entries(c).sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ label: k, n }));
};
// Test setup of the current results: pre-flight per bot, what each bot reported per answer,
// judge models as served, period of the answers.
function buildSetup(valid, manifest) {
  const mpc = manifest?.productConfig;
  const pc = mpc && Object.keys(mpc).length ? mpc : state.productConfig || {};
  const asked = [], judges = {};
  const perBot = {};
  for (const cb of activeBots()) {
    const answers = valid.flatMap(r => answersFor(r, cb));
    for (const a of answers) {
      if (a.askedAt) asked.push(a.askedAt);
      for (const j of M.judgeIds(a.scores)) {
        if (a.scores[j]?.error) continue;
        const m = a.scores[j]?._model;
        (judges[j] ||= []).push([m ? (m.served || m.requested) : j, m?.thinkingLevel ? `thinking ${m.thinkingLevel}` : (m?.effort ? `effort ${m.effort}` : ""), m?.via === "openrouter" ? "über OpenRouter" : ""].filter(Boolean).join(", "));
      }
    }
    const pfs = answers.map(a => a.preflight).filter(Boolean);
    const pf = pfs[pfs.length - 1] || pc[cb] || {};
    perBot[cb] = {
      label: CHATBOT_LABELS[cb], preflight: pf,
      reported: countLabels(answers.map(a => modelLabelOf(a.model))),
      answers: answers.length,
    };
  }
  asked.sort();
  const any = pc.claude || Object.values(pc)[0] || {};
  return {
    run: any.run || "", runLabel: RUN_VARIANTS[any.run] || "Lauf nicht angegeben",
    customInstructions: any.customInstructions || "",
    questionSet: manifest?.questionSetName || state.questionSetName || null,
    from: asked[0] || null, to: asked[asked.length - 1] || null,
    perBot,
    judges: Object.fromEntries(Object.entries(judges).map(([j, xs]) => [j, countLabels(xs)])),
    // judges in the score panel of at least one answer, and whether that panel is neutral
    panel: unionOf(activeBots().flatMap(cb => valid.flatMap(r => answersFor(r, cb).filter(a => statusOf(a) === "answered").map(a => panelOf(cb, a))))),
  };
}
const fmtDay = iso => iso ? new Date(iso).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric" }) : "?";
const pfSearch = v => v === "on" ? "an" : v === "off" ? "aus" : "unbekannt";

// The setup section of the infographic. Built from the data only, no model call.
function buildSetupHtml(setup, questionCount) {
  const e = escapeHtml;
  const period = setup.from ? (fmtDay(setup.from) === fmtDay(setup.to) ? `am ${fmtDay(setup.from)}` : `vom ${fmtDay(setup.from)} bis ${fmtDay(setup.to)}`) : "";
  const intro = `<p>${e(setup.runLabel)}. ${questionCount} Fragen${setup.questionSet ? ` aus dem Fragenkatalog <em>${e(setup.questionSet)}</em>` : ""}, gestellt ${period} über die Weboberfläche${activeBots().length === 1 ? "" : "n"} von ${(b => b.length > 1 ? b.slice(0, -1).join(", ") + " und " + b.at(-1) : b[0])(activeBots().map(cb => CHATBOT_LABELS[cb]))}, jeweils in einem neuen Chat.</p>`;
  const ci = setup.customInstructions
    ? `<p>In den Custom Instructions aller vier Chatbots stand: <em>„${e(setup.customInstructions)}“</em></p>`
    : (setup.run === "sysprompt" ? `<p>Lauf 3 ist angegeben, aber im Pre-flight fehlt der Text der Custom Instructions.</p>` : "");
  const rows = activeBots().map(cb => {
    const b = setup.perBot[cb], pf = b.preflight || {};
    const rep = b.reported.length ? b.reported.map(r => `${e(r.label)}${b.reported.length > 1 ? ` <span class="setup-n">${r.n}×</span>` : ""}`).join("<br>") : "keine Angabe";
    return `<tr><td>${e(b.label)}</td><td>${e(pf.plan || "?")}</td><td>${e(pf.modelLabel || "?")}</td><td>${e(pf.level || "?")}</td><td>${rep}</td><td>${pfSearch(pf.search)}</td><td>${pf.memoryOff ? "aus" : "nicht bestätigt"}</td></tr>`;
  }).join("");
  const mixed = activeBots().filter(cb => setup.perBot[cb].reported.length > 1).map(cb => setup.perBot[cb].label);
  const mixedNote = mixed.length ? `<p>${mixed.join(" und ")} ${mixed.length > 1 ? "haben" : "hat"} innerhalb des Laufs mit verschiedenen Modellen oder Modi geantwortet. Die Spalte „gemeldet“ zeigt, wie oft welches.</p>` : "";
  const missing = activeBots().filter(cb => !setup.perBot[cb].reported.length && setup.perBot[cb].answers).map(cb => setup.perBot[cb].label);
  const missingNote = missing.length ? `<p>Für ${missing.join(", ")} liegt keine Modellmeldung pro Antwort vor. Dort gilt nur der Pre-flight.</p>` : "";
  const und = xs => xs.length > 1 ? xs.slice(0, -1).join(", ") + " und " + xs.at(-1) : (xs[0] || "");
  const jl = id => (setup.judges[id] || []).length ? setup.judges[id].map(x => e(x.label)).join(" / ") : e(id);
  const ids = Object.keys(setup.judges).length ? M.judgeIds(setup.judges) : M.LEGACY_JUDGES;
  const neutral = M.neutralJudges(setup.panel || []);
  const rest = ids.filter(id => !neutral.includes(id));
  const judges = neutral.length
    ? `<p>Bewertet haben ${und(neutral.map(jl))}. Diese Judges gehören zu keiner Modellfamilie der getesteten Chatbots und bewerten alle Chatbots gleich. Der Score ist der Mittelwert aus Vollständigkeit und Präzision auf einer Skala von 0 bis 10.${rest.length ? ` Zur Gegenprobe liegen Urteile von ${und(rest.map(jl))} vor, sie gehen nicht in den Score ein.` : ""}</p>`
    : `<p>Bewertet haben ${und(ids.map(jl))}. Ein Judge bewertet nie ein Produkt aus seiner eigenen Modellfamilie. Die Chatbots haben dadurch unterschiedliche Judges, Abstände unter einem halben Punkt können daher rühren. Der Score ist der Mittelwert aus Vollständigkeit und Präzision auf einer Skala von 0 bis 10.</p>`;
  const prose = `${intro}${ci}${mixedNote}${missingNote}${judges}`;
  return { prose, table: `
  <table class="setup-table">
    <thead><tr><th>Chatbot</th><th>Tarif</th><th>Modell laut Pre-flight</th><th>Thinking</th><th>gemeldet pro Antwort</th><th>Websuche</th><th>Memory</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>` };
}

// Statistics for the written texts, computed here so the model only words them.
function buildFacts(data) {
  const valid = state.results.filter(Boolean);
  const r2 = v => v == null ? null : +v.toFixed(2);
  const mean = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  const share = (xs, f) => xs.length ? +(100 * xs.filter(f).length / xs.length).toFixed(0) : null;
  const m = data.manifest || {};
  const perBot = {};
  const stats = botStats();
  for (const cb of activeBots()) {
    const comp = [], prec = [], cells = [], gap = [];
    for (const r of valid) {
      const entries = answersFor(r, cb);
      if (!entries.length) continue;
      const c = cellAggregate(r.question, cb, entries);
      if (c.clean != null) cells.push(c.clean);
      for (const a of entries) {
        if (statusOf(a) !== "answered") continue;
        for (const j of panelOf(cb, a)) { const v = a.scores?.[j]; if (v && !v.error && typeof v.completeness === "number") { comp.push(v.completeness); prec.push(v.precision); } }
        // spread of the judges on this answer: highest minus lowest judge mean
        const js = M.judgeIds(a.scores).map(j => avgScore(a.scores[j])).filter(x => x != null);
        if (js.length > 1) gap.push(Math.max(...js) - Math.min(...js));
      }
    }
    const rk = data.ranking.find(x => x.id === cb) || {};
    perBot[CHATBOT_LABELS[cb]] = {
      platz: data.ranking.findIndex(x => x.id === cb) + 1,
      score: r2(rk.avg), ci95: rk.ci95 ? rk.ci95.map(r2) : null, scoreBeideJudges: r2(rk.rawAvg),
      vollstaendigkeit: r2(mean(comp)), praezision: r2(mean(prec)),
      anteilAb8Prozent: share(cells, v => v >= 8), anteilUnter5Prozent: share(cells, v => v < 5),
      bewertet: rk.n, verweigert: rk.refused, fehler: rk.errors, manuellBewertet: rk.userN,
      medianSekunden: rk.medTimeMs != null ? +(rk.medTimeMs / 1000).toFixed(1) : null, medianZeichen: rk.medLength,
      mittlereAbweichungDerJudges: r2(mean(gap)),
      slopJudges: r2(stats[cb].slopMean), slopPhrasenPro1000Zeichen: r2(stats[cb].slopPhrasesMean),
      ausgeschlosseneJudges: rk.conflicted,
    };
  }
  const ci = data.ranking.filter(x => x.ci95);
  const overlaps = [];
  for (let i = 0; i + 1 < ci.length; i++)
    if (ci[i].ci95[0] <= ci[i + 1].ci95[1]) overlaps.push(`${ci[i].label} und ${ci[i + 1].label}`);
  return {
    lauf: { name: data.setup.runLabel, kennung: data.setup.run || null,
      bedeutung: { default: "Werkseinstellungen der Weboberfläche, wie ein normaler Nutzer sie bekommt", max: "stärkstes Modell und höchste Thinking-Stufe, die der jeweilige Tarif erlaubt", sysprompt: "Werkseinstellungen plus ein Satz in den Custom Instructions" }[data.setup.run] || null,
      customInstructions: data.setup.customInstructions || null },
    fragen: { quelle: data.source, fragenkatalog: data.setup.questionSet, anzahl: data.questionCount,
      mitReferenzantwort: valid.filter(r => r.reference).length, wiederholungenProFrage: m.reps || 1,
      zeitraum: { von: data.setup.from, bis: data.setup.to } },
    durchfuehrung: "Jede Frage wurde über die Weboberfläche jedes Chatbots in einem neuen Chat gestellt, mit dem Konto und Tarif aus dem Testaufbau.",
    testaufbau: Object.fromEntries(activeBots().map(cb => {
      const b = data.setup.perBot[cb], pf = b.preflight || {};
      return [b.label, { tarif: pf.plan || null, modellLautPreflight: pf.modelLabel || null, thinking: pf.level || null,
        websuche: pfSearch(pf.search), memoryAus: !!pf.memoryOff, gemeldetProAntwort: b.reported }];
    })),
    bewertung: { judges: data.setup.judges, skala: "0 bis 10, Mittelwert aus Vollständigkeit und Präzision",
      score: M.neutralJudges(data.setup.panel || []).length
        ? "Score der neutralen Judges (keine Modellfamilie eines getesteten Chatbots), für alle Chatbots dieselben Judges"
        : "sauberer Score: ohne Judge aus derselben Modellfamilie wie das bewertete Produkt; die Chatbots haben dadurch unterschiedliche Judges", konfidenzintervall: "95 %, Bootstrap über die Fragen",
      slop: "getrennt vom Score: slopJudges = Füllanteil 0 bis 10 laut den Judges, die auch den Score bilden (0 = jeder Satz trägt Information, 10 = überwiegend Füllstoff: Floskeln, Absicherungen, Wiederholung, Allgemeinplätze, ungefragte Listen); slopPhrasenPro1000Zeichen = Treffer einer festen Liste typischer KI-Floskeln pro 1000 Zeichen. Niedriger ist besser. null = in diesem Lauf nicht erhoben." },
    ergebnisProChatbot: perBot,
    ueberlappendeIntervalleBenachbarterPlaetze: overlaps,
  };
}

// Introduction and summary in one call: the model words the facts above, it computes nothing.
async function generateTexts(data) {
  const key = $("claude-key")?.value?.trim();
  if (!key) throw new Error("Anthropic API key missing");
  const facts = buildFacts(data);
  const body = {
    model: SUMMARY_MODEL, max_tokens: 16000,
    output_config: {
      effort: "medium",
      format: { type: "json_schema", schema: { type: "object", additionalProperties: false, required: ["einleitung", "zusammenfassung"],
        properties: { einleitung: { type: "string" }, zusammenfassung: { type: "string" } } } },
    },
    fallbacks: "default",
    system: $("summary-prompt")?.value?.trim() || DEFAULT_SUMMARY_PROMPT,
    messages: [{ role: "user", content: `Schreibe zwei Texte für die Infografik dieses Benchmark-Laufs. Alle Zahlen sind fertig berechnet; übernimm sie, rechne nichts neu und ergänze nichts, was nicht in den Daten steht.

einleitung: Was für ein Lauf das war und was er misst, woher die Fragen kamen, wie sie gestellt wurden, mit welchen Einstellungen die vier Chatbots liefen (auch wo das gemeldete Modell vom Pre-flight abweicht oder wechselt) und wer wie bewertet hat. Keine Ergebnisse. Zwei bis drei Absätze, höchstens 150 Wörter.

zusammenfassung: Das Ergebnis mit Rangfolge, Abständen und ihrer Belastbarkeit (Konfidenzintervalle, überlappende Plätze), Auffälligkeiten bei Vollständigkeit, Präzision, Slop (falls erhoben), Verweigerungen, Fehlern, Antwortzeit und Antwortlänge, am Ende ein Urteil. Drei bis fünf Absätze, höchstens 250 Wörter.

Absätze trennst du mit einer Leerzeile.

${JSON.stringify(facts, null, 2)}` }],
  };
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01",
      "anthropic-beta": "server-side-fallback-2026-07-01", "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify(body), signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) throw new Error(`claude ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  const d = await res.json();
  if (d.stop_reason === "refusal") throw new Error(`claude refused (${d.stop_details?.category || "no category"})`);
  if (d.stop_reason === "max_tokens") throw new Error("claude hit max_tokens");
  const out = extractJsonLoose((d.content || []).filter(b => b.type === "text").map(b => b.text).join(""));
  if (!out?.einleitung || !out?.zusammenfassung) throw new Error(`claude returned no usable texts (stop_reason ${d.stop_reason})`);
  return { intro: out.einleitung.trim(), summary: out.zusammenfassung.trim(), model: d.model || SUMMARY_MODEL, at: new Date().toISOString(), facts };
}
function extractJsonLoose(t) {
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) try { return JSON.parse(t.slice(a, b + 1)); } catch {}
  return null;
}
const SUMMARY_MODEL = "claude-opus-5-5";

function buildInfographicData() {
  const valid = state.results.filter(Boolean);
  if (valid.length === 0) return null;

  const stats = botStats();

  // per-question heatmap cells (clean score per (question, chatbot))
  const cellsByBot = {};
  for (const cb of activeBots()) cellsByBot[cb] = [];
  for (const r of valid) {
    for (const cb of activeBots()) {
      const entries = answersFor(r, cb);
      if (!entries.length) { cellsByBot[cb].push({ score: null, status: "empty", error: "no answer" }); continue; }
      const c = cellAggregate(r.question, cb, entries);
      if (c.answeredReps === 0) {
        const st = c.refused ? "refused" : (c.errors ? "error" : "empty");
        cellsByBot[cb].push({ score: null, status: st, error: st });
        continue;
      }
      cellsByBot[cb].push({ score: c.clean != null ? c.clean : c.display, overridden: c.overridden, status: "answered" });
    }
  }

  // ranking by CLEAN cross-family score
  const ranking = activeBots().map(cb => {
    const s = stats[cb];
    return {
      id: cb, label: CHATBOT_LABELS[cb],
      avg: s.cleanMean, rawAvg: s.rawMean, ci95: s.ci95,
      slop: s.slopMean, slopPhrases: s.slopPhrasesMean,
      medTimeMs: median(s.times), medLength: median(s.lengths),
      errors: s.errors, refused: s.refused, userN: s.userN, n: s.n,
      conflicted: s.conflictedJudges,
    };
  }).sort((a, b) => (b.avg ?? -1) - (a.avg ?? -1));

  const manifest = buildRunManifest();
  return {
    setup: buildSetup(valid, manifest),
    runDate: new Date().toISOString().slice(0, 10),
    questionCount: valid.length,
    // A question file leaves no article on the questions; only then is the news feed the source.
    source: (() => { const m = buildRunManifest(); return m.questionSetName || (valid.some(r => r.article?.url)
      ? [...($("source")?.options || [])].find(o => o.value === m.source)?.textContent || m.source || "news feed"
      : "question file (name not recorded)"); })(),
    manifest: buildRunManifest(),
    ranking,
    perBot: cellsByBot,
    questions: valid.map((r, idx) => ({
      question: r.question,
      url: r.article?.url || "",
      cells: activeBots().map(cb => cellsByBot[cb][idx]),
    })),
  };
}

// Usage-limit quota per product (v1.4.9): how many answers an account gave before its limit,
// from the limit log of the service worker (all runs) and of a loaded status file, merged.
async function collectLimits() {
  let live = null;
  try { live = await chrome.runtime.sendMessage({ type: "GET_LIMITS" }); } catch {}
  const seen = new Set(), log = [];
  for (const e of [...(state.limitLog || []), ...(live?.limitLog || [])]) {
    const k = e.bot + "|" + e.hitAt; if (seen.has(k)) continue; seen.add(k);
    // the notice names the tier better than a stale pre-flight (status files before v1.4.20)
    log.push(/free tier|free messages|free plan|free limit/i.test(e.notice || "") ? { ...e, tier: "free" } : e);
  }
  return { log, usage: live?.usage || state.usage || {} };
}
function buildLimitsHtml(limits) {
  if (!limits) return "";
  const e = escapeHtml, pf = buildRunManifest().productConfig || {};
  const t = iso => iso ? new Date(iso).toLocaleString("de-DE", { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "?";
  const rows = activeBots().map(cb => {
    const hits = limits.log.filter(x => x.bot === cb).sort((a, b) => a.hitAt.localeCompare(b.hitAt));
    const u = limits.usage?.[cb];
    const tier = hits.at(-1)?.tier || pf[cb]?.plan || "?";
    if (!hits.length) {
      const n = u?.count || 0;
      return `<tr><td>${e(CHATBOT_LABELS[cb])}</td><td>${e(tier)}</td><td>kein Limit erreicht</td><td>${n ? `${u.partial ? "mind. " : ""}${n} Antworten seit ${t(u.since)} ohne Limit` : "—"}</td><td>—</td></tr>`;
    }
    const last = hits.at(-1);
    const nums = hits.map(h => `${h.partial ? "≥ " : ""}${h.answers}`).join(" · ");
    const win = last.since && last.resetsAt ? `${((Date.parse(last.resetsAt) - Date.parse(last.since)) / 3600000).toFixed(1).replace(".", ",")} h` : "?";
    return `<tr><td>${e(CHATBOT_LABELS[cb])}</td><td>${e(tier)}</td><td><strong>${nums}</strong> Antworten</td><td>Fenster ≈ ${win}, zuletzt gesperrt ${t(last.hitAt)} bis ${t(last.resetsAt)}</td><td>${e(String(last.notice || "").slice(0, 90))}</td></tr>`;
  }).join("");
  return `
<section class="section">
  <div class="section-head">
    <span class="section-icon">◔</span>
    <span class="section-num">04 — KONTINGENT</span>
    <span class="section-title">Fragen bis zum Nutzungslimit</span>
    <span class="section-aside">gezählt von der Extension über alle Läufe</span>
  </div>
  <p>Wie viele Antworten ein Account bekommt, bevor der Anbieter sperrt. „≥“ heißt: Die Zählung begann mitten im Fenster, die echte Zahl ist höher. Die Limits richten sich bei mehreren Anbietern nach Verbrauch, nicht nach der Zahl der Fragen; die Werte gelten für die langen Fragen dieses Benchmarks.</p>
  <table class="setup-table">
    <thead><tr><th>Chatbot</th><th>Tarif</th><th>bis zum Limit</th><th>Fenster</th><th>Hinweis des Anbieters</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</section>`;
}

// Render the infographic as a standalone HTML document.
function buildInfographicHtml(data) {
  // Per-chatbot accent shades — all violet-spectrum, distinguishable, harmonious
  // with the system accent. Built in oklch so they share lightness/chroma.
  const cbColors = {
    claude: "oklch(0.72 0.16 305)",   // violet — system accent
    chatgpt: "oklch(0.70 0.16 240)",   // complementary blue (allowed by skill)
    gemini: "oklch(0.74 0.14 280)",   // violet-blue midpoint
    grok: "oklch(0.76 0.14 330)",   // violet-pink lean
  };

  // Heatmap cell colors — single-hue violet ramp by score, no rainbow.
  const scoreColor = (s) => {
    if (s === null || s === undefined) return "oklch(0.95 0.005 280 / 0.04)";
    if (s >= 8.5) return "oklch(0.72 0.18 300 / 0.85)";
    if (s >= 7) return "oklch(0.68 0.16 300 / 0.65)";
    if (s >= 5.5) return "oklch(0.60 0.13 300 / 0.45)";
    if (s >= 4) return "oklch(0.50 0.10 300 / 0.30)";
    return "oklch(0.40 0.08 300 / 0.20)";
  };
  const scoreTextColor = (s) => {
    if (s === null || s === undefined) return "oklch(0.55 0.02 280)";
    return s >= 7 ? "oklch(0.13 0.02 280)" : "oklch(0.95 0.005 280)";
  };

  // Section icons — geometric Unicode glyphs from the skill, no emoji
  const ICONS = { rank: "◬", speed: "⌕", heat: "▣" };

  const podium = data.ranking.map((r, i) => {
    const w = r.avg !== null ? Math.max(8, (r.avg / 10) * 100) : 0;
    const pos = String(i + 1).padStart(2, "0");
    return `
      <div class="rank-row">
        <div class="rank-pos">${pos}</div>
        <div class="rank-bar-wrap">
          <div class="rank-name" style="color:${cbColors[r.id]}">${r.label}</div>
          <div class="rank-track">
            <div class="rank-fill" style="width:${w}%; background:${cbColors[r.id]}">
              ${r.avg !== null ? `<span class="rank-val">${r.avg.toFixed(2)}</span>` : ""}
            </div>
          </div>
          <div class="rank-meta">
            <span>${r.n} answered</span>
            ${r.errors > 0 ? `<span class="rank-meta-err">${r.errors} failed</span>` : ""}
            ${r.refused > 0 ? `<span class="rank-meta-err">${r.refused} refused</span>` : ""}
            ${r.userN > 0 ? `<span class="rank-meta-you">${r.userN}× you</span>` : ""}
            <span>${r.medTimeMs !== null ? (r.medTimeMs / 1000).toFixed(1) + "s median" : "—"}</span>
            <span>${r.medLength !== null ? Math.round(r.medLength) + " chars median" : "—"}</span>
            ${r.slop != null ? `<span>slop ${r.slop.toFixed(1)}</span>` : ""}
          </div>
        </div>
      </div>`;
  }).join("");

  const validTimes = data.ranking.filter(r => r.medTimeMs !== null);
  const slowest = validTimes.reduce((m, x) => x.medTimeMs > m ? x.medTimeMs : m, 0);
  const speedRows = validTimes
    .sort((a, b) => a.medTimeMs - b.medTimeMs)
    .map(r => {
      const w = slowest > 0 ? (r.medTimeMs / slowest) * 100 : 0;
      return `
        <div class="speed-row">
          <span class="speed-name" style="color:${cbColors[r.id]}">${r.label}</span>
          <div class="speed-track"><div class="speed-fill" style="width:${w}%; background:${cbColors[r.id]}"></div></div>
          <span class="speed-val">${(r.medTimeMs / 1000).toFixed(1)}s</span>
        </div>`;
    }).join("");

  // Slop: separate from quality; lower is better. Judges 0-10 bar + phrase density.
  const slopRanked = data.ranking.filter(r => r.slop != null || r.slopPhrases != null)
    .sort((a, b) => (a.slop ?? 99) - (b.slop ?? 99));
  const slopRows = slopRanked.map(r => `
        <div class="speed-row" style="grid-template-columns:100px 1fr 130px">
          <span class="speed-name" style="color:${cbColors[r.id]}">${r.label}</span>
          <div class="speed-track"><div class="speed-fill" style="width:${r.slop != null ? Math.max(2, r.slop * 10) : 0}%; background:${cbColors[r.id]}"></div></div>
          <span class="speed-val">${r.slop != null ? r.slop.toFixed(1) : "–"} · ${r.slopPhrases != null ? r.slopPhrases.toFixed(2) : "–"}/1k</span>
        </div>`).join("");
  const slopSection = slopRows ? `
<section class="section">
  <div class="section-head">
    <span class="section-icon">≈</span>
    <span class="section-num">02b — SLOP</span>
    <span class="section-title">Filler and boilerplate</span>
    <span class="section-aside">judges 0–10 · phrases per 1000 chars · lower is better · not in the score</span>
  </div>
  ${slopRows}
</section>
` : "";

  const heatRows = data.questions.map((q, i) => {
    const cells = q.cells.map((c, ci) => {
      const cb = activeBots()[ci];
      if (c.score === null) {
        return `<td class="heat-cell empty" title="${escapeHtml(c.error)}">—</td>`;
      }
      const badge = c.overridden ? `<span class="heat-badge">YOU</span>` : "";
      return `<td class="heat-cell" style="background:${scoreColor(c.score)}; color:${scoreTextColor(c.score)}" title="${cb}: ${c.score.toFixed(1)}">${c.score.toFixed(1)}${badge}</td>`;
    }).join("");
    const qShort = q.question.length > 110 ? q.question.slice(0, 110) + "…" : q.question;
    const num = String(i + 1).padStart(2, "0");
    return `<tr><td class="heat-q"><span class="heat-q-num">${num}</span> ${escapeHtml(qShort)}</td>${cells}</tr>`;
  }).join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Chatbot Benchmark — ${data.runDate}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap">
<style>
:root {
  --bg-deep:        oklch(0.13 0.02 280);
  --bg-elev-1:      oklch(0.95 0.005 280 / 0.04);
  --bg-elev-2:      oklch(0.95 0.005 280 / 0.06);
  --bg-elev-3:      oklch(0.95 0.005 280 / 0.08);
  --border-1:       oklch(0.95 0.005 280 / 0.06);
  --border-2:       oklch(0.95 0.005 280 / 0.10);
  --text-primary:   oklch(0.95 0.005 280);
  --text-secondary: oklch(0.75 0.02 280);
  --text-tertiary:  oklch(0.65 0.02 280);
  --text-quiet:     oklch(0.55 0.02 280);
  --accent:         oklch(0.7  0.18 300);
  --accent-soft:    oklch(0.7  0.18 300 / 0.15);
  --accent-glow:    oklch(0.7  0.18 300 / 0.4);
  --sans:           'Inter', system-ui, sans-serif;
  --mono:           'JetBrains Mono', ui-monospace, monospace;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body {
  background: var(--bg-deep);
  color: var(--text-primary);
  font-family: var(--sans);
  font-size: 14px;
  line-height: 1.55;
  min-height: 100vh;
}
body { position: relative; overflow-x: hidden; padding: 56px 32px 80px; }

/* Aurora atmosphere — required by the skill, no exceptions */
.aurora-1, .aurora-2, .noise {
  position: fixed; pointer-events: none; z-index: 0;
}
.aurora-1 {
  width: 600px; height: 600px; top: -200px; left: -100px;
  border-radius: 50%;
  background: radial-gradient(circle, oklch(0.4 0.18 300 / 0.5), transparent 70%);
  filter: blur(60px);
}
.aurora-2 {
  width: 700px; height: 700px; bottom: -300px; right: -200px;
  border-radius: 50%;
  background: radial-gradient(circle, oklch(0.4 0.16 240 / 0.4), transparent 70%);
  filter: blur(80px);
}
.noise {
  inset: 0; opacity: 0.03;
  background-image: url("data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%22100%22 height=%22100%22><filter id=%22n%22><feTurbulence baseFrequency=%220.9%22/></filter><rect width=%22100%22 height=%22100%22 filter=%22url(%23n)%22/></svg>");
}

.wrap { position: relative; z-index: 1; max-width: 1100px; margin: 0 auto; }

::selection { background: oklch(0.7 0.18 300 / 0.35); color: var(--text-primary); }

/* mono nano labels */
.kicker {
  font-family: var(--mono);
  font-size: 10px;
  letter-spacing: 1.5px;
  text-transform: uppercase;
  color: var(--text-quiet);
}
.kicker-accent { color: var(--accent); }

/* Hero */
.hero {
  background: var(--bg-elev-1);
  border: 1px solid var(--border-1);
  backdrop-filter: blur(20px);
  border-radius: 16px;
  padding: 40px 44px;
  margin-bottom: 24px;
}
.hero-kicker { margin-bottom: 28px; }
.hero h1 {
  font-size: 48px;
  font-weight: 700;
  letter-spacing: -1px;
  line-height: 1.05;
  margin-bottom: 20px;
}
.hero h1 .accent { color: var(--accent); }
.lede {
  font-size: 15px;
  line-height: 1.65;
  color: var(--text-secondary);
  max-width: 680px;
}
.lede em { color: var(--text-primary); font-style: normal; font-weight: 500; }
.meta-row {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 24px;
  margin-top: 36px;
  padding-top: 28px;
  border-top: 1px solid var(--border-1);
}
.meta-item .meta-label {
  font-family: var(--mono);
  font-size: 10px;
  letter-spacing: 1.5px;
  text-transform: uppercase;
  color: var(--text-quiet);
  margin-bottom: 8px;
}
.meta-item .meta-val {
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.3px;
}
.meta-item.winner .meta-val { color: var(--accent); }

/* Sections */
.section {
  background: var(--bg-elev-1);
  border: 1px solid var(--border-1);
  backdrop-filter: blur(20px);
  border-radius: 12px;
  padding: 32px 36px;
  margin-bottom: 24px;
}
.section-head {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 28px;
  padding-bottom: 20px;
  border-bottom: 1px solid var(--border-1);
}
.section-icon {
  color: var(--accent);
  font-size: 16px;
}
.section-num {
  font-family: var(--mono);
  font-size: 10px;
  letter-spacing: 1.5px;
  color: var(--text-quiet);
}
.section-title {
  font-size: 18px;
  font-weight: 600;
  letter-spacing: -0.2px;
}
.section-aside {
  margin-left: auto;
  font-family: var(--mono);
  font-size: 10px;
  letter-spacing: 1.5px;
  text-transform: uppercase;
  color: var(--text-quiet);
}

/* Ranking */
.rank-row {
  display: grid;
  grid-template-columns: 56px 1fr;
  gap: 18px;
  align-items: center;
  margin-bottom: 22px;
}
.rank-row:last-child { margin-bottom: 0; }
.rank-pos {
  font-family: var(--mono);
  font-size: 28px;
  font-weight: 500;
  color: var(--text-quiet);
  letter-spacing: -1px;
}
.rank-bar-wrap { display: flex; flex-direction: column; gap: 8px; }
.rank-name {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.2px;
}
.rank-track {
  height: 28px;
  background: var(--bg-elev-1);
  border: 1px solid var(--border-2);
  border-radius: 8px;
  overflow: hidden;
  backdrop-filter: blur(10px);
}
.rank-fill {
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding-right: 14px;
  border-radius: 7px;
  transition: width .6s ease;
}
.rank-val {
  font-family: var(--mono);
  font-size: 14px;
  font-weight: 600;
  color: var(--bg-deep);
}
.rank-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-family: var(--mono);
  font-size: 11px;
  letter-spacing: 0.5px;
  color: var(--text-tertiary);
}
.rank-meta-err { color: oklch(0.7 0.16 30); }
.rank-meta-you { color: var(--accent); }

/* Speed */
.speed-row {
  display: grid;
  grid-template-columns: 100px 1fr 70px;
  gap: 16px;
  align-items: center;
  margin-bottom: 16px;
  font-size: 13px;
}
.speed-row:last-child { margin-bottom: 0; }
.speed-name {
  font-weight: 600;
  letter-spacing: 0.2px;
}
.speed-track {
  height: 8px;
  background: var(--bg-elev-1);
  border: 1px solid var(--border-2);
  border-radius: 4px;
  overflow: hidden;
}
.speed-fill {
  height: 100%;
  border-radius: 3px;
  opacity: 0.85;
  transition: width .6s ease;
}
.speed-val {
  font-family: var(--mono);
  font-size: 12px;
  text-align: right;
  color: var(--text-secondary);
  font-weight: 500;
}

/* Heatmap */
.heat-table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 4px 4px;
}
.heat-table th {
  font-family: var(--mono);
  font-size: 10px;
  letter-spacing: 1.5px;
  text-transform: uppercase;
  text-align: center;
  padding: 8px 4px 14px;
  color: var(--text-quiet);
  font-weight: 500;
}
.heat-table th:first-child { text-align: left; }
.heat-q {
  font-size: 13px;
  line-height: 1.45;
  color: var(--text-primary);
  padding: 10px 14px 10px 0 !important;
  max-width: 480px;
  border-bottom: 1px solid var(--border-1);
}
.heat-q-num {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--text-quiet);
  margin-right: 8px;
  letter-spacing: 1px;
}
.heat-cell {
  text-align: center;
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  font-size: 13px;
  font-weight: 600;
  border-radius: 8px;
  padding: 10px 4px;
  min-width: 70px;
  position: relative;
}
.heat-cell.empty {
  border: 1px dashed var(--border-2);
  background: transparent !important;
}
.heat-badge {
  display: inline-block;
  font-family: var(--mono);
  font-size: 8px;
  letter-spacing: 0.5px;
  padding: 1px 5px;
  margin-left: 5px;
  background: var(--bg-deep);
  color: var(--text-primary);
  border-radius: 3px;
  vertical-align: 1px;
  font-weight: 500;
}
.legend {
  display: flex;
  gap: 18px;
  margin-top: 22px;
  padding-top: 20px;
  border-top: 1px solid var(--border-1);
  font-family: var(--mono);
  font-size: 10px;
  letter-spacing: 1px;
  color: var(--text-tertiary);
  align-items: center;
  flex-wrap: wrap;
}
.legend-swatch {
  display: inline-block;
  width: 14px; height: 14px;
  border-radius: 3px;
  vertical-align: middle;
  margin-right: 7px;
}

/* Setup + summary */
.section.setup p, .section.prose p { font-size: 14px; line-height: 1.7; color: var(--text-secondary); max-width: 760px; margin-bottom: 12px; }
.section.setup em, .section.prose em { color: var(--text-primary); font-style: normal; font-weight: 500; }
.setup-table { width: 100%; border-collapse: collapse; margin: 8px 0 16px; font-size: 12px; }
.setup-table th { text-align: left; font-family: var(--mono); font-size: 10px; letter-spacing: 1px; text-transform: uppercase; color: var(--text-quiet); font-weight: 500; padding: 6px 8px; border-bottom: 1px solid var(--border-2); }
.setup-table td { padding: 8px; border-bottom: 1px solid var(--border-1); color: var(--text-secondary); vertical-align: top; }
.setup-table td:first-child { color: var(--text-primary); font-weight: 600; }
.setup-n { font-family: var(--mono); font-size: 10px; color: var(--text-quiet); }
.prose-stamp, .prose-missing { font-family: var(--mono); font-size: 10px; letter-spacing: .5px; color: var(--text-quiet); margin-top: 8px; }

/* Footer */
footer {
  margin-top: 48px;
  padding: 32px 36px;
  background: var(--bg-elev-1);
  border: 1px solid var(--border-1);
  backdrop-filter: blur(20px);
  border-radius: 12px;
  font-size: 12px;
  color: var(--text-tertiary);
  line-height: 1.7;
}
footer p { margin-bottom: 12px; max-width: 720px; }
footer p:last-child { margin-bottom: 0; }
footer strong {
  color: var(--text-secondary);
  font-weight: 600;
}
footer .footer-stamp {
  font-family: var(--mono);
  font-size: 10px;
  letter-spacing: 1px;
  color: var(--text-quiet);
  text-transform: uppercase;
  margin-top: 16px;
  padding-top: 16px;
  border-top: 1px solid var(--border-1);
}
footer a { color: var(--accent); text-decoration: none; }

@media print {
  body { padding: 20px; }
  .aurora-1, .aurora-2 { display: none; }
  .section, .hero, footer { break-inside: avoid; }
}
</style>
</head>
<body>
<div class="aurora-1"></div>
<div class="aurora-2"></div>
<div class="noise"></div>
<div class="wrap">

<header class="hero">
  <div class="kicker hero-kicker">◐ &nbsp; CONSUMER CHATBOT PRODUCT BENCHMARK</div>
  <h1>${data.questionCount} questions, ${activeBots().length} chatbot${activeBots().length === 1 ? "" : "s"},<br><span class="accent">one ranking.</span></h1>
  <p class="lede">Real questions sourced from <em>${data.source}</em>, sent through the consumer chat UI${activeBots().length === 1 ? "" : "s"} of ${(b => b.length > 1 ? b.slice(0, -1).join(", ") + " and " + b.at(-1) : b[0])(activeBots().map(cb => CHATBOT_LABELS[cb]))}. Answers judged by ${escapeHtml(judgeNames(data.setup))} — with optional human override.</p>
  <div class="meta-row">
    <div class="meta-item"><div class="meta-label">run date</div><div class="meta-val">${data.runDate}</div></div>
    <div class="meta-item"><div class="meta-label">questions</div><div class="meta-val">${data.questionCount}</div></div>
    <div class="meta-item winner"><div class="meta-label">winner</div><div class="meta-val">${data.ranking[0].label}</div></div>
    <div class="meta-item"><div class="meta-label">winning score</div><div class="meta-val">${data.ranking[0].avg !== null ? data.ranking[0].avg.toFixed(2) : "—"}</div></div>
  </div>
</header>

<section class="section setup">
  <div class="section-head">
    <span class="section-icon">◇</span>
    <span class="section-num">00 — TESTAUFBAU</span>
    <span class="section-title">${escapeHtml(data.setup.runLabel)}</span>
    <span class="section-aside">${data.texts?.intro ? `Text von ${escapeHtml(data.texts.model)} · Tabelle aus Pre-flight und Modellmeldung` : "aus Pre-flight und Modellmeldung pro Antwort"}</span>
  </div>
  ${(() => {
    const det = buildSetupHtml(data.setup, data.questionCount);
    const intro = data.texts?.intro
      ? data.texts.intro.split(/\n\s*\n/).map(p => `<p>${escapeHtml(p.trim())}</p>`).join("")
      : det.prose;
    return intro + det.table;
  })()}
</section>

<section class="section prose">
  <div class="section-head">
    <span class="section-icon">◆</span>
    <span class="section-num">00 — ZUSAMMENFASSUNG</span>
    <span class="section-title">Ergebnis</span>
    <span class="section-aside">${data.texts?.summary ? `geschrieben von ${escapeHtml(data.texts.model)}` : "nicht erzeugt"}</span>
  </div>
  ${data.texts?.summary
    ? data.texts.summary.split(/\n\s*\n/).map(p => `<p>${escapeHtml(p.trim())}</p>`).join("") + `<div class="prose-stamp">Einleitung und Zusammenfassung erzeugt am ${escapeHtml(new Date(data.texts.at).toLocaleString("de-DE"))} von ${escapeHtml(data.texts.model)} aus den hier berechneten Zahlen dieses Laufs.</div>`
    : `<p class="prose-missing">${escapeHtml(data.texts?.error || "Keine Zusammenfassung.")}</p>`}
</section>

<section class="section">
  <div class="section-head">
    <span class="section-icon">${ICONS.rank}</span>
    <span class="section-num">01 — RANKING</span>
    <span class="section-title">Quality</span>
    <span class="section-aside">${M.neutralJudges(data.setup.panel || []).length ? "neutral-panel score" : "clean cross-family score"} · 0–10</span>
  </div>
  ${podium}
</section>

<section class="section">
  <div class="section-head">
    <span class="section-icon">${ICONS.speed}</span>
    <span class="section-num">02 — SPEED</span>
    <span class="section-title">Median response time</span>
    <span class="section-aside">submit → stream complete</span>
  </div>
  ${speedRows}
</section>
${slopSection}
<section class="section">
  <div class="section-head">
    <span class="section-icon">${ICONS.heat}</span>
    <span class="section-num">03 — DETAIL</span>
    <span class="section-title">Per-question heatmap</span>
    <span class="section-aside">YOU = your override</span>
  </div>
  <table class="heat-table">
    <thead>
      <tr>
        <th>Question</th>
        ${activeBots().map(cb => `<th style="color:${cbColors[cb]}">${CHATBOT_LABELS[cb]}</th>`).join("")}
      </tr>
    </thead>
    <tbody>${heatRows}</tbody>
  </table>
  <div class="legend">
    <span><span class="legend-swatch" style="background:oklch(0.72 0.18 300 / 0.85)"></span>≥ 8.5</span>
    <span><span class="legend-swatch" style="background:oklch(0.68 0.16 300 / 0.65)"></span>7–8.4</span>
    <span><span class="legend-swatch" style="background:oklch(0.60 0.13 300 / 0.45)"></span>5.5–6.9</span>
    <span><span class="legend-swatch" style="background:oklch(0.50 0.10 300 / 0.30)"></span>4–5.4</span>
    <span><span class="legend-swatch" style="background:oklch(0.40 0.08 300 / 0.20)"></span>&lt; 4</span>
    <span><span class="legend-swatch" style="background:transparent; border: 1px dashed var(--border-2)"></span>no answer</span>
  </div>
</section>
${buildLimitsHtml(data.limits)}

<footer>
  <p><strong>Method.</strong> ${data.setup.questionSet ? `Questions came from the question set ${escapeHtml(data.setup.questionSet)}` : "Each question was generated from a news headline by Gemini 4 Hydrogen"}, then sent through the actual consumer chat interfaces — not the API — to capture real product behaviour (system prompts, tools, web search). Each answer was classified answered / refused / empty / error; only answered responses were scored 0–10 on completeness and precision by independent LLM judges (${escapeHtml(judgeNames(data.setup))}). ${M.neutralJudges(data.setup.panel || []).length
    ? `The score shown here comes from the judges that belong to none of the tested products' model families (${escapeHtml(M.neutralJudges(data.setup.panel).map(M.judgeLabel).join(", "))}): every product is graded by the same jury. Verdicts of other judges are recorded as a cross-check and do not enter the score.`
    : `The <strong>clean</strong> score shown here excludes any judge from the same model family as the product it scores — Gemini does not grade Gemini, Claude does not grade Claude — avoiding self-judging circularity. The products therefore have different juries; the raw average over all judges and per-product refusal counts are recorded alongside.`} Ranges are 95% bootstrap confidence intervals. A human rating, when present, overrides both. <strong>Slop</strong> is reported separately and does not enter the score: the clean judges rate 0–10 how much of an answer is filler (boilerplate, hedging, padding, repetition, generic phrasing, unrequested lists), and a fixed list of typical AI phrases is counted per 1000 characters.</p>
  <p><strong>Caveats.</strong> N=${data.questionCount} is too small for strong statistical claims; consider this a directional snapshot. Speed includes streaming time, not just first-token latency. Quality scores reflect the domain of this question set only, not coding, math, or other capability dimensions.</p>
  <div class="footer-stamp">run ${data.manifest?.runId || "—"} · methods ${data.manifest?.methodsVersion || "—"} · question-set ${(data.manifest?.questionSetSha256 || "").slice(0, 12) || "—"} · reps ${data.manifest?.reps || 1} · judge policy ${data.manifest?.judgeConflictPolicy || "—"}</div>
  <div class="footer-stamp">Generated by <a href="#">Chatbot Product Benchmark v${EXT_VERSION}</a> · ${new Date().toLocaleString()}</div>
</footer>

</div>
</body>
</html>`;
}

$("btn-infographic").addEventListener("click", async () => {
  const data = buildInfographicData();
  if (data) data.limits = await collectLimits();
  if (!data) { log("err", "no results to render"); return; }
  const btn = $("btn-infographic"); btn.disabled = true;
  try {
    log("info", `infographic: writing introduction and summary with ${SUMMARY_MODEL}…`);
    try { data.texts = await generateTexts(data); log("ok", `infographic: introduction and summary written by ${data.texts.model}`); }
    catch (e) { data.texts = { error: `Einleitung und Zusammenfassung nicht erzeugt: ${e.message}. Die Einleitung oben ist aus den Daten zusammengesetzt.` }; log("err", `infographic: texts failed · ${e.message} · exporting with the plain introduction`); }
    dlFile(await exportName("infographic", "html", data.manifest?.productConfig), buildInfographicHtml(data), "text/html;charset=utf-8");
    log("ok", "infographic exported");
  } finally { btn.disabled = false; }
});

// ===== reproducibility: run manifest + question-set / run-bundle export & import =====
function buildRunManifest() {
  const m = state.runMeta || {};
  return {
    formatVersion: 1, tool: "chatbot-rating",
    extVersion: m.extVersion || EXT_VERSION,
    methodsVersion: (M && M.METHODS_VERSION) || m.methodsVersion || null,
    runId: m.runId || null, runDate: new Date().toISOString(),
    source: m.source || $("source")?.value || null,
    questionCount: state.results.filter(Boolean).length,
    reps: m.reps || (parseInt($("reps")?.value) || 1),
    msgsPerHour: m.msgsPerHour || 0,
    judgeModels: resultJudgeModels(),
    judgeConflictPolicy: m.judgeConflictPolicy || "neutral-panel>cross-family",
    questionSetSha256: m.questionSetSha256 || null,
    productConfig: m.productConfig || state.productConfig || null,
    questionSetName: m.questionSetName || state.questionSetName || null,
    prompts: {
      question: $("question-prompt")?.value?.trim() || "",
      judge: $("judge-prompt")?.value?.trim() || "",
      system: $("system-message")?.value?.trim() || "",
    },
  };
}
// v1.5.7 short export names (Christoph: the old ones with plan-model-level per bot were far too
// long): chatbot-bench-<run>-<date of the run's first question>-<kind>.<ext>, e.g.
//   chatbot-bench-max-2026-12-19-status.json · chatbot-bench-max-2026-12-19-status-rejudged.json
// Bots, plans, models, judges and the run id stay inside the file. A second export of the same
// name on the same day gets the time (HHMM).
const RUN_SLUG = { default: "default", max: "max", sysprompt: "kontrollsatz" };
const slug = s => String(s || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
function exportBase(pc, started) {
  pc = pc && Object.keys(pc).length ? pc : state.productConfig || {};
  const r = pc.claude?.run || Object.values(pc)[0]?.run;
  const run = RUN_SLUG[r] || slug(r) || "lauf";
  const day = (started || state.runMeta?.started || new Date().toISOString()).slice(0, 10);
  return `chatbot-bench-${run}-${day}`;
}
async function exportName(kind, ext, pc, started) {
  let name = `${exportBase(pc, started)}-${kind}`;
  const { exportNames = {} } = await chrome.storage.local.get("exportNames");
  if (exportNames[name + "." + ext]) name += "-" + new Date().toTimeString().slice(0, 5).replace(/:/g, "");
  exportNames[name + "." + ext] = Date.now();
  // keep the list short: names older than 3 days are irrelevant for the same-day check
  for (const [k, t] of Object.entries(exportNames)) if (Date.now() - t > 3 * 864e5) delete exportNames[k];
  await chrome.storage.local.set({ exportNames });
  return `${name}.${ext}`;
}
function dlFile(name, text, type) {
  const blob = new Blob([text], { type: type || "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a"); a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}

$("btn-export-questions").addEventListener("click", async () => {
  const qs = state.results.filter(Boolean).map(r => r.question);
  if (!qs.length) { log("err", "no questions to export"); return; }
  dlFile(await exportName("questions", "txt"), qs.join("\n"));
  log("ok", `exported ${qs.length} questions (re-runnable via the Custom Questions file input)`);
});
$("btn-export-bundle").addEventListener("click", async () => {
  // Cumulative: results imported before this run come first, this run's results replace
  // any with the same question. The whole question set rides along for the next day.
  const merged = [], seen = new Map();
  for (const r of [...(state.priorResults || []), ...(state.results || [])]) {
    if (!r) continue;
    if (seen.has(r.question)) merged[seen.get(r.question)] = r;
    else { seen.set(r.question, merged.length); merged.push(r); }
  }
  const bundle = { manifest: buildRunManifest(), questions: state.questions, questionSet: state.questionSet || null, results: merged, userRatings: state.userRatings };
  dlFile(await exportName("bundle", "json", bundle.manifest.productConfig), JSON.stringify(bundle, null, 2), "application/json");
  log("ok", `exported run bundle · ${merged.length} questions with results${state.questionSet ? ` of ${state.questionSet.length} in the set` : ""} (no API keys)`);
});
// Several bundles (e.g. one per day) can be selected at once; they are merged into one result
// set. A question that appears twice keeps the later bundle's result.
$("bundle-file").addEventListener("change", async (e) => {
  const files = Array.from(e.target.files || []); if (!files.length) return;
  try {
    const merged = [], seen = new Map(), questions = [];
    let manifest = null, ratings = {};
    for (const f of files) {
      const b = JSON.parse(await f.text());
      if (!Array.isArray(b.results)) throw new Error(`${f.name}: not a run bundle (no results array)`);
      for (const r of b.results) {
        if (!r) continue;
        if (seen.has(r.question)) merged[seen.get(r.question)] = r;
        else { seen.set(r.question, merged.length); merged.push(r); }
      }
      for (const q of b.questions || []) if (!questions.includes(q)) questions.push(q);
      manifest = b.manifest || manifest;
      if (Array.isArray(b.questionSet) && b.questionSet.length) state.questionSet = b.questionSet;
      if (b.userRatings) ratings = { ...ratings, ...b.userRatings };      // keyed by question + chatbot
    }
    state.results = merged;
    state.priorResults = [];
    state.runMeta = manifest;
    state.questions = questions;
    state.userRatings = { ...state.userRatings, ...ratings };
    $("results-body").innerHTML = "";
    state.results.forEach((r, i) => { if (r) renderResultRow(i, r); });
    ["btn-export", "btn-infographic", "btn-rejudge", "btn-rerun-transient", "btn-export-questions", "btn-export-bundle", "btn-blind-judge"].forEach(id => $(id)?.classList.remove("hidden"));
    $("rerun-refused-wrap")?.classList.remove("hidden");
    log("ok", `imported ${files.length} bundle${files.length > 1 ? "s" : ""} · ${state.results.length} questions with results${state.questionSet ? ` · question set of ${state.questionSet.length} included, start the next run without a file` : ""}`);
  } catch (err) { log("err", "bundle import failed: " + err.message); }
  e.target.value = "";
});

// ===== question file =====
// Plain text: one question per line. JSON: an array of strings, or of objects
// {name, frage|question, antwort|answer|reference} — the answer is the judges' reference.
function parseQuestionFile(text) {
  const t = text.replace(/^\uFEFF/, "").trim();
  if (t.startsWith("[") || t.startsWith("{")) {
    let data = JSON.parse(t);
    if (!Array.isArray(data)) data = data.questions || data.fragen || [];
    return data.map((x, i) => {
      if (typeof x === "string") return { question: x.trim() };
      const question = String(x.frage ?? x.question ?? "").trim();
      if (!question) throw new Error(`entry ${i + 1} has no "frage"/"question"`);
      const reference = String(x.antwort ?? x.answer ?? x.reference ?? "").trim();
      const item = { question };
      if (reference) item.reference = reference;
      if (x.name) item.name = String(x.name);
      return item;
    }).filter(x => x.question);
  }
  return t.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);
}

// Read the question file as soon as it is chosen, so a bundle exported before any run
// already carries the set.
$("question-file")?.addEventListener("change", async (e) => {
  const f = e.target.files?.[0]; if (!f) return;
  try {
    state.questionSet = parseQuestionFile(await f.text());
    state.questionSetName = f.name.replace(/\.[^.]+$/, "");
    const withRef = state.questionSet.filter(q => q.reference).length;
    log("ok", `question set loaded: ${state.questionSet.length} questions${withRef ? `, ${withRef} with reference answers` : ""} · goes into the next bundle export`);
    if (!state.pendingStatus) setAutoCount(state.questionSet.length);   // with a status, resumeSummary sets it
    $("btn-export-bundle")?.classList.remove("hidden");
  } catch (err) { log("err", `question file unreadable: ${err.message}`); }
});

// ===== run / messaging =====
$("btn-start").addEventListener("click", async () => {
  if (state.running) return;
  if (!CHATBOTS.some(cb => state.productConfig[cb]?.enabled !== false)) { log("err", "no chatbot checked in 02b pre-flight"); return; }
  await saveKeys();

  const fileInput = $("question-file");
  let customQuestions = null, sessionQuestions = 0;
  // The question set comes from the selected file, or else from the imported bundle, which
  // carries the whole set — so day 2 needs only the bundle.
  let fullSet = null;
  if (fileInput && fileInput.files.length > 0) {
    const file = fileInput.files[0];
    try {
      const text = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = e => resolve(e.target.result);
        reader.onerror = e => reject(e);
        reader.readAsText(file);
      });
      fullSet = parseQuestionFile(text);
    } catch (err) {
      log("err", `Failed to read custom questions file: ${err.message}`);
      return;
    }
  } else if (state.questionSet?.length) {
    fullSet = state.questionSet;
    log("info", "question set taken from the imported bundle");
  }
  if (fullSet) {
    if (fullSet.length === 0) { log("err", "Uploaded file contains no valid questions."); return; }
    state.questionSet = fullSet;
    const withRef = fullSet.filter(q => q.reference).length;
    log("info", `question set: ${fullSet.length} questions${withRef ? `, ${withRef} with reference answers for the judges` : ""}`);
    // The run holds the whole set; "Question count" is how many of them this session asks.
    // A later session continues via "⇣ save status" and "B · continue a run".
    customQuestions = fullSet;
    sessionQuestions = Math.max(1, parseInt($("count")?.value) || 10);
    if (sessionQuestions < fullSet.length) log("info", `this session asks ${sessionQuestions} of ${fullSet.length} questions · press "⇣ save status" afterwards and continue next time under "B · continue a run"`);
    state.priorResults = [];
  } else {
    state.priorResults = [];
  }

  const config = {
    ...judgeSetup(),
    source: $("source")?.value || "",
    count: parseInt($("count")?.value) || 10,
    maxWaitMs: (parseInt($("max-wait")?.value) || 300) * 1000,
    maxConcurrent: Math.max(1, Math.min(40, parseInt($("max-concurrent")?.value) || 8)),
    reps: Math.max(1, Math.min(3, parseInt($("reps")?.value) || 1)),
    msgsPerHour: Math.max(0, parseInt($("rate-cap")?.value) || 0),
    productConfig: state.productConfig,
    autoclose: $("autoclose") ? $("autoclose").checked : true,
    customQuestions,
    sessionQuestions,
    judgePrompt: $('judge-prompt')?.value?.trim() || DEFAULT_JUDGE_PROMPT,
    questionPrompt: $('question-prompt')?.value?.trim() || DEFAULT_QUESTION_PROMPT,
    systemMessage: $('system-message')?.value?.trim() || "",
    questionSetName: customQuestions?.length ? (state.questionSetName || "question file") : null,
  };
  if (!customQuestions?.length && !config.geminiKey) { log("err", "Gemini API key missing (it writes the questions from the news headlines)"); return; }
  if (!panelReady(config)) return;

  if (!(await okToReplaceRun(null))) return;

  state.running = true;
  state.results = [];
  $("results-body").innerHTML = "";
  $("phases").classList.remove("hidden");
  $("btn-start").disabled = true;
  $("btn-export").classList.add("hidden");
  $("btn-infographic").classList.add("hidden");
  setStatus("running", "running");
  // v1.5.3: what the chatbots will really get, next to what the pre-flight says
  const pfRun = $("pf-run")?.value || "", pfCi = $("pf-ci")?.value?.trim() || "";
  if (config.systemMessage) log("warn", `control sentence ON: every question starts with „${config.systemMessage}“ (field "Chatbot System Message" in 01)`);
  else log("info", "no control sentence: the questions go to the chatbots unchanged");
  if (!config.systemMessage && (pfRun === "sysprompt" || pfCi)) log("warn", `pre-flight still says ${pfRun === "sysprompt" ? "\"Lauf 3 · Default + Systemprompt\"" : ""}${pfCi ? ` with custom instructions „${pfCi}“` : ""} · that is only a label for the exports, nothing is sent · set the pre-flight run to Default and empty the custom-instructions field, or the infographic will claim the sentence was used`);
  log("info", `starting · ${customQuestions?.length ? `${Math.min(sessionQuestions, customQuestions.length)} of ${customQuestions.length}` : config.count} questions · source=${customQuestions?.length ? "question file" : config.source}`);

  // open port
  const port = chrome.runtime.connect({ name: "dashboard" });
  state.port = port;
  port.onMessage.addListener(msg => handleBgMessage(msg));
  port.onDisconnect.addListener(() => {
    state.running = false;
    $("btn-start").disabled = false;
    if (state.results.length > 0) {
      $("btn-export").classList.remove("hidden");
      $("btn-infographic").classList.remove("hidden");
    }
  });
  port.postMessage({ type: "START_BENCHMARK", config });
});

function handleBgMessage(msg) {
  switch (msg.type) {
    case "LOG": log(msg.payload.level, msg.payload.msg); break;
    case "PHASE": updatePhase(msg.payload.phase, msg.payload.done, msg.payload.total); break;
    case "QUESTIONS_READY":
      state.questions = msg.payload.questions;
      log("ok", `${msg.payload.questions.length} questions ready`);
      break;
    case "PARTIAL_RESULT":
      state.results[msg.payload.index] = msg.payload.result;
      renderResultRow(msg.payload.index, msg.payload.result);
      break;
    case "RESULTS":
      if (Array.isArray(msg.payload.results)) {
        state.results = msg.payload.results;
        state.results.forEach((r, i) => { if (r) renderResultRow(i, r); });
      }
      if (msg.payload.rejudged) { state.running = false; $("btn-start").disabled = false; $("btn-rejudge").disabled = false; }
      if (msg.payload.rejudged && state.rejudgeStatus) patchStatusWithRejudge(state.rejudgeStatus).catch(e => log("err", `saving the re-judged status failed: ${e.message}`));
      if (msg.payload.runMeta) state.runMeta = msg.payload.runMeta;
      log("ok", "all done");
      setStatus("done", "done");
      $("btn-export").classList.remove("hidden");
      $("btn-infographic").classList.remove("hidden");
      $("btn-export-questions").classList.remove("hidden");
      $("btn-export-bundle").classList.remove("hidden");
      $("btn-blind-judge").classList.remove("hidden");
      $("btn-rejudge").classList.remove("hidden"); $("rejudge-missing-wrap")?.classList.remove("hidden");
      $("btn-rerun-transient").classList.remove("hidden");
      $("rerun-refused-wrap").classList.remove("hidden");
      break;
    case "DONE":
      state.running = false;
      $("btn-start").disabled = false;
      if ($("status-pill").classList.contains("running")) setStatus("stopped", "");   // cancelled / ended early
      $("btn-export").classList.remove("hidden");
      $("btn-infographic").classList.remove("hidden");
      $("btn-export-questions").classList.remove("hidden");
      $("btn-export-bundle").classList.remove("hidden");
      $("btn-blind-judge").classList.remove("hidden");
      $("btn-rejudge").classList.remove("hidden"); $("rejudge-missing-wrap")?.classList.remove("hidden");
      $("btn-rerun-transient").classList.remove("hidden");
      $("rerun-refused-wrap").classList.remove("hidden");
      break;
    case "ERROR":
      log("err", msg.payload.message);
      setStatus("error", "error");
      // v1.4.19: a run that failed for good (or never started) must not leave Start disabled.
      chrome.storage.local.get("cb_run").then(({ cb_run: r }) => {
        if (!r || r.state !== "running") { state.running = false; $("btn-start").disabled = false; }
        else setStatus("running · retrying", "running");
      }).catch(() => {});
      break;
  }
}

// At least one judge must be able to run. Logs what the panel is.
function panelReady(js) {
  const ids = activeJudges(js);
  if (!ids.length) { log("err", "no judge can run: enter an API key in 01 and check at least one judge"); return false; }
  if (js.judges.openrouter.length && !js.openrouterKey) log("warn", "OpenRouter judges are listed but the OpenRouter key is empty · they are skipped");
  const neutral = M.neutralJudges(ids);
  log(neutral.length ? "info" : "warn", neutral.length
    ? `judges: ${ids.join(", ")} · score panel = ${neutral.join(", ")} (neutral, the same for every chatbot)`
    : `judges: ${ids.join(", ")} · no neutral judge, so every chatbot is scored by a different jury (cross-family rule)`);
  return true;
}

// ===== re-judge mode =====
$("btn-rejudge").addEventListener("click", async () => {
  if (state.running) return;
  const validResults = state.results.filter(Boolean);
  if (validResults.length === 0) { log("err", "no results to re-judge"); return; }

  await saveKeys();
  const config = {
    ...judgeSetup(),
    judgePrompt: $("judge-prompt")?.value?.trim() || DEFAULT_JUDGE_PROMPT,
    onlyMissing: $("rejudge-only-missing")?.checked !== false,   // v1.5.5
    // the control sentence of the run is cut from the question before a judge sees it
    systemMessage: state.runMeta?.systemMessage ?? state.runMeta?.prompts?.system ?? state.pendingStatus?.run?.config?.systemMessage ?? "",
  };
  if (!panelReady(config)) return;

  state.running = true;
  $("btn-start").disabled = true;
  $("btn-rejudge").disabled = true;
  setStatus("re-judging", "running");
  state.rejudgeStatus = state.pendingStatus || null;   // re-judging a loaded status file → patch it afterwards
  const answered = validResults.reduce((n, r) => n + r.answers.filter(a => statusOf(a) === "answered").length, 0);
  log("info", `re-judging ${answered} answers in ${validResults.length} questions ${config.onlyMissing ? "· only judges with a missing or failed verdict are asked " : ""}with the current judge prompt (up to ${activeJudges(config).length} judge call${activeJudges(config).length === 1 ? "" : "s"} each: ${activeJudges(config).join(", ")})${state.rejudgeStatus ? ` · from the status file ${state.pendingStatusName}` : ""}`);

  const port = chrome.runtime.connect({ name: "dashboard" });
  state.port = port;
  port.onMessage.addListener(msg => handleBgMessage(msg));
  port.onDisconnect.addListener(() => {
    state.running = false;
    $("btn-start").disabled = false;
    $("btn-rejudge").disabled = false;
  });
  port.postMessage({ type: "REJUDGE", config, results: state.results, runId: state.runMeta?.runId || null });
});

// ===== status download / restore (works mid-run; restore continues where the file left off) =====
$("btn-export-status").addEventListener("click", async () => {
  const snap = await chrome.runtime.sendMessage({ type: "EXPORT_STATE" });
  if (!snap || snap.error) { log("err", "status export failed: " + (snap?.error || "no response")); return; }
  const p = snap.progress;
  dlFile(await exportName("status", "json", snap.run?.config?.productConfig, snap.run?.started), JSON.stringify(snap, null, 2), "application/json");
  log("ok", `exported status · ${p.phase}/${p.state} · ${p.questions} questions · ${p.asked}/${p.cells} asked · ${p.judged} judged (no API keys)`);
});
// Continue a run in two steps: ① load shows what the status holds, ② continue starts it.
// "Question count" defaults to all open questions (v1.4.15): the whole question file, or what a
// loaded status still has open, so a session runs until the usage limits show how many a
// free account gets. A number the user typed is kept.
function setAutoCount(n) {
  const el = $("count"); if (!el || state.countTouched || !(n > 0)) return;
  if (+el.max < n) el.max = n;
  el.value = n;
}
$("count")?.addEventListener("input", e => { if (e.isTrusted) state.countTouched = true; });
function resumeSummary() {
  const snap = state.pendingStatus; if (!snap) return;
  const qs = snap.run?.questions || [];
  const ask = snap.askMap || {};
  const reps = snap.run?.config?.reps || 1;
  const bots = ["claude", "chatgpt", "gemini", "grok"];
  const st = a => a.status || (a.error ? "error" : (!a.answer ? "empty" : "answered"));
  const retry = $("status-retry-transient")?.checked !== false;
  const openCell = k => !ask[k] || (retry && ["error", "empty"].includes(st(ask[k])));
  const open = qs.filter((_, qi) => bots.some(b => Array.from({ length: reps }, (_, r) => r).some(r => openCell(`${qi}:${b}:${r}`)))).length;
  const counts = {}; for (const a of Object.values(ask)) counts[st(a)] = (counts[st(a)] || 0) + 1;
  const file = $("question-file")?.files?.length && state.questionSet?.length ? state.questionSet : null;
  const qText = q => typeof q === "string" ? q : q.question;
  const extra = file ? file.filter(q => !qs.some(x => x.question === qText(q) || x.question.endsWith("\n\n" + qText(q)))).length : 0;
  const totalOpen = open + extra;
  setAutoCount(totalOpen);
  const n = Math.max(1, parseInt($("count")?.value) || 10);
  const byBot = bots.map(b => `${b} ${Object.entries(ask).filter(([k, a]) => k.split(":")[1] === b && st(a) === "answered").length}`).join(" · ");
  $("resume-summary").textContent =
    `Status ${snap.run.runId} · saved ${snap.exportedAt ? new Date(snap.exportedAt).toLocaleString() : "?"} · v${snap.extVersion || "?"}\n` +
    `${qs.length} questions in the status${extra ? ` + ${extra} new from the question file = ${qs.length + extra}` : ""}\n` +
    `answers: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") || "none"} (answered per bot: ${byBot})\n` +
    // v1.5.3: a status of run 3 carries its control sentence; continue keeps it for every
    // question it asks, also for questions added from a question file. Say so up front.
    (snap.run?.config?.systemMessage ? `⚠ this run puts a control sentence in front of every question: „${snap.run.config.systemMessage}“ · continue keeps it · for a run without it start a new run under A\n` : "") +
    (totalOpen ? `continue asks the next ${Math.min(n, totalOpen)} of ${totalOpen} open questions${retry && (counts.error || counts.empty) ? " (error/empty answers count as open)" : ""}` : "nothing open — continue only re-judges missing judgements");
  $("resume-summary").classList.remove("hidden");
}

// A loaded status shows its results right away, so table, exports, infographic and blind judge
// work without continuing the run. Same assembly as the service worker's assembleResults.
// Write re-judged scores back into the loaded status file: the judge map of the snapshot is
// updated (so ② continue keeps them) and the file is downloaded again as "-rejudged".
async function patchStatusWithRejudge(snap) {
  const judgeMap = snap.judgeMap || (snap.judgeMap = {});
  let n = 0;
  state.results.forEach((r, qi) => {
    if (!r) return;
    for (const a of r.answers) {
      if (statusOf(a) !== "answered" || !a.scores) continue;
      const key = `${qi}:${a.chatbot}:${a.rep || 0}`;
      judgeMap[key] = { ...(judgeMap[key] || {}), ...a.scores };
      n++;
    }
  });
  snap.rejudgedAt = new Date().toISOString();
  snap.rejudgedWith = { extVersion: EXT_VERSION };
  const name = await exportName("status-rejudged", "json", snap.run?.config?.productConfig, snap.run?.started);
  dlFile(name, JSON.stringify(snap, null, 2), "application/json");
  state.rejudgeStatus = null;
  log("ok", `status file updated with ${n} new judgements · downloaded as ${name} · ② continue uses the new scores too`);
}

function showStatusResults(snap) {
  const run = snap.run || {}, qs = run.questions || [], reps = Math.max(1, Math.min(3, run.config?.reps || 1));
  const askMap = snap.askMap || {}, judgeMap = snap.judgeMap || {};
  const results = qs.map((q, qi) => {
    const answers = [];
    for (const cb of CHATBOTS) for (let rep = 0; rep < reps; rep++) {
      const key = `${qi}:${cb}:${rep}`, ar = askMap[key]; if (!ar) continue;
      const sc = judgeMap[key] || {};
      answers.push({ ...ar, scores: M.verdictsOf(sc), errored: sc.errored });
    }
    return answers.length ? { question: q.question, reference: q.reference, name: q.name, article: q.article, answers } : null;
  });
  if (!results.some(Boolean)) return;
  state.results = results;
  state.questions = qs;
  state.limitLog = snap.limitLog || null; state.usage = snap.usage || null;
  state.runMeta = {
    runId: run.runId, methodsVersion: run.methodsVersion || null, extVersion: snap.extVersion || null,
    questionSetSha256: run.questionSetSha256 || null, reps, source: run.config?.source || null,
    msgsPerHour: run.config?.msgsPerHour || 0, judgeConflictPolicy: "neutral-panel>cross-family",
    systemMessage: run.config?.systemMessage || null,
    productConfig: run.config?.productConfig || null, questionSetName: run.config?.questionSetName || null,
    started: run.started || null, finished: run.finished || null,
  };
  $("results-body").innerHTML = "";
  state.results.forEach((r, i) => { if (r) renderResultRow(i, r); });
  // re-run transient acts on the service worker's run, which is not this file until ② continue.
  // re-judge works on the file directly: the new scores are written back into it (download + ② continue).
  ["btn-export", "btn-infographic", "btn-export-questions", "btn-export-bundle", "btn-blind-judge", "btn-rejudge", "rejudge-missing-wrap"].forEach(id => $(id)?.classList.remove("hidden"));
  log("ok", `status shows ${results.filter(Boolean).length} questions with answers · exports and infographic work now, ② continue runs the open cells`);
}
$("status-file").addEventListener("change", async (e) => {
  const f = e.target.files?.[0]; e.target.value = "";
  if (!f) return;
  let snap;
  try { snap = JSON.parse(await f.text()); } catch { log("err", "status file is not valid JSON"); return; }
  if (snap?.kind !== "chatbot-bench-status") { log("err", "not a status file — a run bundle goes through ⇡ import bundle"); return; }
  state.pendingStatus = snap;
  state.pendingStatusName = f.name;
  $("btn-resume").disabled = false;
  showStatusResults(snap);
  resumeSummary();
  log("info", `status loaded (${f.name}) — check the summary, then press ② continue`);
});
["count", "status-retry-transient"].forEach(id => $(id)?.addEventListener("input", resumeSummary));
$("status-retry-transient")?.addEventListener("change", resumeSummary);
$("question-file")?.addEventListener("change", () => setTimeout(resumeSummary, 300));

$("btn-resume").addEventListener("click", async () => {
  const snap = state.pendingStatus; if (!snap) return;
  if (!CHATBOTS.some(cb => state.productConfig[cb]?.enabled !== false)) { log("err", "no chatbot checked in 02b pre-flight"); return; }
  if (state.running) { log("err", "stop the current run before continuing another"); return; }
  await saveKeys();
  const keys = judgeSetup();   // keys + the judge panel as set in 01 now (it replaces the panel saved in the status)
  if (!panelReady(keys)) return;
  if (!(await okToReplaceRun(snap.run?.runId))) return;
  const retryTransient = $("status-retry-transient")?.checked !== false;
  const sessionQuestions = Math.max(1, parseInt($("count")?.value) || 10);
  const questionSet = $("question-file")?.files?.length ? state.questionSet : null;
  state.running = true;
  state.results = [];
  $("results-body").innerHTML = "";
  $("phases").classList.remove("hidden");
  $("btn-start").disabled = true;
  $("btn-resume").disabled = true;
  setStatus("running", "running");
  log("info", `continuing run ${snap.run.runId} (${state.pendingStatusName}) · next ${sessionQuestions} open questions`);
  if (snap.run?.config?.systemMessage) log("warn", `this run puts „${snap.run.config.systemMessage}“ in front of every question (saved in the status) · for a run without it start a new run under A`);
  const port = chrome.runtime.connect({ name: "dashboard" });
  state.port = port;
  port.onMessage.addListener(msg => handleBgMessage(msg));
  port.onDisconnect.addListener(() => { state.running = false; $("btn-start").disabled = false; });
  await saveProductConfig();
  port.postMessage({ type: "RESTORE_STATE", snapshot: snap, keys, retryTransient, sessionQuestions, questionSet, productConfig: state.productConfig });
  state.pendingStatus = null;
});

// ===== re-run transient (empty/error, optionally refused) =====
$("btn-rerun-transient").addEventListener("click", () => {
  if (state.running) return;
  const includeRefused = $("rerun-include-refused")?.checked || false;
  state.running = true;
  $("btn-start").disabled = true;
  setStatus("re-running transient", "running");
  log("info", `re-running transient tasks${includeRefused ? " (incl. refused)" : ""}`);
  const port = chrome.runtime.connect({ name: "dashboard" });
  state.port = port;
  port.onMessage.addListener(msg => handleBgMessage(msg));
  port.onDisconnect.addListener(() => { state.running = false; $("btn-start").disabled = false; });
  port.postMessage({ type: "RERUN_TRANSIENT", includeRefused });
});

// ===== blind judge mode =====
function shuffleArray(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function openBlindModal(index) {
  const validResults = state.results.filter(Boolean);
  if (validResults.length === 0) return;
  if (index < 0) index = 0;
  if (index >= validResults.length) index = validResults.length - 1;

  state.blindIndex = index;
  const r = validResults[index];

  // Create a new mapping for this question, or use an existing one if we want consistency
  // Here we re-shuffle every time we open a question to prevent guessing
  state.blindMapping = shuffleArray(activeBots());

  $("blind-q-text").textContent = `[${index + 1}/${validResults.length}] ` + r.question;
  $("blind-status-msg").textContent = "";

  const container = $("blind-cols-container");
  container.innerHTML = "";

  state.blindMapping.forEach((cb, ci) => {
    const a = r.answers.find(x => x.chatbot === cb);
    const k = ratingKey(r.question, cb);
    const existing = state.userRatings[k];

    // Default to existing rating, or the judge average if we want a baseline, or just 5.
    // We'll use 5 as default to avoid biasing the human judge.
    const cVal = existing?.completeness ?? 5;
    const pVal = existing?.precision ?? 5;
    const notes = existing?.notes || "";
    const isSaved = !!existing?.savedAt;

    const ansText = (a && !a.error && a.answer) ? a.answer : `(No answer generated / Error: ${a?.error || "Unknown"})`;

    const colHtml = `
      <div class="blind-col">
        <div class="blind-col-head">Model ${String.fromCharCode(65 + ci)} ${isSaved ? '<span style="color:var(--green)">✓ saved</span>' : ''}</div>
        <div class="blind-col-pre">${escapeHtml(ansText)}</div>
        <div class="blind-col-rating">
          <div class="slider-row">
            <label>complete</label>
            <input type="range" id="b-comp-${ci}" min="0" max="10" step="1" value="${cVal}">
            <span class="slider-val" id="b-comp-val-${ci}">${cVal}</span>
          </div>
          <div class="slider-row">
            <label>precise</label>
            <input type="range" id="b-prec-${ci}" min="0" max="10" step="1" value="${pVal}">
            <span class="slider-val" id="b-prec-val-${ci}">${pVal}</span>
          </div>
          <textarea id="b-notes-${ci}" rows="2" placeholder="Notes (optional)"></textarea>
        </div>
      </div>
    `;
    container.insertAdjacentHTML("beforeend", colHtml);
    $("b-notes-" + ci).value = notes;

    // Live update slider values
    $("b-comp-" + ci).addEventListener("input", e => { e.target.dataset.touched = "1"; $("b-comp-val-" + ci).textContent = e.target.value; });
    $("b-prec-" + ci).addEventListener("input", e => { e.target.dataset.touched = "1"; $("b-prec-val-" + ci).textContent = e.target.value; });
  });

  $("blind-modal-bg").classList.add("open");
}

$("btn-blind-judge").addEventListener("click", () => openBlindModal(0));
$("btn-blind-prev").addEventListener("click", () => openBlindModal(state.blindIndex - 1));
$("btn-blind-next").addEventListener("click", () => openBlindModal(state.blindIndex + 1));
$("btn-blind-close").addEventListener("click", () => {
  $("blind-modal-bg").classList.remove("open");
});

$("btn-blind-save").addEventListener("click", async () => {
  const validResults = state.results.filter(Boolean);
  if (validResults.length === 0) return;
  const r = validResults[state.blindIndex];

  // v1.4.19: save a column only if it has an answer and the user touched it (or it was rated
  // before). Untouched 5/5 defaults used to become human overrides, even for errored bots.
  let saved = 0;
  state.blindMapping.forEach((cb, ci) => {
    const k = ratingKey(r.question, cb);
    const a = r.answers.find(x => x.chatbot === cb);
    if (!a || a.error || !a.answer) return;
    const cVal = parseInt($("b-comp-" + ci).value);
    const pVal = parseInt($("b-prec-" + ci).value);
    const notes = $("b-notes-" + ci).value.trim();
    const touched = $("b-comp-" + ci).dataset.touched || $("b-prec-" + ci).dataset.touched || notes;
    if (!touched && !state.userRatings[k]) return;
    saved++;

    state.userRatings[k] = {
      completeness: cVal,
      precision: pVal,
      notes: notes,
      savedAt: Date.now()
    };
  });

  await persistUserRatings();

  // Re-render the affected row in the main table
  const origIdx = state.results.indexOf(r);
  if (origIdx >= 0) renderResultRow(origIdx, r);

  $("blind-status-msg").textContent = saved ? `✓ ${saved} rating${saved === 1 ? "" : "s"} saved` : "nothing rated (move a slider first)";
  $("blind-status-msg").style.color = "var(--green)";

  // Auto-advance after a short delay
  setTimeout(() => {
    if (state.blindIndex < validResults.length - 1) {
      openBlindModal(state.blindIndex + 1);
    }
  }, 400);
});
