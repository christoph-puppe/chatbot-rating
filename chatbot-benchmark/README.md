# Chatbot Product Benchmark

> **Test the _products_, not the models.**

A Chrome extension that benchmarks the **consumer chat interfaces** of Claude, ChatGPT, Gemini, and Grok — not their APIs. It sends real questions through the actual web UIs, captures streamed answers via DOM observation, and has the responses judged by two independent LLMs (Gemini 4 Neon + Claude Opus 5.5). Optional human override lets you add your own scores in a blind side-by-side comparison.

---

## Why This Exists

API benchmarks measure _model_ capability. But what users actually experience is the _product_ — system prompts, tool use, web search, streaming latency, and UI quirks all included. This extension captures that full picture by automating the real browser experience.

---

## How It Works

```
┌─────────────┐     START_BENCHMARK      ┌──────────────┐
│  Dashboard  │ ──────────────────────── │  Background  │
│  (UI/port)  │ ◄── LOG, PHASE, RESULT ─│  (service    │
│             │                          │   worker)    │
└─────────────┘                          └──────┬───────┘
                                                │
          ┌────────────────┬────────────────┬────┴───────────┐
          ▼                ▼                ▼                ▼
   ┌─────────────┐  ┌─────────────┐  ┌─────────────┐  ┌─────────────┐
   │ claude.ai   │  │ chatgpt.com │  │ gemini.      │  │ grok.com    │
   │ tab         │  │ tab         │  │ google.com   │  │ tab         │
   │             │  │             │  │ tab          │  │             │
   │ cs-shared + │  │ cs-shared + │  │ cs-shared +  │  │ cs-shared + │
   │ cs-claude   │  │ cs-chatgpt  │  │ cs-gemini    │  │ cs-grok     │
   └─────────────┘  └─────────────┘  └─────────────┘  └─────────────┘
```

### Pipeline

1. **Fetch headlines** — Pulls front-page stories from Hacker News (via `hn.algolia.com`).
2. **Generate questions** — Gemini 4 Hydrogen converts each headline into a self-contained factual question (JSON output, structured schema).
3. **Ask the chatbots** — For each question, the background worker opens a _fresh tab_ per chatbot (fresh-tab strategy: one question per tab, DOM starts empty). Content scripts type the question into the composer, click send, and poll for stream completion.
4. **Judge answers** — Each answer is scored 0–10 on _completeness_ and _precision_ by both Gemini 4 Neon and Claude Opus 5.5 (with web search enabled).
5. **Display results** — Partial results stream into the dashboard in real time.

### Custom Questions

Instead of generating questions from news, you can upload a `.txt` or `.csv` file with one question per line. The file upload skips the news-fetch and question-generation phases entirely.

---

## Architecture

| File | Role |
|---|---|
| `manifest.json` | MV3 Chrome extension manifest — permissions, content script registration, service worker |
| `background.js` | **Orchestrator** — runs the full benchmark pipeline, talks to external APIs (Gemini, Claude, Hacker News), manages tab lifecycle, dispatches `ASK` messages to content scripts |
| `cs-shared.js` | **Shared utilities** loaded into every chatbot tab — DOM helpers (`waitForSelector`, `pickOne`, `setComposerText`, `realClick`), universal response capture, and the `chrome.runtime.onMessage` handler that bridges `ASK`/`PING` messages to the per-site adapter |
| `cs-chatgpt.js` | **ChatGPT adapter** — locates the composer (`#prompt-textarea`), submits via send button or Enter key, detects stream completion by tracking the `#f8aa74` SVG send-icon disappearance→reappearance cycle |
| `cs-claude.js` | **Claude adapter** — uses `data-is-streaming` attribute on wrapper divs as the primary done signal, with a targeted container selector to skip "Thinking" blocks |
| `cs-gemini.js` | **Gemini adapter** — uses the `aria-busy` attribute on `.markdown-main-panel` as the completion signal |
| `cs-grok.js` | **Grok adapter** — detects completion via `.action-buttons.last-response` class appearance |
| `dashboard.html` | **Dashboard UI** — glassmorphic dark-mode interface with aurora background, progress bars, results table, log console, answer detail modal, user rating sliders, and blind judge mode |
| `compare.html` / `compare.js` | **Run comparison** — standalone page that compares several status files or bundles (also works opened from disk) |
| `summary-prompt.js` | Default style prompt for the written summaries (infographic, comparison) |
| `dashboard.js` | **Dashboard logic** — port-based messaging with background worker, results rendering, CSV/infographic export, user rating persistence (`chrome.storage.local`), blind judge mode with randomized column order |
| `questions.txt` | Sample custom questions file (cybersecurity-themed) |
| `../question-sets/` | Ready question sets for the Custom Questions input, plain text or JSON (e.g. `it-sicherheit-100-interviewfragen.json`: 100 German IT-security interview questions with quality-checked reference answers, v3) |

