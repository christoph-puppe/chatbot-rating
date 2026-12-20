// compare.js: compares several benchmark runs (status files or run bundles) per chatbot.
// Standalone page; works as an extension page (compare.html) and opened from disk.
// Scores come from the score panel of each answer (neutral judges, else cross-family judges); manual ratings from the dashboard are not used.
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
    // the judges that make the score (v1.5.0: neutral panel when the answer has one)
    for (const jn of M.panelFor(bot, M.judgeIds(a.scores))) { const m = a.scores?.[jn]?._model; judges.add(m ? (m.served || m.requested) : jn); }
  }
  const any = pc.claude || Object.values(pc)[0] || {};
  return { file, key: any.run || "", label: RUN_LABEL[any.run] || file.replace(/\.json$/, ""), pc, questionSet, judges, answers };
}

// One (question, bot) cell: mean clean score over answered reps, plus time and length.
function cell(run, q, bot) {
  const as = run.answers.get(q)?.[bot] || [];
  const clean = a => M.panelFor(bot, M.judgeIds(a.scores));
  const scored = as.filter(a => statusOf(a) === "answered").map(a => ({ a, v: mean(clean(a).map(j => avgScore(a.scores?.[j])).filter(x => x !== null)) })).filter(x => x.v !== null);
  if (!scored.length) return null;
  const parts = k => mean(scored.flatMap(x => clean(x.a).map(j => x.a.scores?.[j]?.[k]).filter(v => typeof v === "number")));
  return { score: mean(scored.map(x => x.v)), comp: parts("completeness"), prec: parts("precision"), slop: parts("slop"),
    slopPh: mean(scored.map(x => M.slopPhrases(x.a.answer || "").per1k).filter(v => v != null)), ms: mean(scored.map(x => x.a.durationMs).filter(Number.isFinite)), len: mean(scored.map(x => (x.a.answer || "").length)), answer: scored[0].a.answer || "" };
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
        comp: mean(cells.map(c => c.comp).filter(v => v != null)), prec: mean(cells.map(c => c.prec).filter(v => v != null)),
        slop: mean(cells.map(c => c.slop).filter(v => v != null)), slopPh: mean(cells.map(c => c.slopPh).filter(v => v != null)),
        hi: scores.length ? scores.filter(v => v >= 8).length / scores.length : null,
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
  renderCharts(A);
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

  // slop (separate from the score; lower is better)
  $("slop").innerHTML = `<table><thead><tr><th>Chatbot</th>${runs.map(r => `<th>${esc(r.label)}</th>`).join("")}</tr></thead><tbody>${
    BOTS.map(bot => `<tr><td class="bot">${LABEL[bot]}</td>${A.per[bot].byRun.map(x => `<td><span class="num">${x.slop != null ? x.slop.toFixed(1).replace(".", ",") : "–"}</span> <span class="small">${x.slopPh != null ? x.slopPh.toFixed(2).replace(".", ",") + " Floskeln/1000 Zeichen" : ""}</span></td>`).join("")}</tr>`).join("")}</tbody></table>`;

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
        medianSekunden: x.ms != null ? +(x.ms / 1000).toFixed(1) : null, medianZeichen: x.len != null ? Math.round(x.len) : null,
        slopJudges: x.slop != null ? +x.slop.toFixed(2) : null, slopPhrasenPro1000Zeichen: x.slopPh != null ? +x.slopPh.toFixed(2) : null })) }])),
    slopErklaerung: "Slop ist getrennt vom Score: slopJudges = Füllanteil 0 bis 10 laut den Judges im Panel, slopPhrasenPro1000Zeichen = Treffer typischer KI-Floskeln. Niedriger ist besser. null = in diesem Lauf nicht erhoben (vor v1.4.10 bewertet).",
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
        messages: [{ role: "user", content: `Schreibe die Zusammenfassung dieses Vergleichs mehrerer Benchmark-Läufe. Score ist der Score der Judges im Panel (neutrale Judges, sonst Judges fremder Modellfamilien) auf den Fragen, die in allen Läufen beantwortet wurden. deltaZumBezug ist die gepaarte Differenz zum Bezugslauf mit 95-%-Bootstrap-Intervall. Drei bis fünf Absätze, höchstens 300 Wörter, Absätze durch Leerzeilen getrennt. Antworte nur mit dem Text.\n\n${JSON.stringify(facts(), null, 2)}` }] }),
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
  doc.querySelectorAll("script, .topnav, #files, #claude-key, #btn-summary, #btn-export").forEach(n => n.remove());
  const html = "<!DOCTYPE html>\n" + doc.outerHTML;
  const keys = runs.map(r => r.key || "run").join("-vs-");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
  a.download = `chatbot-bench-vergleich-${keys}-${new Date().toISOString().slice(0, 10)}.html`;
  a.click(); URL.revokeObjectURL(a.href);
});


