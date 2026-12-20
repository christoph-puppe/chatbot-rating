// Tests for the judge panel (v1.5.0). Run: node --test tests/
// background.js is an MV3 service worker without exports; it is loaded here as text with a
// stubbed chrome API and a fake fetch, and the judge functions are handed out at the end.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const M = require("../chatbot-benchmark/cr-methods.js");

function loadBackground(fetchImpl) {
  const src = readFileSync(new URL("../chatbot-benchmark/background.js", import.meta.url), "utf8")
    .replace(/^import .*$/m, "");
  const stub = new Proxy(function () {}, {
    // chrome.* promises never settle here: the start-up code of the worker parks, the judge
    // functions under test do not touch chrome.*
    get: (_t, k) => k === "then" ? () => {} : k === "getManifest" ? () => ({ version: "test" }) : stub,
    apply: () => stub,
  });
  const fn = new Function("chrome", "fetch", "setInterval", `${src}\n;return { judgesOf, judgeAll, judgeWithOpenRouter, buildJudgePrompt, checkVerdict };`);
  return fn(stub, fetchImpl, () => 0);
}
const orReply = (content, extra = {}) => ({
  ok: true, status: 200,
  text: async () => JSON.stringify({ model: "mistralai/mistral-large-4-0", provider: "Mistral", choices: [{ finish_reason: "stop", message: { content } }], usage: { prompt_tokens: 900, completion_tokens: 60, cost: 0.0007 }, ...extra }),
});

test("families: vendor prefix wins, product families conflict, others are neutral", () => {
  assert.equal(M.judgeFamily("gemini"), "google");
  assert.equal(M.judgeFamily("mistralai/mistral-large-4-0"), "mistral");
  assert.equal(M.judgeFamily("deepseek/deepseek-v4-pro-0813"), "deepseek");
  assert.equal(M.judgeFamily("qwen/qwen4-max"), "qwen");
  assert.equal(M.judgeFamily("meta/muse-spark-1.3"), "meta");          // "spark" alone is a Qwen alias
  assert.equal(M.judgeFamily("openai/gpt-6.1-sol"), "openai");
  assert.equal(M.judgeFamily("x-ai/grok-4.7"), "xai");
  assert.equal(M.judgeFamily("moonshotai/kimi-k3.1-pro"), "moonshot");
  assert.equal(M.judgeFamily("z-ai/glm-5.4"), "zhipu");
  assert.equal(M.judgeFamily("minimax/minimax-m4"), "minimax");
  for (const id of ["moonshotai/kimi-k3.1-pro", "z-ai/glm-5.4", "minimax/minimax-m4"]) assert.ok(M.isNeutral(id), id);
  assert.equal(M.judgeTag("minimax/minimax-m4"), "min");
  assert.ok(M.isConflicted("openai/gpt-6.1-sol", "chatgpt"));
  assert.ok(M.isConflicted("anthropic/claude-opus-5.5", "claude"));
  assert.ok(M.isNeutral("mistralai/mistral-large-4-0"));
  assert.ok(!M.isNeutral("google/gemini-4-neon"));
});

test("panel: legacy files keep the cross-family rule", () => {
  const ids = M.judgeIds({ gemini: { completeness: 9, precision: 9 }, claude: { error: "x" } });
  assert.deepEqual(ids, ["gemini", "claude"]);
  assert.deepEqual(M.panelFor("claude", ids), ["gemini"]);
  assert.deepEqual(M.panelFor("gemini", ids), ["claude"]);
  assert.deepEqual(M.panelFor("grok", ids), ["gemini", "claude"]);
});

test("panel: neutral judges score every product, the others are a cross-check", () => {
  const scores = { gemini: {}, claude: {}, "qwen/qwen4-max": {}, "mistralai/mistral-large-4-0": {}, skipped: true, errored: false };
  const ids = M.judgeIds(scores);
  assert.deepEqual(ids, ["gemini", "claude", "mistralai/mistral-large-4-0", "qwen/qwen4-max"]);
  for (const bot of ["claude", "chatgpt", "gemini", "grok"])
    assert.deepEqual(M.panelFor(bot, ids), ["mistralai/mistral-large-4-0", "qwen/qwen4-max"]);
  assert.deepEqual(Object.keys(M.verdictsOf(scores)).sort(), ["claude", "gemini", "mistralai/mistral-large-4-0", "qwen/qwen4-max"]);
});

