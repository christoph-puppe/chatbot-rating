// compare.js: compares several benchmark runs (status files or run bundles) per chatbot.
// Standalone page; works as an extension page (compare.html) and opened from disk.
// Scores are the judges' clean cross-family scores; manual ratings from the dashboard are not used.
"use strict";

const M = globalThis.CR_METHODS;
const BOTS = ["claude", "chatgpt", "gemini", "grok"];
const LABEL = { claude: "Claude", chatgpt: "ChatGPT", gemini: "Gemini", grok: "Grok" };
const RUN_LABEL = { default: "Lauf 1 · Default", max: "Lauf 2 · Max im Tarif", sysprompt: "Lauf 3 · Default + Systemprompt" };
const SUMMARY_MODEL = "claude-opus-5-5";
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const mean = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
const median = xs => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b), m = s.length / 2; return s.length % 2 ? s[Math.floor(m)] : (s[m - 1] + s[m]) / 2; };
const statusOf = a => a && (a.status || (a.error ? "error" : (!a.answer ? "empty" : "answered")));
const avgScore = s => (s && !s.error && typeof s.completeness === "number" && typeof s.precision === "number") ? (s.completeness + s.precision) / 2 : null;
const log = msg => { $("log").textContent += msg + "\n"; };

let runs = [];          // normalized runs
let lastSummary = null; // { text, model, at }

// ---------------------------------------------------------------- loading
// A normalized run: { file, key, label, pc, questionSet, judges:Set, answers: Map(question -> {bot -> [answer]}) }
function normalize(file, j) {
  let pc = {}, questionSet = null, systemMessage = "", pairs = [];
  if (j.kind === "chatbot-bench-status" || (j.run && j.askMap)) {
    const cfg = j.run?.config || {};
    pc = cfg.productConfig || {}; questionSet = cfg.questionSetName || null; systemMessage = cfg.systemMessage || "";
    const qs = j.run?.questions || [];
    for (const [k, a] of Object.entries(j.askMap || {})) {
      const [qi, bot] = k.split(":");
      const q = qs[+qi]; if (!q) continue;
      pairs.push({ question: q.question, bot, a: { ...a, scores: j.judgeMap?.[k] || {} } });
    }
  } else if (Array.isArray(j.results)) {
    const man = j.manifest || {};
    pc = man.productConfig || {}; questionSet = man.questionSetName || null; systemMessage = man.prompts?.system || "";
    for (const r of j.results) if (r) for (const a of r.answers || []) pairs.push({ question: r.question, bot: a.chatbot, a });
  } else throw new Error("weder Status-Datei noch Run-Bundle");
  const strip = q => {
    let t = String(q || "").trim();
    if (systemMessage && t.startsWith(systemMessage)) t = t.slice(systemMessage.length).trim();
    return t;
  };
  const answers = new Map(), judges = new Set();
  for (const { question, bot, a } of pairs) {
    if (!BOTS.includes(bot)) continue;
    const q = strip(question);
    if (!answers.has(q)) answers.set(q, {});
    (answers.get(q)[bot] ||= []).push(a);
    for (const jn of ["gemini", "claude"]) { const m = a.scores?.[jn]?._model; if (m) judges.add(m.served || m.requested); }
  }
  const any = pc.claude || Object.values(pc)[0] || {};
  return { file, key: any.run || "", label: RUN_LABEL[any.run] || file.replace(/\.json$/, ""), pc, questionSet, judges, answers };
}

// One (question, bot) cell: mean clean score over answered reps, plus time and length.
function cell(run, q, bot) {
  const as = run.answers.get(q)?.[bot] || [];
  const clean = M.cleanJudgesFor(bot);
  const scored = as.filter(a => statusOf(a) === "answered").map(a => ({ a, v: mean(clean.map(j => avgScore(a.scores?.[j])).filter(x => x !== null)) })).filter(x => x.v !== null);
  if (!scored.length) return null;
  return { score: mean(scored.map(x => x.v)), ms: mean(scored.map(x => x.a.durationMs).filter(Number.isFinite)), len: mean(scored.map(x => (x.a.answer || "").length)), answer: scored[0].a.answer || "" };
}

const modelLabel = m => {
  if (!m || typeof m !== "object" || m.error) return null;
  return [m.model || m.mode, m.thinkingMode && `thinking ${m.thinkingMode}`, m.effort && `effort ${m.effort}`].filter(Boolean).join(", ") || null;
};
function reported(run, bot) {
  const c = {};
  for (const per of run.answers.values()) for (const a of per[bot] || []) { const l = modelLabel(a.model); if (l) c[l] = (c[l] || 0) + 1; }
  return Object.entries(c).sort((a, b) => b[1] - a[1]);
}

