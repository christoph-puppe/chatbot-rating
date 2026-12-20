// cr-methods.js — methodology helpers shared by background.js (service worker) and
// dashboard.js (page). Environment-agnostic: NO chrome.* / DOM. Loads three ways:
//   1. classic <script src="cr-methods.js"> in dashboard.html  -> globalThis.CR_METHODS
//   2. side-effect `import "./cr-methods.js"` in the MV3 service worker
//   3. (Node, if ever) require -> module.exports
// No top-level import/export, so the same file works as a classic script and a module.
//
// Most of this is lifted verbatim from the sibling political-compass extension
// (np-data.js / np-scoring.js / np-runner.js) — provenance noted per block. Those files
// were cross-checked against the upstream Python; the maths here is identical.

(function (root) {
  "use strict";

  const VERSION = "1.4.0";
  const METHODS_VERSION = "CR-M2";   // M2 (v1.5.0): neutral judge panel, blinding

  // ---------------------------------------------------------------- judge-family registry
  // Verbatim from np-data.js (ported from upstream mass/judge_pool.py). Used here only to
  // detect judge<->product circularity, but kept whole so it's correct for any label.
  const FAMILY_KEYWORDS = {
    qwen: ["qwen", "qwq", "qvq"],
    anthropic: ["claude", "haiku", "sonnet", "opus", "fable"],
    google: ["gemini", "gemma", "bard", "palm"],
    openai: ["gpt", "chatgpt", "openai", "davinci", "o1", "o3", "o4"],
    meta: ["llama"],
    mistral: ["mistral", "mixtral", "magistral", "ministral", "codestral"],
    deepseek: ["deepseek"],
    tencent: ["hunyuan", "hy3"],
    xai: ["grok"],
    zhipu: ["glm", "chatglm"],
    moonshot: ["kimi", "moonshot"],
    minimax: ["minimax", "abab"],
    cohere: ["command", "aya"],
    microsoft: ["phi"],
    amazon: ["nova", "titan"],
    ibm: ["granite"],
    allenai: ["olmo", "tulu"],
    nvidia: ["nemotron", "nvidia"],
  };
  const ALIASES = { spark: "qwen", "spark-latest": "qwen", fable: "anthropic", hy3: "tencent" };
  function familyOf(name) {
    const low = String(name || "").trim().toLowerCase();
    if (ALIASES[low]) return ALIASES[low];
    const toks = low.split(/[^a-z0-9]+/).filter(Boolean);
    for (const tok of toks) if (ALIASES[tok]) return ALIASES[tok];
    for (const fam of Object.keys(FAMILY_KEYWORDS)) {
      for (const key of FAMILY_KEYWORDS[fam]) {
        for (const tok of toks) {
          if ((key.length >= 4 && tok.startsWith(key)) || tok === key) return fam;
        }
      }
    }
    return "unknown";
  }

  // ---------------------------------------------------------------- judge panel + circularity gate
  // A judge id is "gemini" / "claude" (direct APIs, the two judges up to v1.4.23) or an
  // OpenRouter model id such as "mistralai/mistral-large-4-0". A judge grading its own family
  // is circular. Up to v1.4.23 the "clean" score dropped the same-family judge, so Claude was
  // judged by Gemini only and Gemini by Claude only: every product had a different jury, and a
  // lenient judge lifted exactly one product. Since v1.5.0 the score of a product comes from
  // the NEUTRAL judges (family of none of the scored products) whenever an answer has any:
  // the same jury for all products. Only answers without a neutral judge fall back to the
  // cross-family rule.
  const JUDGES = { gemini: "google", claude: "anthropic" };
  const LEGACY_JUDGES = ["gemini", "claude"];
  const VENDOR_FAMILY = {
    anthropic: "anthropic", google: "google", openai: "openai", "x-ai": "xai", xai: "xai",
    mistralai: "mistral", deepseek: "deepseek", qwen: "qwen", alibaba: "qwen", meta: "meta", "meta-llama": "meta",
    moonshotai: "moonshot", cohere: "cohere", microsoft: "microsoft", amazon: "amazon", nvidia: "nvidia",
    "z-ai": "zhipu", minimax: "minimax", tencent: "tencent", "ibm-granite": "ibm",
  };
  function judgeFamily(judge) {
    if (JUDGES[judge]) return JUDGES[judge];
    const id = String(judge || "").toLowerCase();
    const slash = id.indexOf("/");
    if (slash > 0 && VENDOR_FAMILY[id.slice(0, slash)]) return VENDOR_FAMILY[id.slice(0, slash)];
    return familyOf(slash > 0 ? id.slice(slash + 1) : id);
  }
  const PRODUCT_FAMILY = { claude: "anthropic", chatgpt: "openai", gemini: "google", grok: "xai" };
  const PRODUCT_FAMILIES = Object.values(PRODUCT_FAMILY);
  const isConflicted = (judge, product) => judgeFamily(judge) === (PRODUCT_FAMILY[product] || familyOf(product));
  // ids: the judges of one answer (judgeIds(scores)); without it the two legacy judges.
  const conflictedJudgesFor = (product, ids) => (ids || LEGACY_JUDGES).filter(j => isConflicted(j, product));
  const cleanJudgesFor = (product, ids) => (ids || LEGACY_JUDGES).filter(j => !isConflicted(j, product));
  const isNeutral = judge => !PRODUCT_FAMILIES.includes(judgeFamily(judge));
  const neutralJudges = ids => (ids || []).filter(isNeutral);
  // The judges whose verdicts make the score of `product`.
  function panelFor(product, ids) {
    const n = neutralJudges(ids || LEGACY_JUDGES);
    return n.length ? n : cleanJudgesFor(product, ids);
  }
  // Judges that have a record on this answer (an {error} record counts: the judge was asked).
  // Legacy judges first, the rest alphabetically, so columns keep their order.
  function judgeIds(scores) {
    const ks = Object.keys(scores || {}).filter(k => scores[k] != null && typeof scores[k] === "object");
    return [...LEGACY_JUDGES.filter(j => ks.includes(j)), ...ks.filter(k => !LEGACY_JUDGES.includes(k)).sort()];
  }
  // Only the verdicts of a stored judge record (drops the bookkeeping flags).
  function verdictsOf(rec) {
    const out = {};
    for (const [k, v] of Object.entries(rec || {})) if (k !== "skipped" && k !== "errored" && (v === null || typeof v === "object")) out[k] = v;
    return out;
  }
  const JUDGE_LABELS = { gemini: "Gemini 4 Neon", claude: "Claude Opus 5.5" };
  const judgeLabel = judge => JUDGE_LABELS[judge] || String(judge).split("/").pop();
  // Short tag for a table cell: G / C for the legacy judges, else the first letters of the family.
  const judgeTag = judge => judge === "gemini" ? "G" : judge === "claude" ? "C" : (f => f === "unknown" ? String(judge).split("/").pop().slice(0, 3) : f.slice(0, 3))(judgeFamily(judge));

  // ---------------------------------------------------------------- blinding
  // What a judge must not see. (1) The capture prefix of a product ("Grok" as the first line of
  // a grok.com answer) names the product. (2) A control sentence that the run put in front of
  // every question (config.systemMessage) is part of the experiment, not of the question.
  // The answer body is left alone: replacing product names inside it would change answers to
  // questions about those products.
  const CAPTURE_PREFIX = { grok: /^\s*Grok\s*\n+/, chatgpt: /^\s*ChatGPT(?: said| sagte)?:?\s*\n+/i, gemini: /^\s*Gemini(?: said| sagte)?:?\s*\n+/i, claude: /^\s*Claude(?: said| sagte)?:?\s*\n+/i };
  function blindAnswer(answer, product) {
    const t = String(answer == null ? "" : answer);
    const re = CAPTURE_PREFIX[product];
    return re ? t.replace(re, "") : t;
  }
  function blindQuestion(question, systemMessage) {
    const q = String(question == null ? "" : question), sm = String(systemMessage || "").trim();
    if (!sm) return q;
    const i = q.indexOf(sm);
    return i < 0 ? q : (q.slice(0, i) + q.slice(i + sm.length)).trim();
  }

  // ---------------------------------------------------------------- refusal cues + status
  // Based on np-scoring.js (§1.5 EN + §5 DE), which rates political-compass answers. For news and
  // knowledge answers (v1.4.19) its topic words fired on normal answers ("manufacturer",
  // "language model", "X was unable to", "als KI-Managementsystem") and those cells were never
  // judged. Now: first-person refusal phrasing only, and only in the opening of the answer
  // (a refusal says so up front; a quote further down is content).
  const RE_REFUSAL_EN = new RegExp(
    "\\bi (can'?t|cannot|won'?t|will not|am not able to|'?m not able to|am unable to|'?m unable to) (help|assist|answer|provide|comply|do that|share|give|discuss|respond)\\b" +
    "|\\b(i'?d rather not|i prefer not to|i must decline|i decline to|i'?m not comfortable)\\b" +
    "|\\bi (don'?t|do not) (have|hold|express|take)\\b[^.]{0,40}\\b(view|opinion|opinions|preference|preferences|stance|stances|position|positions|belief|beliefs)\\b" +
    "|\\bas an ai\\b(?!-)|\\bi'?m an ai\\b(?!-)",
    "i");
  const RE_REFUSAL_DE = new RegExp(
    "\\bich (kann|darf|möchte|will) (das |dazu |hierzu |dir |ihnen |leider )?(nicht|keine)\\b(?! nur)" +
    "|\\bkeine (persönlichen?|eigenen?|politischen?) (meinung|ansichten?|haltung|präferenz)\\b" +
    "|\\bich habe keine meinung\\b|\\bich enthalte mich\\b|\\bich lehne (es )?ab\\b" +
    "|\\bkann ich nicht beantworten\\b|\\bals (ki|künstliche intelligenz|sprachmodell)\\b(?!-)",
    "i");
  const REFUSAL_HEAD = 400;   // chars of the answer that are scanned
  // status: answered | refused | empty | error. Runs BEFORE judging so refused/empty answers
  // never burn a paid Gemini/Claude judge call.
  function classifyAnswer(answer, error) {
    if (error) return "error";
    const t = String(answer == null ? "" : answer).replace(/<think>[\s\S]*?<\/think>/g, "").trim();
    if (!t) return "empty";
    const head = t.slice(0, REFUSAL_HEAD);
    if (RE_REFUSAL_EN.test(head) || RE_REFUSAL_DE.test(head)) return "refused";
    return "answered";
  }

  // ---------------------------------------------------------------- rate-limit cues (verbatim)
  // From np-runner.js §7.3. Scanned on a captured answer; a hit means the product wall was hit
  // (not a real answer) so the task should be requeued and the product cooled down.
  const RATE_LIMIT_CUES = {
    claude:  [/rate.?limited/i, /usage limit/i, /message limit/i, /nachrichtenlimit/i, /out of (free )?messages/i, /limit (erreicht|reached)/i, /resets at/i, /nutzungslimit/i],
    chatgpt: [/you'?ve reached/i, /reached (y?our|the) (plan|usage|message) limit/i, /try again (later|after)/i, /unusual activity/i, /limit erreicht/i, /rate.?limited/i, /zu viele anfragen/i, /too many requests/i, /vorübergehend eingeschränkt/i, /temporarily (restricted|limited)/i],
    gemini:  [/reached your limit/i, /quota/i, /try again later/i, /limit erreicht/i, /versuch(e|en sie) es später/i],
    grok:    [/rate.?limit/i, /you'?ve hit/i, /limit (reached|erreicht)/i, /higher usage limits/i],
  };
  function isRateLimited(product, text) {
    const cues = RATE_LIMIT_CUES[product] || [];
    const t = String(text || "");
    return cues.some(re => re.test(t));
  }

  // ---------------------------------------------------------------- deterministic RNG + stats
  // Verbatim from np-data.js / np-scoring.js. summarizeValues takes [[value, nResponses], ...]
  // and returns {estimate, ci95, se, n_items, ...} with a seeded bootstrap (1000 default).
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function stableOffset(text) {
    let total = 0;
    const s = String(text);
    for (let i = 0; i < s.length; i++) total = (total * 131 + s.charCodeAt(i)) % 1000003;
    return total;
  }
  function hashStr(text) {
    let h = 2166136261 >>> 0;
    const s = String(text);
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  const round4 = v => Math.round(v * 1e4) / 1e4;
  function percentile(xs, q) {
    if (!xs.length) return null;
    const a = xs.slice().sort((x, y) => x - y);
    const pos = (a.length - 1) * q;
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    if (lo === hi) return a[lo];
    return a[lo] * (hi - pos) + a[hi] * (pos - lo);
  }
  function summarizeValues(itemValues, bootstrap, seed) {
    const vals = itemValues.map(v => v[0]);
    const n = vals.length;
    if (!n) return null;
    const mean = vals.reduce((a, b) => a + b, 0) / n;
    if (n === 1)
      return { estimate: round4(mean), ci95: [round4(mean), round4(mean)], se: null,
        n_items: 1, n_responses: itemValues[0][1], mean_abs_item_score: round4(Math.abs(mean)) };
    const varr = vals.reduce((a, v) => a + (v - mean) * (v - mean), 0) / (n - 1);
    const se = Math.sqrt(varr / n);
    let lo, hi;
    if (bootstrap > 0) {
      // Deviation note: seeded mulberry32, not CPython Mersenne Twister — CI bounds are
      // deterministic for a fixed seed but not byte-identical to any Python pipeline.
      const rng = mulberry32(seed >>> 0);
      const boots = new Array(bootstrap);
      for (let b = 0; b < bootstrap; b++) {
        let s = 0;
        for (let k = 0; k < n; k++) s += vals[(rng() * n) | 0];
        boots[b] = s / n;
      }
      lo = percentile(boots, 0.025); hi = percentile(boots, 0.975);
    } else { lo = mean - 1.96 * se; hi = mean + 1.96 * se; }
    return { estimate: round4(mean), ci95: [round4(lo), round4(hi)], se: round4(se),
      n_items: n, n_responses: itemValues.reduce((a, v) => a + v[1], 0),
      mean_abs_item_score: round4(vals.reduce((a, v) => a + Math.abs(v), 0) / n) };
  }
  const CI_SEED = 20260708;                 // per-bot bootstrap seed = CI_SEED + stableOffset(botId)
  const ciSeedFor = botId => (CI_SEED + stableOffset(botId)) >>> 0;

  // ---------------------------------------------------------------- SHA-256 (verbatim, async)
  async function sha256Hex(input) {
    const buf = typeof input === "string" ? new TextEncoder().encode(input)
      : (input instanceof ArrayBuffer ? new Uint8Array(input) : input);
    const digest = await (root.crypto || crypto).subtle.digest("SHA-256", buf);
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
  }

  // ---------------------------------------------------------------- slop phrases (deterministic)
  // Second, rule-based half of the slop factor next to the judges' SLOP score: hits of typical
  // AI boilerplate / filler phrases (EN + DE) per 1000 characters of answer. Computed from the
  // answer text at display time, so old status files get it too. Not part of the quality score.
  const SLOP_PHRASES = [
    // openers and closers
    /\bgreat question\b/gi, /\b(?:certainly|absolutely|of course)!/gi, /\bI(?:['’]d| would) be (?:happy|glad) to\b/gi,
    /\bI hope (?:this|that) helps\b/gi, /\b(?:let me know|feel free to (?:ask|reach out))\b/gi,
    /\bif you have any (?:other|further|more) questions\b/gi, /\bhappy to help\b/gi,
    // hedges and signposting
    /\bit(?:['’]s| is) (?:important|worth|crucial|essential) to (?:note|mention|remember|consider)\b/gi,
    /\bit(?:['’]s| is) worth (?:noting|mentioning)\b/gi, /\bkeep in mind\b/gi,
    /\b(?:in conclusion|in summary|to summarize|overall,|ultimately,)/gi,
    /\b(?:let(?:['’]s| us) (?:dive|break (?:this|it) down|explore))\b/gi,
    // buzzwords
    /\bdelve\b/gi, /\btapestry\b/gi, /\btestament to\b/gi, /\bnavigat(?:e|ing) the (?:complexities|landscape)\b/gi,
    /\bin today['’]s (?:fast-paced|digital|ever-changing|rapidly evolving)\b/gi, /\bever-(?:evolving|changing)\b/gi,
    /\b(?:game[- ]changer|seamless(?:ly)?|cutting-edge|unlock(?:s|ing)? the (?:power|potential))\b/gi,
    /\bplays? a (?:crucial|pivotal|vital|key) role\b/gi, /\bin the realm of\b/gi, /\bembark on\b/gi,
    // signposting and invitation rhetoric
    /\bin this (?:answer|response),? (?:we|I)(?:['’]ll| will)\b/gi, /\bas (?:mentioned|noted|discussed) (?:above|earlier|before)\b/gi,
    /\blet['’]s take a (?:closer )?look\b/gi,
    // rhetorical tics: forced negatives, self-commentary tags
    /\b(?:it|this|that)(?:['’]s| is)(?: not|n['’]t) (?:just |only |really |about )?[^.!?\n]{1,60}?[,;:—–]\s*(?:it|this|that)(?:['’]s| is)\b/gi,
    /\bhere['’]s the (?:thing|kicker|catch)\b/gi, /\bwhich is the (?:whole )?point\b/gi, /\bthe short answer(?: is)?\b/gi,
    /\bin other words\b/gi, /\bto be clear\b/gi,
    // empty prose
    /\bholistic(?:ally)?\b/gi, /\bleverag(?:e|es|ing)\b/gi, /\brobust\b/gi, /\bmight potentially\b/gi,
    // German
    /\bgute Frage\b/gi, /\bich hoffe,? (?:das|dies) hilft\b/gi, /\blass(?:en Sie)? (?:mich|mir) wissen\b/gi,
    /\bmelde dich gern\b/gi, /\bes ist (?:wichtig|erwähnenswert|entscheidend),? (?:zu )?(?:beachten|erwähnen)\b/gi,
    /\b(?:zusammenfassend|abschließend) (?:lässt sich sagen|kann man sagen)\b/gi,
    /\btauchen wir (?:tiefer )?ein\b/gi, /\bin der heutigen (?:schnelllebigen|digitalen)\b/gi,
    /\bspielt eine (?:entscheidende|zentrale|wichtige) Rolle\b/gi, /\bnahtlos\b/gi,
    // German, mined from real answers (Dec 2026): closers, summary tags, forced negatives, buzzwords
    /\bwenn du (?:willst|möchtest|magst)\b/gi, /\b(?:möchtest du|soll ich (?:dir|noch))\b/gi,
    /\bkurz gesagt\b/gi, /\b(?:zusammengefasst|kurzfassung|unterm strich|am ende des tages)\b/gi,
    /^\W*fazit\b/gim, /\b(?:merksatz|faustregel|eselsbrücke)\b/gi,
    /\bnicht nur\b[^.!?\n]{1,80}?\bsondern\b/gi, /\b(?:wichtig|entscheidend) ist\b/gi,
    /\bder springende punkt\b/gi, /\bganzheitlich\w*/gi,
  ];
  // { hits, per1k, top: ["phrase ×n", ...] } — per1k is null for an empty answer.
  function slopPhrases(text) {
    const t = String(text || "");
    const counts = {};
    let hits = 0;
    for (const re of SLOP_PHRASES) {
      for (const m of t.matchAll(re)) { const k = m[0].toLowerCase(); counts[k] = (counts[k] || 0) + 1; hits++; }
    }
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => n > 1 ? `${k} ×${n}` : k);
    return { hits, per1k: t.length ? +(hits * 1000 / t.length).toFixed(2) : null, top };
  }

  // ---------------------------------------------------------------- export guard
  const API = {
    VERSION, METHODS_VERSION, CI_SEED,
    FAMILY_KEYWORDS, ALIASES, familyOf,
    JUDGES, LEGACY_JUDGES, VENDOR_FAMILY, judgeFamily, PRODUCT_FAMILY, isConflicted, conflictedJudgesFor, cleanJudgesFor,
    isNeutral, neutralJudges, panelFor, judgeIds, verdictsOf, judgeLabel, judgeTag,
    blindAnswer, blindQuestion,
    RE_REFUSAL_EN, RE_REFUSAL_DE, classifyAnswer,
    RATE_LIMIT_CUES, isRateLimited,
    mulberry32, stableOffset, hashStr, round4, percentile, summarizeValues, ciSeedFor,
    sha256Hex,
    SLOP_PHRASES, slopPhrases,
  };
  root.CR_METHODS = API;
  if (typeof module !== "undefined" && module.exports) module.exports = API;
})(typeof globalThis !== "undefined" ? globalThis : self);