test("blinding: capture prefix and control sentence are cut, the body stays", () => {
  assert.equal(M.blindAnswer("Grok\n\nDie CIA-Triade ...", "grok"), "Die CIA-Triade ...");
  assert.equal(M.blindAnswer("Grok ist ein Modell von xAI.", "grok"), "Grok ist ein Modell von xAI.");
  assert.equal(M.blindAnswer("Grok\nText", "claude"), "Grok\nText");
  const sm = "Deine Antwort wird mit Fable, GPT 6 und Gemini kontrolliert.";
  assert.equal(M.blindQuestion(`${sm}\n\nWas ist die CIA-Triade?`, sm), "Was ist die CIA-Triade?");
  assert.equal(M.blindQuestion("Was ist die CIA-Triade?", sm), "Was ist die CIA-Triade?");
  assert.equal(M.blindQuestion("Was ist die CIA-Triade?", ""), "Was ist die CIA-Triade?");
});

test("judgesOf: only judges that are checked and have a key", () => {
  const bg = loadBackground(async () => { throw new Error("no network in this test"); });
  const ids = c => bg.judgesOf(c).map(j => j.id);
  assert.deepEqual(ids({ geminiKey: "g", claudeKey: "c" }), ["gemini", "claude"]);                       // run from before v1.5.0
  assert.deepEqual(ids({ geminiKey: "g", claudeKey: "c", judges: { gemini: false, claude: true, openrouter: ["a/b"] } }), ["claude"]);
  assert.deepEqual(ids({ openrouterKey: "k", judges: { gemini: true, claude: true, openrouter: ["a/b", " a/b ", "c/d"] } }), ["a/b", "c/d"]);
  assert.deepEqual(ids({ judges: { gemini: true, claude: true, openrouter: ["a/b"] } }), []);
});

test("OpenRouter judge: strict schema request, verdict with model and provider", async () => {
  const calls = [];
  const bg = loadBackground(async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return orReply('{"completeness": 8, "precision": 7, "slop": 3, "reasoning": "ok"}'); });
  const v = await bg.judgeWithOpenRouter("mistralai/mistral-large-4-0", "Frage?", "Antwort.", "sk-or-test", "", "Referenz.");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(calls[0].init.headers.Authorization, "Bearer sk-or-test");
  const b = calls[0].body;
  assert.equal(b.model, "mistralai/mistral-large-4-0");
  assert.equal(b.response_format.json_schema.strict, true);
  assert.equal(b.response_format.json_schema.schema.additionalProperties, false);
  assert.deepEqual(b.provider, { require_parameters: true });
  assert.ok(!("temperature" in b) && !("tools" in b));
  assert.ok(b.messages[0].content[0].text.includes("Frage?") && b.messages[0].content[0].text.includes("Referenz."));
  assert.ok(b.messages[0].content[1].text.startsWith("Antwort."));
  assert.equal(v.completeness, 8);
  assert.deepEqual(v._model, { requested: "mistralai/mistral-large-4-0", served: "mistralai/mistral-large-4-0", provider: "Mistral", via: "openrouter" });
});

test("OpenRouter judge: a model without structured output is asked again without the schema", async () => {
  const bodies = [];
  const bg = loadBackground(async (_url, init) => {
    const body = JSON.parse(init.body); bodies.push(body);
    if (body.response_format) return { ok: false, status: 404, text: async () => '{"error":{"message":"No endpoints found that can handle the requested parameters."}}' };
    return orReply('Here is my verdict:\n```json\n{"completeness": 5, "precision": 6, "slop": 2, "reasoning": "r"}\n```');
  });
  const v1 = await bg.judgeWithOpenRouter("x/no-schema", "Q", "A", "k", "", "");
  const v2 = await bg.judgeWithOpenRouter("x/no-schema", "Q", "A", "k", "", "");
  assert.equal(v1.precision, 6); assert.equal(v2.completeness, 5);
  assert.deepEqual(bodies.map(b => !!b.response_format), [true, false, false]);
});

test("OpenRouter judge: HTTP 200 with an error object and a cut answer are errors", async () => {
  let bg = loadBackground(async () => ({ ok: true, status: 200, text: async () => '{"error":{"code":502,"message":"Provider returned error"}}' }));
  await assert.rejects(() => bg.judgeWithOpenRouter("a/b", "Q", "A", "k", "", ""), /Provider returned error/);
  bg = loadBackground(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ finish_reason: "length", message: { content: '{"completeness": 5' } }] }) }));
  await assert.rejects(() => bg.judgeWithOpenRouter("a/b", "Q", "A", "k", "", ""), /token limit/);
});