// ---------------------------------------------------------------- charts (SVG, hover via data-tip)
// Runs are the series: colour follows the run (its position in the loaded list), never the reference
// choice. Chatbots sit on the axis, so their identity is carried by position and label.
const runColor = r => `var(--run${runs.indexOf(r) % 3})`;
const tipAttr = t => `data-tip="${esc(t)}"`;
const svgOpen = (w, h) => `<svg viewBox="0 0 ${w} ${h}" role="img">`;
function legendRuns(id, list, extra = "") {
  $(id).innerHTML = list.map(r => `<span><i style="background:${runColor(r)}"></i>${esc(r.label)}</span>`).join("") + extra;
}

function renderCharts(A) {
  renderTiles(A);
  renderScoreChart(A);
  renderDeltaChart(A);
  renderScatter(A);
  const sel = $("heat-run"), keep = sel.value;
  sel.innerHTML = A.others.map(r => `<option value="${runs.indexOf(r)}">${esc(r.label)}</option>`).join("");
  if ([...sel.options].some(o => o.value === keep)) sel.value = keep;
  renderHeat(A);
}

function renderTiles(A) {
  const tiles = [];
  for (const r of A.others) {
    const rows = BOTS.map(b => ({ b, x: A.per[b].byRun.find(x => x.run === r), ref: A.per[b].byRun.find(x => x.run === A.ref) })).filter(o => o.x?.delta);
    if (!rows.length) continue;
    const best = rows.reduce((a, o) => o.x.delta.estimate > a.x.delta.estimate ? o : a);
    const worst = rows.reduce((a, o) => o.x.delta.estimate < a.x.delta.estimate ? o : a);
    const sig = rows.filter(o => o.x.delta.ci95[0] > 0 || o.x.delta.ci95[1] < 0);
    const dt = rows.map(o => (o.x.ms != null && o.ref.ms != null) ? o.x.ms - o.ref.ms : null).filter(v => v != null);
    const mark = `<span class="runmark" style="background:${runColor(r)}"></span>`;
    tiles.push(`<div class="tile"><div class="k">${mark}${esc(r.label)} · größter Zugewinn</div><div class="v ${best.x.delta.estimate > 0 ? "up" : ""}">${LABEL[best.b]} ${sign(best.x.delta.estimate)}</div><div class="d">Intervall ${sign(best.x.delta.ci95[0])} bis ${sign(best.x.delta.ci95[1])}</div></div>`);
    tiles.push(`<div class="tile"><div class="k">${mark}${esc(r.label)} · belegte Veränderungen</div><div class="v">${sig.length} von ${rows.length}</div><div class="d">${sig.length ? sig.map(o => `${LABEL[o.b]} ${sign(o.x.delta.estimate)}`).join(", ") : "Kein Intervall schließt die Null aus."}</div></div>`);
    tiles.push(`<div class="tile"><div class="k">${mark}${esc(r.label)} · schwächster Chatbot</div><div class="v ${worst.x.delta.estimate < 0 ? "down" : ""}">${LABEL[worst.b]} ${sign(worst.x.delta.estimate)}</div><div class="d">Antwortzeit im Mittel ${dt.length ? sign(mean(dt) / 1000).replace(".", ",") + " s" : "–"} gegenüber ${esc(A.ref.label)}</div></div>`);
  }
  $("tiles").innerHTML = tiles.join("") || `<p>Keine gemeinsamen Fragen.</p>`;
}

