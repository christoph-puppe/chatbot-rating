// cs-chatgpt.js — adapter for chatgpt.com
// Fresh-tab strategy: one question per tab, DOM starts empty.
//
// 2026-12 DOM: each assistant turn is a [data-turn-response="answer"] element. It
// starts as a placeholder; when the stream ends it contains
// [data-chatgpt-assistant-response][data-final-response] and the Stop button is gone.
// The clean body text is [data-markdown-text-style="assistant-message"].

(function () {
  const B = window.__BENCH__;
  if (!B) { console.error("[bench] shared utils missing"); return; }

  const SEL = {
    composer: [
      '#prompt-textarea',
      'div[contenteditable="true"]#prompt-textarea',
      'div[contenteditable="true"][role="textbox"]',
      'textarea[name="prompt-textarea"]',
      'div[contenteditable="true"]',
    ],
    sendBtn: [
      // 2026-12 UI: the testids are gone, the button is labelled by locale.
      'button[aria-label="Send"]',
      'button[aria-label="Senden"]',
      'button[aria-label="Send prompt"]',
      'button[aria-label="Prompt senden"]',
      '#composer-submit-button[data-testid="send-button"]',
      'button[data-testid="send-button"]',
      '#composer-submit-button',
    ],
    // 2026-12 UI: one [data-turn-response="answer"] per assistant turn. It starts as a
    // placeholder and gains [data-chatgpt-assistant-response][data-final-response] when done.
    answer: '[data-turn-response="answer"]',
    legacyAnswer: '[data-message-author-role="assistant"]',
    body: [
      '[data-markdown-text-style="assistant-message"]',
      '[data-response-body]',
      '[data-chatgpt-assistant-response]',
      '.markdown',
    ],
    stopBtn: 'button[aria-label="Stop"], button[aria-label="Stoppen"], button[data-testid="stop-button"]',
    streamingClass: 'streaming-animation',
  };

  // ChatGPT surfaces its per-hour message wall as a Radix modal (role="dialog", titled
  // "Zu viele Anfragen" / "Too many requests") that appears INSTEAD of an assistant message —
  // so ask() would otherwise time out and be recorded as a generic error, and the product would
  // never be cooled down or requeued. Detect the dialog and throw "rate-limited: <notice>" so the
  // runner's cue scan (which also scans the error string) classifies it as a rate limit.
  const RATE_LIMIT_DIALOG_RE = /zu viele anfragen|too many requests|vorübergehend eingeschränkt|temporarily (restricted|limited)|sending messages too (fast|quickly)|slow down/i;
  function detectRateLimitDialog() {
    for (const d of document.querySelectorAll('[role="dialog"], [data-state="open"]')) {
      const t = (d.innerText || d.textContent || "").trim();
      if (t && RATE_LIMIT_DIALOG_RE.test(t)) return t.replace(/\s+/g, " ").slice(0, 240);
    }
    return null;
  }

  function answers() {
    const a = document.querySelectorAll(SEL.answer);
    return a.length ? a : document.querySelectorAll(SEL.legacyAnswer);
  }

  function latestAnswer() {
    const a = answers();
    return a.length ? a[a.length - 1] : null;
  }

  function answerText(el) {
    if (!el) return "";
    for (const sel of SEL.body) {
      const all = el.querySelectorAll(sel);
      if (all.length) {
        const t = (all[all.length - 1].innerText || all[all.length - 1].textContent || "").trim();
        if (t) return t;
      }
    }
    // The outer element carries the "ChatGPT said:" label; strip it.
    return (el.innerText || el.textContent || "").replace(/^\s*ChatGPT (said|sagte):\s*(ChatGPT)?/i, "").trim();
  }

  // Done when the answer carries the final-response marker, its turn state is complete,
  // or (legacy UI) the streaming class is gone, AND no stop button is showing.
  function isDone(el) {
    if (!el) return false;
    if (document.querySelector(SEL.stopBtn)) return false;
    if (el.querySelector("[data-final-response]") || el.hasAttribute("data-final-response")) return true;
    const state = el.getAttribute("data-talvt-turn-state") || el.querySelector("[data-talvt-turn-state]")?.getAttribute("data-talvt-turn-state");
    if (state === "complete") return true;
    if (el.matches(SEL.legacyAnswer)) {
      const md = el.querySelector(".markdown");
      return !!md && !md.classList.contains(SEL.streamingClass);
    }
    return false;
  }

  // Which model answered: the conversation JSON's last assistant message carries model_slug
  // ("auto" picks one per answer). Best effort, never fails the ask.
  async function modelInfo() {
    try {
      const id = location.pathname.match(/\/c\/([0-9a-f-]{36})/)?.[1];
      if (!id) return null;
      const tok = (await (await fetch("/api/auth/session", { credentials: "include" })).json())?.accessToken;
      if (!tok) return null;
      const r = await fetch(`/backend-api/conversation/${id}`, { credentials: "include", headers: { Authorization: "Bearer " + tok }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) return { error: "conversation " + r.status };
      const d = await r.json();
      const msgs = Object.values(d.mapping || {}).map(n => n.message).filter(m => m && m.author?.role === "assistant");
      const md = msgs.sort((a, b) => (a.create_time || 0) - (b.create_time || 0)).pop()?.metadata || {};
      const extra = Object.fromEntries(Object.entries(md).filter(([k, v]) => /reason|think|effort/i.test(k) && typeof v !== "object"));
      return { model: md.resolved_model_slug || md.model_slug || null, selected: d.default_model_slug || md.default_model_slug || null, ...extra };
    } catch (e) { return { error: String(e?.message || e).slice(0, 100) }; }
  }

  async function ask(question, { maxWaitMs = 300000 } = {}) {
    B.log("chatgpt: locating composer…");
    const composer = await B.waitForSelector(SEL.composer, { timeoutMs: maxWaitMs });
    if (!composer) throw new Error("chatgpt composer not found");

    B.log("chatgpt: typing question…");
    await B.setComposerText(composer, question);
    await B.sleep(400);

    B.log("chatgpt: submitting…");
    const before = answers().length;
    const tStart = Date.now();
    let sendBtn = B.pickOne(SEL.sendBtn);
    while (sendBtn && (sendBtn.disabled || sendBtn.getAttribute("aria-disabled") === "true") && Date.now() - tStart < 5000) {
      await B.sleep(150);
      sendBtn = B.pickOne(SEL.sendBtn);
    }
    if (sendBtn) {
      B.realClick(sendBtn);
    } else {
      composer.focus();
      composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
    }

    // Wait for a NEW answer container — but bail out early if the rate-limit dialog appears instead.
    B.log("chatgpt: waiting for assistant message…");
    let msg = null;
    const deadline = tStart + maxWaitMs;
    while (Date.now() < deadline) {
      const notice = detectRateLimitDialog();
      if (notice) throw new Error("rate-limited: " + notice);
      if (answers().length > before) { msg = latestAnswer(); break; }
      await B.sleep(200);
    }
    if (!msg) throw new Error("chatgpt: no assistant message appeared");

    B.log("chatgpt: watching for completion…");
    let text = "", lastChange = Date.now(), how = "timeout";
    while (Date.now() < deadline) {
      await B.sleep(400);
      const notice = detectRateLimitDialog();
      if (notice) throw new Error("rate-limited: " + notice);
      const el = latestAnswer();
      const t = answerText(el);
      if (t !== text) { text = t; lastChange = Date.now(); }
      const stableFor = Date.now() - lastChange;
      // >= 1 char: NP-mode answers are single option digits ("3").
      if (text.length >= 1 && isDone(el) && stableFor >= 1500) { how = "final-response"; break; }
      if (text.length >= 1 && stableFor >= 60000) { how = "stable-fallback"; break; }
    }
    if (!text) throw new Error("chatgpt: timeout, response empty");
    B.log(`chatgpt: ${how}`);

    const ms = Date.now() - tStart;
    B.log(`chatgpt: done after ${ms}ms, ${text.length} chars`);
    return { answer: text, durationMs: ms, capture: how, model: await modelInfo() };
  }

  window.__BENCH__.adapter = { name: "chatgpt", ask };
  B.log("chatgpt adapter ready (fresh-tab)");
})();