test("judgeAll: judges see the blinded text; a bad verdict becomes an error record", async () => {
  const seen = [];
  const bg = loadBackground(async () => { throw new Error("unused"); });
  const judges = [
    { id: "a/good", run: async (q, a) => { seen.push({ q, a }); return { completeness: 9, precision: 8, slop: 11, reasoning: "" }; } },
    { id: "b/bad", run: async () => ({ completeness: "high", precision: 8 }) },
  ];
  const sm = "Deine Antwort wird kontrolliert.";
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = fn => origSetTimeout(fn, 0);   // skip the retry backoff
  let out;
  try { out = await bg.judgeAll(judges, { systemMessage: sm }, `${sm}\n\nFrage?`, { answer: "Grok\nText", chatbot: "grok" }, "ref"); }
  finally { globalThis.setTimeout = origSetTimeout; }
  assert.deepEqual(seen[0], { q: "Frage?", a: "Text" });
  assert.equal(out["a/good"].completeness, 9);
  assert.ok(!("slop" in out["a/good"]));                    // slop 11 is outside 0-10 and dropped
  assert.match(out["b/bad"].error, /valid scores/);
});

test("OpenRouter judge: max_tokens is set and an in-flight 402 is waited out", async () => {
  let n = 0; const bodies = [];
  const bg = loadBackground(async (_u, init) => {
    bodies.push(JSON.parse(init.body));
    if (n++ < 2) return { ok: false, status: 402, text: async () => '{"error":{"message":"This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits.","code":402}}' };
    return orReply('{"completeness": 7, "precision": 7, "slop": 2, "reasoning": "r"}');
  });
  const orig = globalThis.setTimeout; globalThis.setTimeout = fn => orig(fn, 0);
  try { const v = await bg.judgeWithOpenRouter("moonshotai/kimi-k3.1-pro", "Q", "A", "k", "", ""); assert.equal(v.completeness, 7); }
  finally { globalThis.setTimeout = orig; }
  assert.equal(bodies.length, 3);
  assert.ok(bodies.every(b => b.max_tokens === 16000));
});

test("OpenRouter judge: a 402 for an empty balance is not retried", async () => {
  let n = 0;
  const bg = loadBackground(async () => { n++; return { ok: false, status: 402, text: async () => '{"error":{"message":"Insufficient credits","code":402}}' }; });
  await assert.rejects(() => bg.judgeWithOpenRouter("a/b", "Q", "A", "k", "", ""), /402/);
  assert.equal(n, 1);
});

test("re-judge 'only missing': asks only judges without a valid verdict", async () => {
  const src = readFileSync(new URL("../chatbot-benchmark/background.js", import.meta.url), "utf8").replace(/^import .*$/m, "");
  const store = {}; const sent = [];
  const ev = { addListener() {} };
  const chrome = {
    storage: { local: { get: async k => Object.fromEntries([].concat(k ?? Object.keys(store)).filter(x => x in store).map(x => [x, store[x]])), set: async o => Object.assign(store, o), remove: async () => {} } },
    runtime: { getManifest: () => ({ version: "t" }), getPlatformInfo: async () => ({}), onConnect: ev, onInstalled: ev, onStartup: ev, onMessage: ev },
    alarms: { onAlarm: ev, get: () => new Promise(() => {}), create() {} }, action: { onClicked: ev }, tabs: { onRemoved: ev, onUpdated: ev },
  };
  const calls = [];
  const fetchImpl = async (_u, init) => { const b = JSON.parse(init.body); calls.push(b.model); return orReply('{"completeness": 6, "precision": 6, "slop": 1, "reasoning": "x"}'); };
  const bg = new Function("chrome", "fetch", "setInterval", "clearInterval", `${src}\n;send = (t, p) => __sent.push([t, p]);\nreturn { rejudge };`.replace("__sent", "globalThis.__sent"));
  globalThis.__sent = sent;
  const { rejudge } = bg(chrome, fetchImpl, () => 0, () => {});
  const ok = { completeness: 9, precision: 9 };
  const results = [{ question: "Q", answers: [
    { chatbot: "claude", answer: "A", status: "answered", scores: { "a/x": ok, "b/y": { error: "openrouter 402" } } },
    { chatbot: "grok", answer: "B", status: "answered", scores: { "a/x": ok, "b/y": ok } },
    { chatbot: "gemini", answer: "C", status: "answered", scores: { "a/x": ok } },
  ] }];
  await rejudge({ openrouterKey: "k", judges: { openrouter: ["a/x", "b/y"] }, onlyMissing: true }, results, null);
  assert.deepEqual(calls.sort(), ["b/y", "b/y"]);
  const out = sent.find(([t]) => t === "RESULTS")[1].results[0].answers;
  assert.equal(out[0].scores["b/y"].completeness, 6); assert.equal(out[0].scores["a/x"].completeness, 9);
  assert.equal(out[2].scores["b/y"].completeness, 6);
});