function renderScoreChart(A) {
  legendRuns("legend-a", runs);
  const all = BOTS.flatMap(b => A.per[b].byRun.filter(x => x.ci).flatMap(x => x.ci));
  if (!all.length) { $("chart-score").innerHTML = ""; return; }
  const lo = Math.max(0, Math.floor(Math.min(...all)) - 0.5), hi = 10;
  const W = 1100, L = 100, R = 30, rowH = 22 + runs.length * 16, T = 26, H = T + BOTS.length * rowH + 10;
  const x = v => L + (v - lo) / (hi - lo) * (W - L - R);
  let g = svgOpen(W, H);
  for (let t = Math.ceil(lo); t <= hi; t++) g += `<line class="gridl" x1="${x(t)}" x2="${x(t)}" y1="${T - 6}" y2="${H - 6}"/><text x="${x(t)}" y="${T - 12}" text-anchor="middle">${t}</text>`;
  BOTS.forEach((b, bi) => {
    const y0 = T + bi * rowH + 12;
    g += `<text class="bot" x="0" y="${y0 + (runs.length - 1) * 8 + 4}">${LABEL[b]}</text>`;
    A.per[b].byRun.forEach((p, ri) => {
      if (p.mean == null) return;
      const y = y0 + ri * 16, c = runColor(p.run);
      const tip = `${LABEL[b]} · ${p.run.label}\nScore ${f2(p.mean)} (Intervall ${f2(p.ci[0])}–${f2(p.ci[1])})\nVollständigkeit ${f2(p.comp)} · Präzision ${f2(p.prec)}\n${p.hi != null ? Math.round(p.hi * 100) : "–"} % der Fragen ab 8 Punkten\n${A.per[b].common.length} gemeinsame Fragen`;
      g += `<g ${tipAttr(tip)}><rect x="${L}" y="${y - 8}" width="${W - L - R}" height="16" fill="transparent"/>
        <line x1="${x(p.ci[0])}" x2="${x(p.ci[1])}" y1="${y}" y2="${y}" stroke="${c}" stroke-width="2" stroke-linecap="round"/>
        <circle cx="${x(p.mean)}" cy="${y}" r="5.5" fill="${c}" stroke="var(--bg)" stroke-width="2"/>
        <text class="val" x="${x(p.ci[1]) + 8}" y="${y + 4}">${f2(p.mean)}</text></g>`;
    });
  });
  $("chart-score").innerHTML = g + "</svg>";
}

function renderDeltaChart(A) {
  legendRuns("legend-b", A.others, `<span><i style="background:var(--t3)"></i>Intervall schließt 0 aus</span><span><i class="ring"></i>nicht belegt</span>`);
  const ds = BOTS.flatMap(b => A.per[b].byRun.filter(x => x.delta).flatMap(x => x.delta.ci95));
  if (!ds.length) { $("chart-delta").innerHTML = ""; return; }
  const m = Math.max(0.5, ...ds.map(Math.abs)) * 1.1;
  const W = 540, L = 80, R = 20, rowH = 18 + A.others.length * 16, T = 26, H = T + BOTS.length * rowH + 10;
  const x = v => L + (v + m) / (2 * m) * (W - L - R);
  const step = m > 2 ? 1 : m > 1 ? 0.5 : 0.25;
  let g = svgOpen(W, H);
  for (let t = -Math.floor(m / step) * step; t <= m; t += step) g += `<line class="${Math.abs(t) < 1e-9 ? "zero" : "gridl"}" x1="${x(t)}" x2="${x(t)}" y1="${T - 6}" y2="${H - 6}"/><text x="${x(t)}" y="${T - 12}" text-anchor="middle">${sign(t).replace(".00", "")}</text>`;
  BOTS.forEach((b, bi) => {
    const y0 = T + bi * rowH + 12;
    g += `<text class="bot" x="0" y="${y0 + (A.others.length - 1) * 8 + 4}">${LABEL[b]}</text>`;
    A.others.forEach((r, ri) => {
      const p = A.per[b].byRun.find(z => z.run === r);
      if (!p?.delta) return;
      const y = y0 + ri * 16, c = runColor(r), d = p.delta, sigd = d.ci95[0] > 0 || d.ci95[1] < 0;
      const tip = `${LABEL[b]} · ${r.label} gegen ${A.ref.label}\nΔ ${sign(d.estimate)} (Intervall ${sign(d.ci95[0])} bis ${sign(d.ci95[1])})\n${sigd ? "Das Intervall schließt die Null aus." : "Mit diesen Fragen nicht belegt."}`;
      g += `<g ${tipAttr(tip)}><rect x="${L}" y="${y - 8}" width="${W - L - R}" height="16" fill="transparent"/>
        <line x1="${x(d.ci95[0])}" x2="${x(d.ci95[1])}" y1="${y}" y2="${y}" stroke="${c}" stroke-width="2" stroke-linecap="round"/>
        <circle cx="${x(d.estimate)}" cy="${y}" r="5.5" fill="${sigd ? c : "var(--bg)"}" stroke="${c}" stroke-width="2"/></g>`;
    });
  });
  $("chart-delta").innerHTML = g + "</svg>";
}

