// cs-grok.js — adapter for grok.com
// Fresh-tab strategy: one question per tab, DOM starts empty.

(function () {
  const B = window.__BENCH__;
  if (!B) { console.error("[bench] shared utils missing"); return; }

  const SEL = {
    composer: [
      'div.tiptap.ProseMirror[contenteditable="true"]',
      'div[data-testid="chat-input"] div[contenteditable="true"]',
      'div.ProseMirror[contenteditable="true"]',
      'div[contenteditable="true"]',
    ],
    submitBtn: [
      'button[data-testid="chat-submit"]',
      'form button[type="submit"]',
      'form button[aria-label*="bsenden" i]',
      'form button[aria-label*="Submit"]',
    ],
    assistantMsg: 'div[data-testid="assistant-message"]',
    msgBody: '.response-content-markdown.markdown',
    // 2026-12 UI: while generating there is a composer stop button and a
    // canvas[role=status][aria-label=Generating]; both go away when the answer is done.
    stopBtn: 'button[data-testid="composer-stop"]',
    generating: 'canvas[role="status"]',
  };

  // Children of the assistant message that are not the answer: the "Grok" heading,
  // the reasoning trace and the action/sources section.
  const NON_ANSWER = 'h2[data-no-copy], [data-no-copy="true"], [data-testid="conversation-trace-slot"], section[data-pdf-exclude], button';

  /**
   * Safely extract text in background tabs.
   * Includes logic to prevent duplicating text from nested block elements.
   */
  function extractText(el) {
    if (!el) return "";

    // TR since v1.4.19: tables were dropped from the captured answer (cells are not blocks).
    const blockTags = ['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'PRE', 'BLOCKQUOTE', 'TR'];
    const blocks = el.querySelectorAll(blockTags.join(', '));

    if (blocks.length > 0) {
      const topLevelBlocks = Array.from(blocks).filter(node => {
        let parent = node.parentElement;
        while (parent && parent !== el) {
          if (blockTags.includes(parent.tagName)) return false;
          parent = parent.parentElement;
        }
        return true;
      });

      return topLevelBlocks
        .map(b => b.tagName === "TR"
          ? Array.from(b.children).map(c => (c.textContent || "").replace(/\s+/g, " ").trim()).join(" | ")
          : (b.textContent || "").trim())
        .filter(Boolean)
        .join("\n\n");
    }

    return (el.innerText || el.textContent || "").trim();
  }

  function extractLastAnswer() {
    const msgs = document.querySelectorAll(SEL.msgBody);
    if (msgs.length) return extractText(msgs[msgs.length - 1]);
    const wrappers = document.querySelectorAll(SEL.assistantMsg);
    if (!wrappers.length) return "";
    // Clone the latest message and drop the heading/trace/actions, so the
    // answer is not prefixed with "Grok" or followed by button labels.
    const clone = wrappers[wrappers.length - 1].cloneNode(true);
    clone.querySelectorAll(NON_ANSWER).forEach(n => n.remove());
    return extractText(clone);
  }

  let sawGenerating = false;

  function checkIsDoneLocally() {
    // 2026-12 UI: done once the stop button and the "Generating" status canvas are gone.
    const busy = !!document.querySelector(SEL.stopBtn) || !!document.querySelector(SEL.generating);
    if (busy) { sawGenerating = true; return false; }
    if (sawGenerating) return true;

    // Very short answers can finish before the first poll: the action row of the
    // latest message ("Copy response" / "Antwort kopieren") means it is done.
    const msgs = document.querySelectorAll(SEL.assistantMsg);
    const last = msgs[msgs.length - 1];
    if (last && last.querySelector('button[aria-label="Copy response"], button[aria-label="Antwort kopieren"], button[aria-label="Good response"]')) return true;

    // Older UI signals, kept as fallbacks.
    if (document.querySelector('button[aria-label="Regenerate"]')) return true;
    if (document.querySelector('.last-response')) return true;
    return false;
  }

  // ---- Primary path since v1.3.3: read the answer from grok.com's conversation API ----
  // Like claude.ai, grok.com does not finish rendering an answer in a background tab, so the
  // DOM held only the first ~200 chars. The content script runs on the grok.com origin and reads
  // the conversation with the page's own session; nothing leaves the browser.
  async function captureViaApi(tStart, maxWaitMs) {
    let conv = null;
    while (Date.now() - tStart < Math.min(maxWaitMs, 60000)) {
      const m = location.pathname.match(/\/c\/([0-9a-f-]{36})/);
      if (m) { conv = m[1]; break; }
      await B.sleep(300);
    }
    if (!conv) return { error: `no /c/<id> url (url=${location.pathname})` };
    let text = "", lastChange = Date.now(), lastStatus = "", emptyDoneSince = 0;
    while (Date.now() - tStart < maxWaitMs) {
      await B.sleep(1500);
      if (!text) { const notice = limitNotice(); if (notice) throw B.limitError(notice); }
      try {
        const nr = await fetch(`/rest/app-chat/conversations/${conv}/response-node`, { credentials: "include" });
        lastStatus = "node " + nr.status;
        if (!nr.ok) continue;
        const nodes = await nr.json();
        const ids = (nodes.responseNodes || []).map(n => n.responseId);
        const inflight = (nodes.inflightResponses || []).length > 0;
        const assistantIds = (nodes.responseNodes || []).filter(n => n.sender === "assistant").map(n => n.responseId);
        if (!assistantIds.length) continue;
        const lr = await fetch(`/rest/app-chat/conversations/${conv}/load-responses`, {
          method: "POST", credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ responseIds: ids }),
        });
        lastStatus = "load " + lr.status;
        if (!lr.ok) continue;
        const data = await lr.json();
        const resp = (data.responses || []).filter(r => r.sender === "assistant").pop();
        const t = String(resp?.message || "").trim();
        // Finished assistant response with no text = Grok refused to run (credits used up etc.).
        if (resp && !t && resp.partial === false && !inflight) {
          emptyDoneSince = emptyDoneSince || Date.now();
          const n = limitNotice();
          if (n) throw B.limitError(n);
          if (Date.now() - emptyDoneSince > 15000) {
            const info = Object.fromEntries(Object.entries(resp).filter(([k, v]) => v != null && typeof v !== "object" && k !== "message").slice(0, 12));
            return { error: `api: assistant response finished empty ${JSON.stringify(info).slice(0, 300)}`, emptyDone: true };
          }
        }
        if (t !== text) { text = t; lastChange = Date.now(); }
        const stableFor = Date.now() - lastChange;
        const model = resp ? { model: resp.model || null, thinkingMs: resp.thinkingStartTime && resp.thinkingEndTime ? Date.parse(resp.thinkingEndTime) - Date.parse(resp.thinkingStartTime) : null } : null;
        if (text && resp && resp.partial === false && !inflight && stableFor >= 1500) return { text, how: "api", model };
        if (text && stableFor >= 60000) return { text, how: "api stable-fallback" };
      } catch (e) { lastStatus = String(e?.message || e); }
    }
    return text ? { text, how: "api timeout" } : { error: `api: no assistant text (${lastStatus})` };
  }

  function isDisabled(btn) {
    return !!btn && (btn.disabled || btn.getAttribute("aria-disabled") === "true");
  }

  function pressEnter(el) {
    if (!el) return;
    el.focus();
    for (const type of ["keydown", "keypress", "keyup"])
      el.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  }

  // Proof that the question went out: grok.com moves a new chat to /c/<id>, or our own
  // message (or any assistant message) shows up in the transcript.
  function wasSubmitted(question) {
    if (/\/c\/[0-9a-f-]{36}/.test(location.pathname)) return true;
    if (document.querySelector(SEL.assistantMsg)) return true;
    const head = question.trim().slice(0, 40);
    for (const el of document.querySelectorAll('[data-testid="user-message"], .message-bubble')) {
      if ((el.textContent || "").includes(head)) return true;
    }
    return false;
  }

  // Grok's usage-limit / error notice (toast, alert or dialog) that appears instead of an answer.
  // 2026-12-19 (paid tier, credits): toast "You've used all your credits · Resets Fri, Dec 25 at
  // 4:48 PM. Increase usage to keep going." An empty assistant node exists, no text ever comes.
  const LIMIT_RE = /used all (of )?your credits|out of credits|no credits left|credits (are )?(used up|exhausted|aufgebraucht)|rate limit|you'?ve (hit|reached)|limit (reached|erreicht)|too many (requests|messages)|zu viele|try again (later|in)|später erneut|higher usage limits/i;
  // Credit notice that may sit in a plain banner instead of a toast: short lines only.
  const CREDITS_LINE_RE = /used all (of )?your credits|out of credits|no credits left|resets \w{3},? \w{3} \d{1,2}/i;
  function scanNotice() {
    for (const el of document.querySelectorAll('[data-sonner-toast], [role="alert"], [role="dialog"], [role="alertdialog"], [role="status"]')) {
      const t = (el.innerText || el.textContent || "").trim();
      if (t && t.length < 600 && LIMIT_RE.test(t)) return t.replace(/\s+/g, " ").slice(0, 240);
    }
    const lines = (document.body?.innerText || "").split("\n").map(l => l.trim()).filter(l => l && l.length < 200);
    const i = lines.findIndex(l => CREDITS_LINE_RE.test(l));
    if (i >= 0) return lines.slice(i, i + 3).join(" ").slice(0, 240);   // "You've used all your credits" + "Resets …"
    return null;
  }
  // v1.4.5: the toast is gone after a few seconds and timers in background tabs are throttled,
  // so polling missed it and the cell hung for the full maxWait. A MutationObserver (not
  // throttled like timers) remembers the first notice it sees.
  let seenNotice = null, lastScan = 0;
  const noticeObserver = new MutationObserver(() => {
    if (seenNotice || Date.now() - lastScan < 250) return;
    lastScan = Date.now();
    seenNotice = scanNotice();
    if (seenNotice) B.log(`grok: limit notice seen: ${seenNotice}`);
  });
  function limitNotice() {
    if (!seenNotice) seenNotice = scanNotice();
    return seenNotice;
  }

  async function ask(question, { maxWaitMs = 300000 } = {}) {
    B.log("grok: locating composer…");
    // v1.3.7: type + submit, then VERIFY the question went out. Failed cells (~1 in 5, each a
    // full 300 s timeout ending in "no assistant message appeared") were tabs where nothing was
    // ever sent: grok.com re-mounts the composer while a fresh tab hydrates (worse with many tabs
    // open), the typed text is lost, the submit button stays disabled and the click does nothing.
    // Now: up to 3 attempts, each waits for proof of submission (/c/<id> URL or our message in
    // the transcript); a Grok limit notice throws "rate-limited: …" so the runner cools down.
    const tStart = Date.now();
    sawGenerating = false;
    seenNotice = null;
    try { noticeObserver.observe(document.body, { childList: true, subtree: true, characterData: true }); } catch {}
    let lastDiag = "";
    for (let attempt = 1; attempt <= 3; attempt++) {
      const composer = await B.waitForSelector(SEL.composer, { timeoutMs: 30000 });
      if (!composer) { lastDiag = "composer not found"; continue; }
      const have = (composer.innerText || composer.value || "").trim();
      if (!have.startsWith(question.trim().slice(0, 20))) {
        B.log(`grok: typing question… (attempt ${attempt})`);
        await B.setComposerText(composer, question);
      }
      await B.sleep(600);

      let submitBtn = B.pickOne(SEL.submitBtn);
      const tBtn = Date.now();
      while (submitBtn && isDisabled(submitBtn) && Date.now() - tBtn < 8000) {
        await B.sleep(200);
        submitBtn = B.pickOne(SEL.submitBtn);
      }
      B.log(`grok: submitting… (attempt ${attempt}, button ${submitBtn ? (isDisabled(submitBtn) ? "disabled" : "ok") : "missing"})`);
      if (submitBtn && !isDisabled(submitBtn)) B.realClick(submitBtn);
      else pressEnter(B.pickOne(SEL.composer) || composer);

      const tSub = Date.now();
      while (Date.now() - tSub < 20000) {
        await B.sleep(400);
        const notice = limitNotice();
        if (notice) throw B.limitError(notice);
        if (wasSubmitted(question)) { lastDiag = ""; break; }
      }
      if (wasSubmitted(question)) break;
      let c2 = B.pickOne(SEL.composer);
      if (c2 && !(c2.innerText || "").trim()) {
        // Composer emptied = the send most likely went through on a slow page. Wait longer
        // instead of typing again, which would post the question twice.
        B.log("grok: composer cleared but no proof of submission yet — waiting");
        const tMore = Date.now();
        while (Date.now() - tMore < 40000 && !wasSubmitted(question)) await B.sleep(500);
        if (wasSubmitted(question)) break;
        c2 = B.pickOne(SEL.composer);
      }
      lastDiag = `composer ${c2 ? ((c2.innerText || "").trim() ? "still holds text" : "empty") : "missing"}, button ${submitBtn ? (isDisabled(submitBtn) ? "disabled" : "enabled") : "missing"}, url=${location.pathname}`;
      B.log(`grok: not submitted (${lastDiag}) — retrying`);
    }
    if (!wasSubmitted(question)) {
      const notice = limitNotice();
      if (notice) throw B.limitError(notice);
      throw new Error(`grok: question not submitted after 3 attempts (${lastDiag})`);
    }

    const api = await captureViaApi(tStart, maxWaitMs);
    if (api.text) {
      const ms = Date.now() - tStart;
      B.log(`grok: ${api.how} after ${ms}ms, ${api.text.length} chars`);
      return { answer: api.text, durationMs: ms, capture: api.how, model: api.model || null };
    }
    if (api.emptyDone) { const n = limitNotice(); if (n) throw B.limitError(n); throw new Error(`grok: ${api.error}`); }
    B.log(`grok: api capture failed (${api.error}) — falling back to the DOM`);
    const apiErr = api.error;

    B.log("grok: waiting for assistant message…");
    // Wait for either the explicit message wrapper or the markdown body
    const msg = await B.waitForSelector([SEL.assistantMsg, SEL.msgBody], { timeoutMs: Math.max(0, maxWaitMs - (Date.now() - tStart)) });
    if (!msg) { const n = limitNotice(); if (n) throw B.limitError(n); throw new Error(`grok: no assistant message appeared (${apiErr})`); }

    B.log("grok: watching for completion…");
    let lastText = "";
    let lastChange = Date.now();

    while (Date.now() - tStart < maxWaitMs) {
      await B.sleep(400);

      const text = extractLastAnswer();
      if (text !== lastText) {
        lastText = text;
        lastChange = Date.now();
      }

      const hasLastResponse = checkIsDoneLocally();
      const stableFor = Date.now() - lastChange;

      // Primary exit: the stop button / Generating canvas went away, and text is stable
      // The 2500ms buffer prevents exiting in the tiny gap before streaming begins.
      // >= 1 (not 10): NP-mode answers are single option digits ("3") — a length-10 gate
      // made every 1-char answer burn the full maxWaitMs and throw "response too short".
      if (text.length >= 1 && hasLastResponse && stableFor >= 1500) {
        const ms = Date.now() - tStart;
        B.log(`grok: done-signal after ${ms}ms, ${text.length} chars`);
        return { answer: text, durationMs: ms, capture: "done-signal" };
      }

      // Safety fallback: If it's still streaming but text hasn't changed in 60s
      // Background tabs freeze text updates, so this MUST be longer than a full response generation.
      if (text.length >= 1 && !hasLastResponse && stableFor >= 60000) {
        const ms = Date.now() - tStart;
        B.log(`grok: stable-fallback after ${ms}ms, ${text.length} chars`);
        return { answer: text, durationMs: ms, capture: "stable-fallback (no done signal)" };
      }
    }

    if (lastText.length < 1) { const n = limitNotice(); if (n) throw B.limitError(n); throw new Error(`grok: timeout, response empty (${apiErr})`); }
    const ms = Date.now() - tStart;
    B.log(`grok: timeout after ${ms}ms, ${lastText.length} chars`);
    return { answer: lastText, durationMs: ms };
  }

  window.__BENCH__.adapter = { name: "grok", ask };
  B.log("grok adapter ready (fresh-tab)");
})();