$("files").addEventListener("change", async e => {
  $("log").textContent = ""; runs = []; lastSummary = null; $("summary").innerHTML = "";
  for (const f of e.target.files) {
    try { runs.push(normalize(f.name, JSON.parse(await f.text()))); }
    catch (err) { log(`${f.name}: nicht lesbar (${err.message})`); }
  }
  $("ref").innerHTML = runs.map((r, i) => `<option value="${i}">${esc(r.label)}</option>`).join("");
  const def = runs.findIndex(r => r.key === "default");
  $("ref").value = String(def >= 0 ? def : 0);
  $("runs").innerHTML = runs.map(r => `<div class="run-chip"><b>${esc(r.label)}</b> · ${esc(r.file)} · ${r.answers.size} Fragen</div>`).join("");
  if (runs.length < 2) { log("Mindestens zwei Läufe laden."); $("out").classList.add("hidden"); return; }
  render();
});
$("ref").addEventListener("change", render);
$("jump").addEventListener("change", render);

// ---------------------------------------------------------------- analysis
function analyse() {
  const ref = runs[+$("ref").value] || runs[0];
  const others = runs.filter(r => r !== ref);
  const per = {};
  for (const bot of BOTS) {
    const allQ = new Set(runs.flatMap(r => [...r.answers.keys()].filter(q => r.answers.get(q)[bot])));
    const common = [...allQ].filter(q => runs.every(r => cell(r, q, bot)));
    const byRun = runs.map(r => {
      const cells = common.map(q => cell(r, q, bot));
      const scores = cells.map(c => c.score);
      const sum = scores.length ? M.summarizeValues(scores.map(v => [v, 1]), 1000, M.ciSeedFor(bot)) : null;
      let delta = null;
      if (r !== ref && common.length) {
        const diffs = common.map(q => cell(r, q, bot).score - cell(ref, q, bot).score);
        delta = M.summarizeValues(diffs.map(v => [v, 1]), 1000, M.ciSeedFor(bot + r.file));
      }
      return { run: r, mean: sum?.estimate ?? null, ci: sum?.ci95 ?? null, delta,
        ms: median(cells.map(c => c.ms).filter(Number.isFinite)), len: median(cells.map(c => c.len)) };
    });
    per[bot] = { common, excluded: allQ.size - common.length, byRun };
  }
  return { ref, others, per };
}

function checks() {
  const out = [];
  const sets = new Set(runs.map(r => r.questionSet || "?"));
  if (sets.size > 1) out.push(`Die Läufe nennen verschiedene Fragenkataloge: ${[...sets].map(esc).join(", ")}.`);
  const js = runs.map(r => [...r.judges].sort().join(" + ") || "?");
  if (new Set(js).size > 1) out.push(`Die Judges unterscheiden sich: ${runs.map((r, i) => `${esc(r.label)}: ${esc(js[i])}`).join("; ")}. Die Scores sind dann nur eingeschränkt vergleichbar.`);
  for (const bot of BOTS) {
    const plans = new Set(runs.map(r => (r.pc[bot]?.plan || "?").trim().toLowerCase()));
    if (plans.size > 1) out.push(`${LABEL[bot]} lief in verschiedenen Tarifen: ${[...plans].map(esc).join(", ")}.`);
  }
  const keys = runs.map(r => r.key).filter(Boolean);
  if (new Set(keys).size < keys.length) out.push("Zwei geladene Dateien tragen dieselbe Lauf-Angabe. Vermutlich sind es Sitzungen desselben Laufs.");
  if (runs.some(r => !r.key)) out.push("Mindestens eine Datei hat keine Lauf-Angabe im Pre-flight (vor v1.3.8 exportiert).");
  return out;
}

const f2 = v => v == null ? "–" : v.toFixed(2);
const sign = v => v == null ? "–" : (v > 0 ? "+" : "") + v.toFixed(2);