function renderScatter(A) {
  legendRuns("legend-c", runs, `<span style="color:var(--t3)">Linien verbinden die Läufe eines Chatbots</span>`);
  const pts = BOTS.flatMap(b => A.per[b].byRun.filter(p => p.mean != null && p.ms != null).map(p => ({ b, p })));
  if (!pts.length) { $("chart-scatter").innerHTML = ""; return; }
  const W = 540, H = 340, L = 44, R = 70, T = 16, B = 36;
  const xs = pts.map(o => o.p.ms / 1000), ys = pts.map(o => o.p.mean);
  const x0 = 0, x1 = Math.max(...xs) * 1.1, y0 = Math.max(0, Math.floor(Math.min(...ys)) - 0.5), y1 = 10;
  const X = v => L + (v - x0) / (x1 - x0) * (W - L - R), Y = v => T + (y1 - v) / (y1 - y0) * (H - T - B);
  let g = svgOpen(W, H);
  const xt = x1 > 120 ? 30 : x1 > 40 ? 10 : 5;
  for (let t = 0; t <= x1; t += xt) g += `<line class="gridl" x1="${X(t)}" x2="${X(t)}" y1="${T}" y2="${H - B}"/><text x="${X(t)}" y="${H - B + 16}" text-anchor="middle">${t}</text>`;
  for (let t = Math.ceil(y0); t <= y1; t++) g += `<line class="gridl" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}"/><text x="${L - 8}" y="${Y(t) + 4}" text-anchor="end">${t}</text>`;
  g += `<text x="${(L + W - R) / 2}" y="${H - 4}" text-anchor="middle">Median Antwortzeit in Sekunden</text>`;
  for (const b of BOTS) {
    const ps = A.per[b].byRun.filter(p => p.mean != null && p.ms != null);
    if (ps.length > 1) g += `<polyline points="${ps.map(p => `${X(p.ms / 1000)},${Y(p.mean)}`).join(" ")}" fill="none" stroke="var(--t3)" stroke-width="1" stroke-opacity=".6"/>`;
  }
  for (const { b, p } of pts) {
    const tip = `${LABEL[b]} · ${p.run.label}\nScore ${f2(p.mean)}\nMedian ${(p.ms / 1000).toFixed(1)} s · ${p.len != null ? Math.round(p.len).toLocaleString("de-DE") : "–"} Zeichen`;
    g += `<g ${tipAttr(tip)}><circle cx="${X(p.ms / 1000)}" cy="${Y(p.mean)}" r="12" fill="transparent"/><circle cx="${X(p.ms / 1000)}" cy="${Y(p.mean)}" r="5.5" fill="${runColor(p.run)}" stroke="var(--bg)" stroke-width="2"/></g>`;
  }
  // one name per chatbot, beside its reference-run point; names that would collide are pushed apart
  const labels = BOTS.map(b => {
    const p = A.per[b].byRun.find(z => z.run === A.ref && z.mean != null && z.ms != null) || A.per[b].byRun.find(z => z.mean != null && z.ms != null);
    return p ? { b, x: X(p.ms / 1000) + 10, y: Y(p.mean) + 4, py: Y(p.mean) } : null;
  }).filter(Boolean).sort((a, b) => a.y - b.y);
  for (let i = 1; i < labels.length; i++)
    for (let j = 0; j < i; j++)
      if (Math.abs(labels[i].x - labels[j].x) < 70 && labels[i].y - labels[j].y < 15) labels[i].y = labels[j].y + 15;
  for (const l of labels) {
    if (Math.abs(l.y - 4 - l.py) > 6) g += `<line x1="${l.x - 8}" y1="${l.py}" x2="${l.x - 2}" y2="${l.y - 4}" stroke="var(--t3)" stroke-width="1"/>`;
    g += `<text class="bot" x="${l.x}" y="${l.y}">${LABEL[l.b]}</text>`;
  }
  $("chart-scatter").innerHTML = g + "</svg>";
}