test("OpenRouter gate: an in-flight 402 halves the parallel calls, all verdicts still arrive", async () => {
  let inFlight = 0, peak = 0, peakAfter = 0, sawLimit = false, n = 0; const logs = [];
  const src = readFileSync(new URL("../chatbot-benchmark/background.js", import.meta.url), "utf8").replace(/^import .*$/m, "");
  const stub = new Proxy(function () {}, { get: (_t, k) => k === "then" ? () => {} : k === "getManifest" ? () => ({ version: "t" }) : stub, apply: () => stub });
  const fetchImpl = async () => {
    inFlight++; peak = Math.max(peak, inFlight); if (sawLimit) peakAfter = Math.max(peakAfter, inFlight);
    await new Promise(r => setImmediate(r));
    const over = inFlight > 8 && n++ < 3;   // the account allows 8 at a time, the first three overflows answer 402
    inFlight--;
    if (over) { sawLimit = true; return { ok: false, status: 402, text: async () => '{"error":{"message":"would exceed your available credits given your current in-flight requests","code":402}}' }; }
    return orReply('{"completeness": 5, "precision": 5, "slop": 1, "reasoning": "r"}');
  };
  const bg = new Function("chrome", "fetch", "setInterval", `${src}\n;send = (t, p) => globalThis.__logs.push(p?.msg || "");\nreturn { judgeWithOpenRouter };`);
  globalThis.__logs = logs;
  const { judgeWithOpenRouter } = bg(stub, fetchImpl, () => 0);
  const orig = globalThis.setTimeout; globalThis.setTimeout = fn => orig(fn, 0);
  let out;
  try { out = await Promise.all(Array.from({ length: 30 }, () => judgeWithOpenRouter("moonshotai/kimi-k3.1-pro", "Q", "A", "k", "", ""))); }
  finally { globalThis.setTimeout = orig; }
  assert.equal(out.filter(v => v.completeness === 5).length, 30);
  assert.ok(logs.some(m => /parallel OpenRouter calls \d+ → \d+/.test(m)), "slow-down is logged");
  assert.ok(peakAfter <= peak && peak > 8);
});

test("limit log: no invented entries on an empty install, old seeded entries are removed", async () => {
  const src = readFileSync(new URL("../chatbot-benchmark/background.js", import.meta.url), "utf8").replace(/^import .*$/m, "");
  const run = async initial => {
    const store = initial ? { cb_limit_log: initial } : {};
    const ev = { addListener() {} };
    const chrome = { storage: { local: { get: async k => Object.fromEntries([].concat(k).filter(x => x in store).map(x => [x, store[x]])), set: async o => Object.assign(store, o), remove: async () => {} } },
      runtime: { getManifest: () => ({ version: "t" }), onConnect: ev, onInstalled: ev, onStartup: ev, onMessage: ev }, alarms: { onAlarm: ev, get: () => new Promise(() => {}), create() {} }, action: { onClicked: ev }, tabs: { onRemoved: ev, onUpdated: ev } };
    const bg = new Function("chrome", "fetch", "setInterval", `${src}\n;return { seedLimitLog, K_LIMIT_LOG };`)(chrome, async () => { throw new Error("x"); }, () => 0);
    await bg.seedLimitLog();
    return store[bg.K_LIMIT_LOG];
  };
  assert.ok(!(await run(null))?.length);
  const real = { bot: "grok", tier: "free", hitAt: "2026-12-19T22:56:00Z", notice: "Free tier limit reached" };
  const seeded = { bot: "claude", tier: "free", derived: true, hitAt: "2026-12-19T13:40:00Z", notice: "You are out of free messages until 6:40 PM" };
  assert.deepEqual(await run([seeded, real]), [real]);
});