function render() {
  if (runs.length < 2) return;
  $("out").classList.remove("hidden");
  const A = analyse();
  const warn = checks();
  $("checks").innerHTML = warn.length ? warn.map(w => `<div class="warn">${w}</div>`).join("") : `<p>Fragenkatalog, Judges und Tarife stimmen in allen geladenen Läufen überein.</p>`;

  // setup
  $("setup").innerHTML = `<table><thead><tr><th>Chatbot</th>${runs.map(r => `<th>${esc(r.label)}</th>`).join("")}</tr></thead><tbody>${
    BOTS.map(bot => `<tr><td class="bot">${LABEL[bot]}</td>${runs.map(r => {
      const p = r.pc[bot] || {};
      const rep = reported(r, bot).map(([l, n]) => `${esc(l)} <span class="small">${n}×</span>`).join("<br>");
      return `<td>${esc([p.plan, p.modelLabel, p.level].filter(Boolean).join(" · ") || "?")}${rep ? `<div class="small" style="margin-top:4px">gemeldet: ${rep}</div>` : ""}</td>`;
    }).join("")}</tr>`).join("")}</tbody></table>${
    runs.some(r => r.pc.claude?.customInstructions) ? runs.filter(r => r.pc.claude?.customInstructions).map(r => `<p class="small" style="margin-top:8px">${esc(r.label)}, Custom Instructions: „${esc(r.pc.claude.customInstructions)}“</p>`).join("") : ""}`;

  // scores
  $("scores").innerHTML = `<table><thead><tr><th>Chatbot</th><th>gemeinsame Fragen</th>${runs.map(r => `<th>${esc(r.label)}${r === A.ref ? " · Bezug" : ""}</th>`).join("")}</tr></thead><tbody>${
    BOTS.map(bot => { const p = A.per[bot]; return `<tr><td class="bot">${LABEL[bot]}</td><td><span class="num">${p.common.length}</span>${p.excluded ? ` <span class="small">${p.excluded} ausgeschlossen</span>` : ""}</td>${
      p.byRun.map(x => {
        if (x.mean == null) return `<td>–</td>`;
        const d = x.delta, cls = d && d.ci95 && (d.ci95[0] > 0 ? "up" : d.ci95[1] < 0 ? "down" : "");
        return `<td><span class="num">${f2(x.mean)}</span> <span class="ci">[${f2(x.ci?.[0])}–${f2(x.ci?.[1])}]</span>${d ? `<div class="${cls || "small"}">Δ ${sign(d.estimate)} <span class="ci">[${sign(d.ci95[0])}, ${sign(d.ci95[1])}]</span></div>` : ""}</td>`;
      }).join("")}</tr>`; }).join("")}</tbody></table>`;

  // time and length
  $("cost").innerHTML = `<table><thead><tr><th>Chatbot</th>${runs.map(r => `<th>${esc(r.label)}</th>`).join("")}</tr></thead><tbody>${
    BOTS.map(bot => `<tr><td class="bot">${LABEL[bot]}</td>${A.per[bot].byRun.map(x => `<td><span class="num">${x.ms != null ? (x.ms / 1000).toFixed(1) + " s" : "–"}</span> <span class="small">${x.len != null ? Math.round(x.len).toLocaleString("de-DE") + " Zeichen" : ""}</span></td>`).join("")}</tr>`).join("")}</tbody></table>`;

  // jumps
  const th = +$("jump").value;
  const items = [];
  for (const bot of BOTS) for (const q of A.per[bot].common) {
    const base = cell(A.ref, q, bot);
    for (const r of A.others) {
      const c = cell(r, q, bot), d = c.score - base.score;
      if (Math.abs(d) > th) items.push({ bot, q, r, d, base, c });
    }
  }
  items.sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
  $("jumps").innerHTML = items.length ? `<p>${items.length} Sprünge über ${th} Punkte gegenüber ${esc(A.ref.label)}, größte zuerst.</p>` + items.map(x => `<details><summary><span class="num ${x.d > 0 ? "up" : "down"}">${sign(x.d)}</span> <b>${LABEL[x.bot]}</b> · ${esc(x.r.label)} · ${esc(x.q.slice(0, 160))}${x.q.length > 160 ? "…" : ""}</summary>
      <div class="answers"><div class="answer"><h3>${esc(A.ref.label)} · ${f2(x.base.score)}</h3>${esc(x.base.answer)}</div><div class="answer"><h3>${esc(x.r.label)} · ${f2(x.c.score)}</h3>${esc(x.c.answer)}</div></div></details>`).join("")
    : `<p>Keine Frage hat sich um mehr als ${th} Punkte verändert.</p>`;
}