// Diverging colour for a per-question difference: red below zero, blue above, grey at zero.
const divColor = d => {
  const t = Math.min(1, Math.abs(d) / 4);
  return `color-mix(in oklab, ${d < 0 ? "var(--neg)" : "var(--pos)"} ${Math.round(15 + 85 * t)}%, var(--mid))`;
};
function renderHeat(A) {
  const r = runs[+$("heat-run").value] || A.others[0];
  if (!r) { $("chart-heat").innerHTML = ""; return; }
  $("legend-e").innerHTML = `<span><i style="background:${divColor(-4)}"></i>schlechter als ${esc(A.ref.label)}</span><span><i style="background:${divColor(0)}"></i>gleich</span><span><i style="background:${divColor(4)}"></i>besser</span><span><i class="ring"></i>nicht in beiden Läufen beantwortet</span>`;
  const qs = [...new Set([...A.ref.answers.keys(), ...r.answers.keys()])];
  const rows = qs.map((q, i) => {
    const ds = BOTS.map(b => { const c0 = cell(A.ref, q, b), c1 = cell(r, q, b); return c0 && c1 ? { d: c1.score - c0.score, c0, c1 } : null; });
    return { q, i, ds, max: Math.max(0, ...ds.filter(Boolean).map(o => Math.abs(o.d))) };
  });
  if ($("heat-sort").value === "abs") rows.sort((a, b) => b.max - a.max);
  const W = 1100, L = 520, cw = (W - L) / BOTS.length, rh = 20, T = 24, H = T + rows.length * rh;
  let g = svgOpen(W, H);
  BOTS.forEach((b, bi) => g += `<text class="bot" x="${L + bi * cw + cw / 2}" y="14" text-anchor="middle">${LABEL[b]}</text>`);
  rows.forEach((row, k) => {
    const y = T + k * rh;
    g += `<text x="0" y="${y + 14}">${esc(String(row.i + 1).padStart(3, " "))}  ${esc(row.q.length > 72 ? row.q.slice(0, 72) + "…" : row.q)}</text>`;
    row.ds.forEach((o, bi) => {
      const x = L + bi * cw + 1;
      if (!o) { g += `<rect x="${x}" y="${y + 1}" width="${cw - 2}" height="${rh - 2}" rx="3" fill="none" stroke="var(--b2)" ${tipAttr(`${LABEL[BOTS[bi]]} · Frage ${row.i + 1}\nnicht in beiden Läufen beantwortet`)}/>`; return; }
      const tip = `${LABEL[BOTS[bi]]} · Frage ${row.i + 1}\n${row.q.slice(0, 200)}${row.q.length > 200 ? "…" : ""}\n${A.ref.label}: ${f2(o.c0.score)} · ${r.label}: ${f2(o.c1.score)} · Δ ${sign(o.d)}`;
      g += `<g ${tipAttr(tip)}><rect x="${x}" y="${y + 1}" width="${cw - 2}" height="${rh - 2}" rx="3" fill="${divColor(o.d)}"/>${Math.abs(o.d) >= 1 ? `<text x="${x + cw / 2}" y="${y + 14}" text-anchor="middle" style="fill:var(--t1)">${sign(o.d).replace(/\.?0+$/, "")}</text>` : ""}</g>`;
    });
  });
  $("chart-heat").innerHTML = g + "</svg>";
}
$("heat-run").addEventListener("change", () => render());
$("heat-sort").addEventListener("change", () => render());

// one tooltip for all charts
document.addEventListener("mousemove", e => {
  const el = e.target.closest?.("[data-tip]"), tip = $("tip");
  if (!el) { tip.style.display = "none"; return; }
  tip.textContent = el.getAttribute("data-tip");
  tip.style.display = "block";
  const w = tip.offsetWidth, h = tip.offsetHeight;
  tip.style.left = Math.min(e.clientX + 14, innerWidth - w - 8) + "px";
  tip.style.top = (e.clientY + 14 + h > innerHeight ? e.clientY - h - 10 : e.clientY + 14) + "px";
});
