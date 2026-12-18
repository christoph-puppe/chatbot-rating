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

    const blockTags = ['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'PRE', 'BLOCKQUOTE'];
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
        .map(b => (b.textContent || "").trim())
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

  async function ask(question, { maxWaitMs = 300000 } = {}) {
    B.log("grok: locating composer…");
    const composer = await B.waitForSelector(SEL.composer, { timeoutMs: maxWaitMs });
    if (!composer) throw new Error("grok composer not found");

    B.log("grok: typing question…");
    await B.setComposerText(composer, question);
    await B.sleep(400);

    B.log("grok: submitting…");
    sawGenerating = false;
    const tStart = Date.now();
    let submitBtn = B.pickOne(SEL.submitBtn);

    while (submitBtn && (submitBtn.disabled || submitBtn.getAttribute("aria-disabled") === "true") && Date.now() - tStart < 5000) {
      await B.sleep(150);
      submitBtn = B.pickOne(SEL.submitBtn);
    }

    if (submitBtn) {
      B.realClick(submitBtn);
    } else {
      composer.focus();
      composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
    }

    B.log("grok: waiting for assistant message…");
    // Wait for either the explicit message wrapper or the markdown body
    const msg = await B.waitForSelector([SEL.assistantMsg, SEL.msgBody], { timeoutMs: Math.max(0, maxWaitMs - (Date.now() - tStart)) });
    if (!msg) throw new Error("grok: no assistant message appeared");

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

    if (lastText.length < 1) throw new Error(`grok: timeout, response empty`);
    const ms = Date.now() - tStart;
    B.log(`grok: timeout after ${ms}ms, ${lastText.length} chars`);
    return { answer: lastText, durationMs: ms };
  }

  window.__BENCH__.adapter = { name: "grok", ask };
  B.log("grok adapter ready (fresh-tab)");
})();