// ---------------------------------------------------------------- optional summary
function facts() {
  const A = analyse();
  return {
    bezugslauf: A.ref.label,
    laeufe: runs.map(r => ({ lauf: r.label, fragenkatalog: r.questionSet, customInstructions: r.pc.claude?.customInstructions || null,
      testaufbau: Object.fromEntries(BOTS.map(b => [LABEL[b], { tarif: r.pc[b]?.plan || null, modell: r.pc[b]?.modelLabel || null, thinking: r.pc[b]?.level || null, gemeldet: reported(r, b) }])) })),
    vergleichbarkeit: checks().map(s => s.replace(/<[^>]+>/g, "")),
    ergebnis: Object.fromEntries(BOTS.map(b => [LABEL[b], { gemeinsameFragen: A.per[b].common.length, ausgeschlossen: A.per[b].excluded,
      laeufe: A.per[b].byRun.map(x => ({ lauf: x.run.label, score: x.mean, ci95: x.ci, deltaZumBezug: x.delta?.estimate ?? null, deltaCi95: x.delta?.ci95 ?? null,
        medianSekunden: x.ms != null ? +(x.ms / 1000).toFixed(1) : null, medianZeichen: x.len != null ? Math.round(x.len) : null })) }])),
  };
}
async function stylePrompt() {
  try { if (globalThis.chrome?.storage?.local) { const v = await chrome.storage.local.get("summaryPrompt"); if (v.summaryPrompt) return v.summaryPrompt; } } catch {}
  return globalThis.CR_SUMMARY_PROMPT;
}
(async () => { try { if (globalThis.chrome?.storage?.local) { const v = await chrome.storage.local.get("claudeKey"); if (v.claudeKey) $("claude-key").value = v.claudeKey; } } catch {} })();

$("btn-summary").addEventListener("click", async () => {
  const key = $("claude-key").value.trim();
  if (!key) { $("summary").innerHTML = `<div class="warn">Ohne Anthropic API key keine Zusammenfassung.</div>`; return; }
  const btn = $("btn-summary"); btn.disabled = true; $("summary").innerHTML = `<p class="small">schreibt…</p>`;
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01",
        "anthropic-beta": "server-side-fallback-2026-07-01", "anthropic-dangerous-direct-browser-access": "true" },
      body: JSON.stringify({ model: SUMMARY_MODEL, max_tokens: 16000, output_config: { effort: "medium" }, fallbacks: "default",
        system: await stylePrompt(),
        messages: [{ role: "user", content: `Schreibe die Zusammenfassung dieses Vergleichs mehrerer Benchmark-Läufe. Score ist der saubere Score ohne Judge aus derselben Modellfamilie auf den Fragen, die in allen Läufen beantwortet wurden. deltaZumBezug ist die gepaarte Differenz zum Bezugslauf mit 95-%-Bootstrap-Intervall. Drei bis fünf Absätze, höchstens 300 Wörter, Absätze durch Leerzeilen getrennt. Antworte nur mit dem Text.\n\n${JSON.stringify(facts(), null, 2)}` }] }),
      signal: AbortSignal.timeout(300_000),
    });
    if (!res.ok) throw new Error(`claude ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
    const d = await res.json();
    if (d.stop_reason === "refusal") throw new Error(`claude refused (${d.stop_details?.category || "no category"})`);
    const text = (d.content || []).filter(b => b.type === "text").map(b => b.text).join("").trim();
    if (!text) throw new Error(`keine Antwort (stop_reason ${d.stop_reason})`);
    lastSummary = { text, model: d.model || SUMMARY_MODEL, at: new Date().toISOString() };
    $("summary").innerHTML = text.split(/\n\s*\n/).map(p => `<p>${esc(p.trim())}</p>`).join("") + `<p class="small">Erzeugt am ${esc(new Date(lastSummary.at).toLocaleString("de-DE"))} von ${esc(lastSummary.model)}.</p>`;
  } catch (e) { $("summary").innerHTML = `<div class="warn">Zusammenfassung nicht erzeugt: ${esc(e.message)}</div>`; }
  finally { btn.disabled = false; }
});

// Save the page as it is now (tables, jumps, summary) as one HTML file.
$("btn-export").addEventListener("click", () => {
  const doc = document.documentElement.cloneNode(true);
  doc.querySelectorAll("script, #files, #claude-key, #btn-summary, #btn-export").forEach(n => n.remove());
  const html = "<!DOCTYPE html>\n" + doc.outerHTML;
  const keys = runs.map(r => r.key || "run").join("-vs-");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
  a.download = `chatbot-bench-compare-${keys}-${new Date().toISOString().slice(0, 10)}.html`;
  a.click(); URL.revokeObjectURL(a.href);
});