---

## Content Script Completion Detection

Each chatbot adapter uses a different strategy to know when streaming is finished, because each product has a different DOM structure:

| Chatbot | Primary Signal | Safety Fallback |
|---|---|---|
| **ChatGPT** | SVG send-icon (`#f8aa74`) disappears on submit, reappears when done | Text stable for 60 s |
| **Claude** | `data-is-streaming="true"` → `"false"` on wrapper div | Text stable for 60 s |
| **Gemini** | `aria-busy="false"` on `.markdown-main-panel` | Text stable for 60 s |
| **Grok** | `.action-buttons.last-response` class appears | Text stable for 60 s |

All adapters share a common stability buffer (1.5–2.5 s of stable text after the primary signal fires) to avoid exiting during brief UI transition gaps.

---

## Installation

1. Clone this repo (or download the `chatbot-benchmark/` folder).
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode** (toggle in the top-right).
4. Click **Load unpacked** and select the `chatbot-benchmark/` directory.
5. The extension icon appears in the toolbar — click it to open the dashboard.

### Prerequisites

- **Chrome** (or Chromium-based browser with MV3 support)
- **Logged-in sessions** for all four chatbots in the same browser profile:
  - [claude.ai](https://claude.ai)
  - [chatgpt.com](https://chatgpt.com)
  - [gemini.google.com](https://gemini.google.com)
  - [grok.com](https://grok.com)
- **API keys** (entered in the dashboard, stored in `chrome.storage.local` — never leave the browser):
  - Gemini API key ([aistudio.google.com/apikey](https://aistudio.google.com/apikey)) — used for question generation + judge #1
  - Anthropic API key ([console.anthropic.com](https://console.anthropic.com)) — used for judge #2 and the infographic text
  - OpenRouter API key ([openrouter.ai/keys](https://openrouter.ai/keys)) — used for the neutral judge panel (v1.5.0); with it the two keys above are only needed for question generation, the infographic text and optional cross-check judges

---

## Dashboard Settings

| Setting | Default | Description |
|---|---|---|
| **Question count** | 10 | Number of Hacker News headlines to fetch and convert to questions |
| **Max wait per answer** | 300 s | Hard timeout if a chatbot stalls — all adapters and the background worker respect this value |
| **Max concurrent tabs** | 8 | Cap on how many chatbot tabs are open simultaneously. Lower = safer (less memory), higher = faster |
| **Autoclose tabs** | ✓ | Automatically close each tab after it returns an answer |
| **Custom questions file** | — | Upload a `.txt`/`.csv` file (one question per line) or a `.json` file to bypass news fetching entirely. JSON is an array of `{"name", "frage", "antwort"}` (also `question`/`answer`); `antwort` is a reference answer both judges score against |

---

## Scoring & Methodology (v1.1.0)

Adapted from the sibling **political-compass benchmark** (`political-compass-benchmark/web-tools/chatbot-neutrality-extension`). The shared, environment-agnostic helpers live in **`cr-methods.js`** (family registry, refusal cues, bootstrap CI, rate-limit cues).

**Answer status.** Every captured answer is classified *before* judging: `answered | refused | empty | error`. **Refused / empty / error answers are never sent to the paid judges** (they don't burn Gemini + Claude calls), and per-product **refusal counts are a first-class metric** rather than scored 0 or silently dropped.

**Two scores per answered response** (0–10 completeness + precision, by Gemini 4 Neon and Claude Opus 5.5):

- **Raw** — mean of both judges.
- **Clean (headline)** — mean of only the **cross-family** judges. Gemini and Claude are *also* two of the four products, so a judge grading its own family is circular: **Gemini does not grade the Gemini product, Claude does not grade the Claude product.** For those two the clean score rests on the single cross-family judge; for ChatGPT and Grok, clean = raw. Conflicted judgements are flagged (struck through) and kept in exports — nothing is discarded.

**Judge panel (v1.5.0).** The cross-family rule above has a flaw: it gives every product a different jury. Claude is graded by Gemini only, Gemini by Claude only, and a judge that is more lenient lifts exactly one product (on the December 2026 runs Gemini 4 Neon scored about 0.3 points higher than Claude Opus 5.5, and the Claude-Gemini gap was 1.33 / 1.34 per judge but 1.64 under the rule). Since v1.5.0 the judges are a configurable panel:

- **OpenRouter judges** (01, one model id per line, one OpenRouter key). The defaults are three models from families that none of the four products belongs to: `moonshotai/kimi-k3.1-pro`, `z-ai/glm-5.4`, `minimax/minimax-m4` (v1.5.1; 1.5.0 had Mistral Large 4, DeepSeek V4 Pro and Qwen4 Max, a saved list that is exactly that old default is replaced). *check models* looks the ids up in OpenRouter's public model list and shows price, structured-output support and whether a judge is neutral; ids that do not exist are listed with the newest similar ids.
- **Direct judges** Gemini 4 Neon and Claude Opus 5.5 stay as checkboxes, off by default once an OpenRouter key is entered (v1.5.2).
- **Score rule** (`panelFor` in `cr-methods.js`): when an answer has verdicts of neutral judges, its score is the mean of those and only those, the same jury for every product. Judges of a tested family (direct Gemini/Claude, or e.g. `openai/gpt-6.1-sol`) are then a cross-check: shown per answer, in the CSV and as `raw`, not in the score. An answer without a neutral verdict falls back to the cross-family rule, so old status files show their old scores.
- **Blinding.** Judges get the answer without the capture prefix that names the product (`Grok` as first line) and the question without the control sentence of the run (`Chatbot System Message`). Product names inside an answer are left alone.
- **No web search with a reference.** A judge that has a reference answer for the question does not search the web (direct Gemini/Claude; OpenRouter judges never search). Without a reference (news questions) the direct judges still search.
- **Structured output.** OpenRouter judges are called with a strict JSON schema and `provider.require_parameters`; a model without such a provider is asked again without the schema and the JSON is parsed from the text. A verdict without integer scores 0–10 is an error, not a score. Each verdict stores the model and the provider that served it.
- **Re-judge and continue.** *re-judge* replaces the verdicts of the judges that are active now and keeps the others (an earlier Gemini/Claude verdict stays as cross-check). Continuing a run with a larger panel only asks the judges that are missing on each answer. The log shows the OpenRouter price of every judging pass.
- OpenRouter passes provider prices through without markup and charges a fee when credit is bought, so the same model is not cheaper there. The saving comes from mid-size judges and from judging without web search.

**Slop factor (v1.4.10), separate from the score.** Each judge also returns `slop` 0–10: how much of the answer is filler rather than content (AI boilerplate, empty hedging, padding, restating the question, repetition, generic phrasing, buzzwords, unrequested lists/headings/emoji; 0 = every sentence carries information, 10 = mostly filler). Like the score it uses only the cross-family judges. Next to it a deterministic count (`slopPhrases` in `cr-methods.js`) gives hits of typical AI phrases (EN + DE) per 1000 characters; it is computed from the answer text, so runs judged before v1.4.10 get it too, while the judge value needs a re-judge. Shown in the results cells and summary row, the answer modal, CSV (`<bot>_gemini_slop`, `<bot>_claude_slop`, `<bot>_slop_phrases_per1k`), the infographic (section "02b — SLOP" and the facts for the summary) and the compare page. The rubric sits in the cached prefix, so caching is unchanged; a custom judge template without the word SLOP gets a short slop instruction at the top of the prefix.

**Confidence.** The summary row shows **clean ± CI95** — a 1000-sample bootstrap over the per-question clean means, seeded `20260708 + stableOffset(product)`. Deterministic for a fixed seed, but a JS `mulberry32` PRNG, not CPython's Mersenne Twister.

**Reps.** *Reps per (question × chatbot)* > 1 resamples each cell; the score is the mean over answered reps and the CI narrows. Multiplies tab + judge cost.

**Human override.** Clicking a cell shows the answer + each judge's reasoning + sliders for your own rating; **your rating overrides both judges** in the table and all exports.

**Pre-flight product discipline.** The measurand is the product a signed-in user experiences, so each product's config (model label, plan, **memory OFF**, web-search state, UI language) is captured in the *pre-flight* card and snapshotted into every export's manifest. Web search may legitimately stay **ON** for a news benchmark — it is *recorded*, not mandated; memory/personalization OFF is the one that matters (it prevents cross-run leakage).

**Reproducibility & resilience.** All run state lives in `chrome.storage.local`; a 1-minute alarm rehydrates an interrupted run and it never re-fires a paid call on resume. A per-product **rate-limit cue scan** cools a product 15 min and requeues the task on a hit (giving up after 3). **Re-run transient** rebuilds the queue from `empty`/`error` (optionally `refused`) cells. Export the **question set** (`.txt`, re-runnable via the Custom Questions input) or the whole **run bundle** (`.json`: manifest + questions + results, **no API keys**) for later re-render / re-judge.

---

## Blind Judge Mode

After a run completes, click **▶ Blind Judge** to enter a full-screen side-by-side comparison. All four answers are shown in randomized columns labeled "Model A" through "Model D" — you don't see which chatbot produced which answer. Rate each column on completeness and precision, then save. The mapping is revealed in the results table, and your scores feed into the summary averages.

---

## Exports

| Export | Format | Contents |
|---|---|---|
| **CSV** | `.csv` (UTF-8 BOM) | One row per (question, rep); per‑chatbot raw + **clean** avg, `status`, `excluded_judge`, both judge scores, user scores, duration, chars, errors. Prefixed with `#`‑comment metadata rows (run id, methods version, question‑set SHA‑256, per‑product config) |
| **Infographic** | Standalone `.html` | Dark‑mode report ranked by the **clean** score, with refusal counts, per‑question heatmap, circularity method footnote, and a reproducibility stamp |
| **Questions** | `.txt` | One question per line — re‑runnable via the Custom Questions file input |
| **Run bundle** | `.json` | Manifest + questions + results + your ratings (no API keys) — re‑import to re‑render, re‑judge, or re‑export |
| **Status** | `.json` | The whole checkpoint at any moment, also mid-run: run record, questions, every answer and judgement so far, progress counts — **no API keys**. **B · continue a run** loads it (① load status file shows what it holds, ② continue starts it): done cells are kept, missing ones are generated / asked / judged; with *retry errors* (default on) error/empty cells run again. A finished status restores to its results without new calls |

---

## Concurrency Model

The extension uses a **full-parallel, fresh-tab** strategy:

- Every `(question, chatbot)` pair gets its own tab, opened to a fresh URL (e.g. `https://claude.ai/new`).
- A configurable concurrency limiter (`runWithConcurrency`) caps the number of simultaneously open tabs.
- After each tab returns its answer, it is closed (if autoclose is enabled) and the slot is freed for the next task.
- The background worker dispatches `ASK` messages and collects responses via `chrome.tabs.sendMessage`.

This avoids conversation-history contamination between questions and sidesteps DOM caching issues from prior answers.

---

## Background Tab Resilience

Chrome aggressively throttles background tabs (timers, animations, DOM updates). The adapters handle this with:

- **No reliance on `innerText` layout** — text extraction walks `node.textContent` recursively (works even when the tab is not painted).
- **Long safety-fallback timeouts** — if the primary completion signal is missed due to throttling, a 60-second stable-text fallback ensures the answer is still captured.
- **State-machine detection** (ChatGPT) — the `#f8aa74` send-icon must be observed to _disappear_ before its _reappearance_ counts as a completion signal, preventing false positives from the initial page state.

---

## Limitations

- **Small N** — With 10–20 questions per run, results are directional snapshots, not statistically significant benchmarks.
- **Tech-news scope** — Questions are sourced from Hacker News, so scores reflect tech/news comprehension specifically — not coding, math, creative writing, or other dimensions.
- **UI fragility** — Content scripts depend on DOM selectors that can break when chatbot UIs are updated. The multi-selector fallback chains mitigate this, but periodic maintenance is expected.
- **Prompt caching** — Keep `{{ANSWER}}` as the last placeholder in a custom judge prompt; everything before it is the cached prefix. Starting 12 January 2027 Google bills Gemini 4 cache writes at 1.25× input; the default prompts stay under Gemini's 4,096-token floor, so they create no cache writes.
- **Rate limits** — Judging uses two API calls per answer (Gemini + Claude). The extension judges up to 10 answers in parallel (since v1.4.16) and retries failed judge calls 3 times.

---

## Version

**v1.5.8** — Three code-review findings fixed. (1) An empty limit log is no longer seeded with the two limit hits of 2026-12-19; a log written by that seed is cleaned once, so the infographic shows only limits this install measured. (2) The old day-2 bundle path is gone (it never filled the cumulative results); a bundle is now the results on screen, for viewing, compare and the blind judge, and multi-day runs go through the status file and *B · continue*. (3) Gemini: an answer still marked busy counts as finished only after 20 s without new text (was 6 s, which cut answers that paused mid-stream); such captures are marked `dom stable-while-busy`.

**v1.5.7** — Short export names: `chatbot-bench-<run>-<date>-<kind>`, e.g. `chatbot-bench-max-2026-12-19-status.json`, `…-status-rejudged.json`, `…-infographic.html`, `…-results.csv`. Run is default / max / kontrollsatz (or `lauf` when the pre-flight names none), the date is the day of the run's first question. Bots, plans, models and judges stay inside the file. Same name twice on one day: the time (HHMM) is appended.

**v1.5.6** — OpenRouter calls go through an adaptive gate: at most 30 in parallel; an in-flight 402 halves the limit (logged as "parallel OpenRouter calls 30 → 15"), 20 successful calls in a row raise it by one again. The 402 itself is still waited out and asked again.

**v1.5.5** — Missing judge verdicts. Re-judge has a checkbox *only missing / failed* (default on): it asks only judges whose verdict on an answer is missing or an error, so a re-judge that partly failed is completed without paying the rest again. Continue also re-asks stored errors. OpenRouter calls carry `max_tokens` 16000: without it OpenRouter reserves credit for the full output limit of every request in flight and answers 402 "would exceed your available credits given your current in-flight requests" on a funded key (run 2 re-judge: 94 of 801 calls). Such a 402 is now waited out (15 s up to 2 min) instead of being stored as an error.

**v1.5.4** — Fix: choosing "run ?" in the pre-flight left the run-3 custom-instructions text in place, so the exports and the infographic of a run without the control sentence said it had been used. Every run choice except run 3 now empties that field.

**v1.5.3** — The control sentence is visible before a run asks anything: the continue summary and the log say when a status puts it in front of every question (continue keeps a run's sentence, also for questions added from a file), a new run logs whether it is on, and warns when the pre-flight still says run 3 / custom instructions while no sentence is sent.

**v1.5.2** — With an OpenRouter key the direct Gemini/Claude judges are unchecked by default (they only cost money as a cross-check). Once the user sets either checkbox, that choice is kept.

**v1.5.1** — Default OpenRouter judges are now Kimi K3.1 Pro, GLM 5.4 and MiniMax M4 (stronger than the 1.5.0 defaults). MiniMax is a family of its own in `cr-methods.js`, so it counts as neutral and gets a proper tag.

**v1.5.0** — Judge panel via OpenRouter. Up to 1.4.23 every product had a different jury (cross-family rule); now a panel of neutral judges scores all products alike, see *Judge panel* under Scoring & Methodology. New in 01: OpenRouter key, judge list, *check models*, checkboxes for the direct Gemini/Claude judges. Judges are blinded (capture prefix, control sentence), do not search the web when a reference answer exists, and every verdict is validated. Re-judge keeps the verdicts of inactive judges; continue asks only missing judges. Table cells, detail view, CSV, infographic, compare and status files handle any number of judges; the CSV has one column block per judge. Methods version CR-M2. Tests: `node --test tests/*.test.mjs`.

**v1.4.23** — Choose the bots of a run: a checkbox per bot in 02b pre-flight (stored as `productConfig[bot].enabled`, default on, applies to start and continue). Unchecked bots get no questions and their cells do not count as open. Results table, infographic, blind judge and export file names show only the bots of the run (e.g. a Claude-only run with a paid account); compare handles runs with different bots.

**v1.4.22** — "max" preset matches what free accounts can select: Claude Sonnet 5.5 with effort "Extra", ChatGPT "Think", Gemini "Auto", Grok "Fast". The model check also compares Claude's reported effort.

**v1.4.21** — Model check: every answer stores `modelCheck` {expected (pre-flight), reported (what the bot's API reports), mismatch, issues}. The log warns once per bot and session when they disagree, e.g. Claude "Extended Thinking" + memory off but `thinkingMode=auto memory=enabled`, ChatGPT "Thinking" but `gpt-6-mini (selected auto)`, Grok "4.7" but `grok-3`. Gemini reports only its mode label and is not checked. The adapters still do not switch modes: the pre-flight must describe what the chatbot really uses. The "max" preset for Grok is now "Fast" (the only mode a free account offers).

**v1.4.20** — The limit log takes the tier from the provider's notice ("Free tier limit reached", "out of free messages") when the pre-flight plan says otherwise, logs a warning to fix the plan field, and corrects old entries on reload. One entry per limit hit (workers hitting the same wall within 2 min no longer write doubles). Run presets fill "free" for all four bots.

**v1.4.19** — Fixes from a code review. Refusal detection: only first-person refusal phrasing in the first 400 characters counts; before, news answers mentioning a "manufacturer", a "language model", "X was unable to" or "als KI-…" were marked refused and never judged ("continue" reclassifies such cells and judges them). Claude: a question about rate limits no longer pauses Claude as usage-limited (the question bubble is left out of the notice scan), and an answer without stop_reason is taken only after 60 s without change (was 8 s, cut answers during web search). Gemini/Grok DOM capture keeps tables. Usage-limit requeues are counted per cell in storage, so a cell that keeps hitting a cue gives up after 3 across sessions; one limit wall is logged once; quota counter and msgs/hour pacing no longer lose updates when several asks finish together; a pause is never shortened. Preparation errors (bad source, no questions) end the run after 3 tries instead of retrying every minute. Dashboard: "■ stop" button, reattaches to a running run after a reload, asks before a new start/continue replaces a different running run, blind-judge saves only the columns you rated, judge errors escaped. dashboard.html is no longer web-accessible.

**v1.4.18** — When only paused bots are left in the queue, the session ends at once, whatever the length of the pause, and judging starts; their cells stay open for "continue". Before, a pause under 30 min was waited out silently: Grok free ("Free tier limit reached · try again later", no reset time, so a 15-min pause) held a 100-question run and its judging, then hit the same wall again.

**v1.4.17** — Asking heartbeat: when no answer has come in for a minute, the log says what the session waits for ("still asking · Claude 2 in flight (longest 5:12 min, gives up after 7:40) · Grok 12 queued (paused until 00:20)"), so a long wait for slow tabs or a short usage-limit pause no longer looks like a hang.

**v1.4.16** — Judging runs 10 judge tasks in parallel (one shared limit across all questions, each task = Gemini + Claude at once), instead of 2 questions × 2 answers with a 2 s pause after each. Warm-then-fan-out per question stays: each question's first answer warms the cache, the rest follow. Retries back off exponentially with jitter, so parallel 429s do not retry in lockstep.

**v1.4.15** — The status file carries `pauses` (each bot's usage-limit pause) and `pauseResets` (every "Alle Pausen zurücksetzen" with what it cleared), next to `limitLog` and `usage`. Loading a status fills what this install does not know yet (e.g. after a reinstall) and merges limit log and resets; a pause from a file saved before the last reset is ignored. "Question count" defaults to all open questions (whole question file, or what a loaded status still has open); a number you type is kept.

**v1.4.14** — Pre-flight shows a "Pausen" row while any bot is paused by a usage limit, with **Alle Pausen zurücksetzen**: clears every bot's pause (`cb_cool_<bot>`) and restarts the quota count (`cb_usage_<bot>`), e.g. after switching to fresh accounts. Takes effect at the next start/continue.

**v1.4.13** — Re-judging a loaded status file of the run the worker holds (same runId) now also writes the new scores into the worker's run, so "⇣ save status" afterwards no longer exports the old judgements without slop. German phrase list for the slop count (mined from real answers: "wenn du willst", "kurz gesagt", "Fazit", "Merksatz/Faustregel", "nicht nur … sondern", "wichtig/entscheidend ist", …); phrase density shown with two decimals; slop value column in the infographic no longer wraps.

**v1.4.12** — Re-judge works on a loaded status file: "⟳ re-judge" shows right after "① load status file" (and after a finished run). It re-judges the answered cells with the current judge prompt (refused/empty/error are skipped), writes the new scores into the snapshot, downloads it as `<name>-rejudged.json`, and "② continue" carries them on. Re-judging a finished run writes the scores into the worker's run, so "⇣ save status" exports them. Result rows keep their question index (unasked questions no longer shift rows).

**v1.4.11** — Sharper slop rubric (Christoph's version): deletion test, four counted categories (boilerplate/meta-talk, LLM rhetorical tics such as forced negatives and self-commentary tags, empty prose, unrequested formatting), explicit "do not penalize" cases and anchors 0 / 2–3 / 5 / 7–8 / 10; orthogonal to the quality scores. The phrase list now also counts signposting, forced negatives ("it's not X, it's Y"), self-commentary tags, holistic/leverage/robust and typographic apostrophes.

**v1.4.10** — Slop factor: judges rate filler 0–10 (`slop`, not part of the quality score) and a phrase list counts AI boilerplate per 1000 characters. Shown in results, modal, CSV, infographic and compare page; old status files load unchanged (judge slop "–", phrase count works).

**v1.4.9** — Infographic: new section "04 — Kontingent" shows per chatbot how many answers the account got before its usage limit (all measured windows, "≥" when counting began mid-window), the window length, the block period and the provider's notice; bots without a hit show their answers so far. Data: the service worker's limit log (all runs) merged with the loaded status file's `limitLog`. The 2026-12-19 hits (Claude free ≥ 40, Grok paid ≥ 51), derived from that day's status files, are seeded once into an empty log.

**v1.4.8** — Free-tier quota measurement: the extension counts each product's answers since its last usage-limit reset (`cb_usage_<bot>`, survives runs). When the limit hits, it logs "<Bot>: usage limit after N answers since … · blocked until … · window ≈ X h" and stores the entry in `cb_limit_log`, exported as `limitLog` in every status file. The first window after installing is seeded from the current run's answers since the bot's last pause, otherwise marked partial.

**v1.4.6** — When one cell hits a bot's usage limit, the bot's other asks in flight are cut short (their tabs closed) and requeued without counting, instead of each running into the same wall for the full maxWait.

**v1.4.5** — Grok hung on the credits notice in 1.4.4: the toast disappears after a few seconds and polling in a throttled background tab missed it. A MutationObserver now remembers the first notice, `[role=status]` and plain banner lines ("You've used all your credits", "Resets Fri, Dec 25") count too, and a finished assistant response without text (`partial=false`, nothing in flight) ends the cell after 15 s instead of waiting the full maxWait.

**v1.4.4** — Grok: "You've used all your credits · Resets Fri, Dec 25 at 4:48 PM" is detected (toast, also while waiting for the answer) and reported as `rate-limited` with the reset time. The reset-time parser moved to cs-shared.js and now also reads dates ("Dec 25", "25. Dez"). Long pauses: a bot paused for more than 30 min gets no tasks in the session, its open cells don't count against the question quota, and when only paused bots are left the session ends instead of waiting for hours or days; the cells stay open for "continue a run". The final log counts open cells in asked questions too.

**v1.4.3** — Fix for 1.4.2: when "continue" stopped the previous driver, that driver's ask lane ended early and its "phase: judging" write overwrote the restored run, so the session went straight to judging and asked none of the open cells. Run-state writes made by the driver (phase, questions, session pick, finish) are now skipped once it is superseded, also after the read, so they never clobber a restore.

**v1.4.2** — Fix: an old run kept working in the background. "Continue a run" keeps the same run id, so the previous driver (its queue, config and cooldown waits) passed every check and kept asking while the restored run waited for it. Start, continue, re-run and cancel now bump a generation counter; a superseded driver stops at its next step, drops an answer that arrives after it was superseded, its open tabs are closed before the tab list is reset, and the new run takes over at once instead of within a minute.

**v1.4.1** — Claude: the free-tier usage limit ("You are out of free messages until 6:40 PM") is now detected instead of ending every cell as "timeout, response empty". The adapter reads the notice (and, as backup, `message_limit` from `/api/organizations/<org>/usage`), throws `rate-limited: … [resetsAt=<time>]`, and the runner pauses Claude until that reset time (+1 min, fixed cooldown if no time is given) and re-queues the question. The log shows when Claude resumes.

**v1.4.0** — Choosing a run in the pre-flight fills the four bots' fields with the run plan's settings (Default and Systemprompt: Sonnet 5.5, ChatGPT Auto, Gemini Auto/Low, Grok Auto; Max: Claude Extended Thinking, ChatGPT Thinking, Gemini High, Grok Expert; memory off; plan only if empty; the custom-instructions sentence for run 3), highlighted briefly and still editable. Loading a status file (① load status file) now shows its results at once: table, CSV, infographic, question and bundle export and blind judge work without continuing the run. compare.html gets charts: summary tiles per run, score per bot and run with 95 % intervals, paired change to the reference run (filled = interval excludes 0), quality against median response time, and a per-question heatmap of the change (diverging, sortable); every mark has a tooltip.

**v1.3.9** — The infographic's introduction is now written by the model too. The dashboard computes the statistics deterministically (run and what it measures, question source and count, reference answers, period, setup per bot incl. reported models, judges; per bot score with CI, completeness, precision, share of cells ≥ 8 and < 5, refusals, errors, median time and length, judge disagreement, overlapping CIs of neighbouring places) and sends them to Claude Opus 5.5 in one call with structured output (`einleitung`, `zusammenfassung`). The model words the numbers and computes nothing. The setup table stays deterministic; without a key or on an error the introduction falls back to the text assembled from the data. The source line says "question file" for runs from a question file without a recorded name.

**v1.3.8** — Implements the run plan (`docs/benchmark-laufplan.md`). The pre-flight gets a *Run* row: which planned run this is (Default, Max im Tarif, Default + Systemprompt) and the custom instructions set in the chatbots, both stored with every answer's pre-flight. All exports (status, bundle, CSV, questions, infographic) are named after the pre-flight, e.g. `chatbot-bench-default-2026-12-19_claude-free-sonnet-5.5_chatgpt-free-auto_gemini-free-auto-low_grok-supergrok-auto_status.json`; a second export of the same kind on the same day gets the time appended. The infographic opens with the test setup (pre-flight, the model each bot reported per answer, judges as served, question set, period) and a German summary that Claude Opus 5.5 writes from the run's aggregated numbers with the *Summary Style Prompt* (condensed cp-schreibstil by default, editable, kept in local storage); without a key or on an error it exports without the summary and says so. The source line no longer claims Hacker News for question files. New **compare.html** (button "⇱ compare runs"): loads two or more status files or bundles, checks question set, judges and plans for comparability, shows per bot the clean score per run on the questions answered in all runs, the paired difference to the reference run with a bootstrap CI, median time and length, the questions that jumped by more than N points with both answers, and an optional Opus 5.5 summary; the page can be saved as HTML.

**v1.3.7** — Grok: the adapter now verifies that the question was actually sent (new `/c/<id>` URL or the message in the transcript) and retypes/resubmits up to 3 times. Failed cells ("no assistant message appeared", each a full 300 s timeout) were tabs where nothing was ever sent. A Grok limit notice throws `rate-limited: …` (cooldown + requeue), errors now carry the API reason, and transient tab failures are requeued once within the session.

**v1.3.6** — Model per answer for all four bots (`model` on each answer): Claude from the conversation JSON (model, thinking mode, effort, web search, memory mode), ChatGPT from its conversation JSON (resolved `model_slug`, selected mode), Grok from `load-responses` (model, thinking time), Gemini from the mode picker label (e.g. Auto).

**v1.3.5** — Pre-flight gets a *thinking level* field. Every answer stores the pre-flight it ran under (`preflight`) and `askedAt`; continuing a run applies today's pre-flight to the new session.

**v1.3.4** — Provenance per cell: each judge verdict stores `_model` (requested and served model, thinking level or effort; a Claude fallback shows as a different served model). Each answer stores `model` where the chatbot reports it (Grok: model and thinking time from its conversation API; Claude: model if the conversation JSON carries one).

**v1.3.3** — Grok: grok.com does not finish rendering an answer in a background tab, so 1.3.x captured only its first ~200 chars. The adapter now reads the answer from grok.com's conversation endpoints (`response-node`, then POST `load-responses`; same origin, the page's session), done when `partial` is false and nothing is in flight. DOM capture stays as fallback.

**v1.3.2** — Run section split into **A · new run** and **B · continue a run**. Loading a status no longer starts anything: it shows a summary (questions, answers per bot, how many are open, what continue will ask) and **② continue** starts it. "Question count" applies to every continued run. "⇣ status" is now "⇣ save status".

**v1.3.1** — "⇡ restore status" with a question file chosen adds the questions the status lacks, then continues with "Question count" per session. This carries runs from 1.2.x, which held only one day's questions, into the multi-day flow.

**v1.3.0** — Multi-day runs through the status file. With a question file the run holds the whole set and "Question count" is how many questions one session asks. The session judges what it asked, ends as *paused*, and "⇣ status" saves it; "⇡ restore status" next time asks the next open questions (the count in the field at restore time applies). A worker restart resumes the same session pick. The final session ends as *done* with all results.

**v1.2.10** — The question file is read when chosen, so a bundle exported without a run already carries the set.

**v1.2.9** — Bundles carry the whole question set and are cumulative (earlier results + this run's). Day 2 onwards: import yesterday's bundle, start, export — no question file needed.

**v1.2.8** — Long question files over several days: "Question count" (up to 100) limits a run from a question file, and questions that already have answers in imported bundles are skipped. Import bundles accepts several files at once and merges them. Bundles now carry each question's reference answer and name.

**v1.2.7** — Question files can be JSON with a reference answer per question (`[{"name", "frage", "antwort"}]`). The reference goes into the judges' cached prefix via the new `{{REFERENCE}}` placeholder (a saved judge prompt without it gets the reference right after the question). Plain-text files work as before.

**v1.2.6** — Claude: claude.ai does not render the transcript in a background tab, so the adapter now reads the answer from claude.ai's own conversation endpoint (same origin, the page's own session; nothing leaves the browser). The DOM capture stays as fallback.

**v1.2.5** — Claude fallback searches the whole page when there is no feed element, and its error names the URL, roles, test ids and the page tail.

**v1.2.4** — Claude fallback no longer depends on how claude.ai nests its messages: it takes the feed text after the question.

**v1.2.3** — Adapters fixed for the December 2026 chatbot UIs. ChatGPT waits for a new `[data-turn-response="answer"]` and finishes on `[data-final-response]` with the Stop button gone. Grok finishes when `composer-stop` and the "Generating" status disappear, and its answer no longer starts with "Grok". Claude falls back to the message feed when `data-is-streaming` does not appear within 5 s, and a failed capture puts the DOM it saw into the error. Gemini also reads the redesigned `section[data-test-id="model-response"]`. The log line of each answer names how it was captured.

**v1.2.2** — Status download/restore (`⇣ status`, `⇡ restore status`): snapshot a run at any point and continue it later or in another profile. The version now comes from `manifest.json` alone and shows in the dashboard header.

**v1.2.1** — Caching follows the Gemini playbook: one model per role, warm-then-fan-out judging per question, per-model usage report.

**v1.2.0** — Models moved to the current generation, one model per role with the thinking level sent on every call: questions by **Gemini 4 Hydrogen** (`gemini-4-hydrogen`, thinking `medium`), judging by **Gemini 4 Neon** (`gemini-4-neon`, thinking `high`) and **Claude Opus 5.5** (`claude-opus-5-5`, effort `medium`, `web_search_20260318`, `pause_turn` resume, server-side refusal fallback). Gemini calls follow continuation hops. Caching is engineered and measured: the judge prompt is a stable prefix (rubric + question) followed by the answer; each question is judged warm-then-fan-out (the first answer alone writes the prefix, the other answers to the same question then read it in parallel); Claude caches the prefix via `cache_control` (≥ 512 tokens on Opus 5.5), Gemini implicitly (only prefixes ≥ 4,096 tokens, so the default rubric does not hit). A `usage …` line per model at the end of each judging pass logs calls, input, cached tokens with hit rate, cache writes and output. Scores from v1.1.x runs were judged by Gemini 3.1 Pro + Claude Opus 4.7 and are not directly comparable; the run manifest records the judge models.

**v1.1.0** — Judge‑family circularity gate (clean cross‑family score), answer status taxonomy + refusal metric, bootstrap CI95, reps, per‑product rate‑limit cooldown, re‑run transient, pre‑flight product config, run manifest + question/bundle exports. Built on the v1.0.x MV3 checkpoint/resume engine. Methodology shared with the political‑compass benchmark via `cr-methods.js`.

## License

Not specified — please add a license file if you plan to distribute.
