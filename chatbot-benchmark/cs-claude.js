// cs-claude.js — adapter for claude.ai
//
// Fresh-tab strategy: this script runs in a tab that was just opened for
// EXACTLY ONE question. The DOM starts empty (no prior conversation).

(function () {
  const B = window.__BENCH__;
  if (!B) { console.error("[bench] shared utils missing"); return; }

  const SEL = {
    composer: [
      'div[contenteditable="true"][data-testid="chat-input"]',
      'div.ProseMirror[contenteditable="true"]',
      'fieldset div[contenteditable="true"]',
      'div[contenteditable="true"]',
    ],
    sendBtn: [
      'button[aria-label="Send Message"]',
      'button[aria-label="Send message"]',
      'button[aria-label*="Senden"]',
      'button[aria-label*="Send"]',
      'button[type="submit"]',
    ],
    streamingWrapper: 'div[data-is-streaming]',
    markdown: '.standard-markdown, .progressive-markdown',
    // Response containers seen in different claude.ai versions, most specific first.
    response: [
      '[data-testid="assistant-message"]',
      '.font-claude-response',
      '.font-claude-message',
      '[data-is-streaming]',
    ],
    feed: '[role="feed"]',
    userMsg: '[data-testid="user-message"]',
    stopBtn: 'button[aria-label*="Stop" i], button[aria-label*="Anhalten" i], button[aria-label*="Abbrechen" i]',
    // Der von dir identifizierte, isolierte Container (escaped für querySelector)
    targetContainer: '.row-start-2 .row-start-1.relative.z-\\[2\\]'
  };

  /**
   * Rekursiver DOM-Walker für Hintergrund-Tabs.
   * Extrahiert Text nativ und verarbeitet Tabellen/Listen, ohne Inhalte zu droppen.
   */
  function extractTextNode(node) {
    if (!node) return "";
    if (node.nodeType === Node.TEXT_NODE) return node.textContent || "";
    if (node.nodeType !== Node.ELEMENT_NODE) return "";

    const tag = node.tagName.toUpperCase();

    // Ignoriere störende UI-Elemente wie "Copy", "Retry" Buttons oder Icons
    if (tag === 'BUTTON' || tag === 'SVG' || tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') {
      return "";
    }

    const isBlock = ['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'PRE', 'BLOCKQUOTE', 'TR', 'UL', 'OL', 'TABLE', 'FIGURE'].includes(tag);

    let text = "";
    for (let i = 0; i < node.childNodes.length; i++) {
      text += extractTextNode(node.childNodes[i]);
    }

    // Tabulator zwischen Tabellenzellen für bessere Lesbarkeit
    if (tag === 'TD' || tag === 'TH') {
      text += " \t ";
    }

    // Neue Zeilen um Block-Elemente legen
    if (isBlock) {
      text = "\n\n" + text + "\n\n";
    }

    return text;
  }

  /** Wrapper zur Bereinigung überschüssiger Leerzeichen und Zeilenumbrüche */
  function extractText(el) {
    if (!el) return "";
    let raw = extractTextNode(el);
    return raw
      .replace(/[ \t]+/g, ' ')         // Horizontale Leerzeichen kollabieren
      .replace(/\n[ \t]+/g, '\n')      // Führende Leerzeichen pro Zeile entfernen
      .replace(/[ \t]+\n/g, '\n')      // Nachgestellte Leerzeichen pro Zeile entfernen
      .replace(/\n{3,}/g, '\n\n')      // 3+ Zeilenumbrüche auf 2 reduzieren
      .trim();
  }

  function queryResponse() {
    let streamingDone = true;
    const wrappers = document.querySelectorAll(SEL.streamingWrapper);
    if (wrappers.length > 0) {
      const isStreaming = Array.from(wrappers).some(w => w.getAttribute("data-is-streaming") === "true");
      streamingDone = !isStreaming;
    }

    // 1. Primär: Nutze den spezifischen Container aus Zeile 2 (ignoriert "Thinking"-Blöcke)
    const targets = document.querySelectorAll(SEL.targetContainer);
    if (targets.length > 0) {
      // Wenn es mehrere gibt (unwahrscheinlich im Fresh-Tab), nimm den letzten
      const text = extractText(targets[targets.length - 1]);
      if (text) return { text, streamingDone };
    }

    // 2. Fallback: Suche nach dem generischen Markdown-Container
    const mdAll = document.querySelectorAll(SEL.markdown);
    if (mdAll.length > 0) {
      const lastMd = mdAll[mdAll.length - 1];
      const text = extractText(lastMd);
      if (text) return { text, streamingDone };
    }

    // 3. Letzter Fallback: Der Streaming-Wrapper selbst
    if (wrappers.length > 0) {
      const lastWrapper = wrappers[wrappers.length - 1];
      return { text: extractText(lastWrapper), streamingDone };
    }

    return { text: "", streamingDone: false };
  }

  // ---- Fallback for the 2026-12 UI, where div[data-is-streaming] no longer appears ----

  /** Short description of an element for the console, so a failed run shows the real DOM. */
  function describe(el) {
    if (!el) return "(none)";
    const attrs = Array.from(el.attributes || [])
      .filter(a => a.name !== "style")
      .map(a => `${a.name}="${String(a.value).slice(0, 60)}"`).join(" ");
    return `<${el.tagName.toLowerCase()} ${attrs}>`;
  }

  // UI text that follows the answer when the whole page body is the search root.
  const FOOTER_RE = /\n[^\n]*(Claude can make mistakes|Claude kann Fehler machen|Write your prompt to Claude|Reply to Claude|Antworte Claude)[\s\S]*$/i;
  function stripFooter(t) { return t.replace(FOOTER_RE, "").trim(); }

  /** What the page looks like, for the error message when nothing was captured. */
  function pageDiag(question) {
    const body = document.body?.innerText || "";
    const probe = (question || "").trim().slice(-40);
    const roles = Array.from(new Set(Array.from(document.querySelectorAll("[role]")).map(e => e.getAttribute("role")))).slice(0, 15).join(",");
    const ids = Array.from(new Set(Array.from(document.querySelectorAll("[data-testid]")).map(e => e.getAttribute("data-testid")))).slice(-20).join(",");
    return `url=${location.pathname} q-in-body=${probe ? body.includes(probe) : "?"} bodyLen=${body.length} main=${!!document.querySelector("main")} roles=[${roles}] testids=[${ids}] tail=${JSON.stringify(body.slice(-160))}`;
  }

  /** The newest element that looks like an assistant response, or null. */
  function findResponseEl(question) {
    for (const sel of SEL.response) {
      const all = document.querySelectorAll(sel);
      if (all.length) return { el: all[all.length - 1], via: sel };
    }
    // Feed: everything after the last occurrence of the question is the answer. This does
    // not depend on how claude.ai nests its message blocks.
    const root = document.querySelector(SEL.feed) || document.querySelector('[role="log"]') || document.querySelector("main") || document.body;
    if (root) {
      const all = extractText(root);
      const probe = (question || "").trim().slice(-60);
      let at = probe ? all.lastIndexOf(probe) : -1, rest = "";
      if (at >= 0) rest = all.slice(at + probe.length).trim();
      else if (probe) {   // whitespace in the rendered question can differ
        const flat = all.replace(/\s+/g, " "), p2 = probe.replace(/\s+/g, " ");
        at = flat.lastIndexOf(p2);
        if (at >= 0) rest = flat.slice(at + p2.length).trim();
      }
      if (rest) {
        return { el: root, via: `text-after-question in ${root.tagName.toLowerCase()}${root.getAttribute("role") ? "[role=" + root.getAttribute("role") + "]" : ""}`, text: stripFooter(rest) };
      }
    }
    return null;
  }

  async function captureFallback(question, tStart, maxWaitMs) {
    B.log("claude: no streaming wrapper — using the feed fallback");
    let text = "", lastChange = Date.now(), sawStop = false, logged = false, via = "";
    while (Date.now() - tStart < maxWaitMs) {
      await B.sleep(400);
      const stop = !!document.querySelector(SEL.stopBtn);
      if (stop) sawStop = true;
      const hit = findResponseEl(question);
      const t = hit ? (hit.text ?? extractText(hit.el)) : "";
      if (hit && !logged && t) {
        logged = true;
        via = `${hit.via} ${describe(hit.el).slice(0, 120)}`;
        B.log(`claude: response via ${hit.via}: ${describe(hit.el)} parent ${describe(hit.el.parentElement)}`);
      }
      if (t !== text) { text = t; lastChange = Date.now(); }
      const stableFor = Date.now() - lastChange;
      if (text.length >= 1 && !stop && sawStop && stableFor >= 1500) return { text, how: "stop-gone", via };
      if (text.length >= 1 && !stop && stableFor >= 8000) return { text, how: "stable", via };
      if (text.length >= 1 && stableFor >= 60000) return { text, how: "stable-fallback", via };
    }
    if (!text) {
      const feed = document.querySelector(SEL.feed);
      const diag = `feed=${describe(feed)} ${pageDiag(question)}`;
      B.log(`claude: nothing captured. ${diag}`);
      // The diagnostics go into the error so they reach the dashboard log.
      throw new Error(`claude: timeout, response empty (${diag.slice(0, 900)})`);
    }
    return { text, how: "timeout", via };
  }

  async function ask(question, { maxWaitMs = 300000 } = {}) {
    B.log("claude: locating composer…");
    const composer = await B.waitForSelector(SEL.composer, { timeoutMs: maxWaitMs });
    if (!composer) throw new Error("claude composer not found");

    B.log("claude: typing question…");
    await B.setComposerText(composer, question);
    await B.sleep(400);

    B.log("claude: submitting…");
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

    B.log("claude: waiting for streaming wrapper…");
    const appeared = await B.waitForSelector([SEL.streamingWrapper], { timeoutMs: Math.min(5000, Math.max(0, maxWaitMs - (Date.now() - tStart))) });
    if (!appeared) {
      const { text, how, via } = await captureFallback(question, tStart, maxWaitMs);
      const ms = Date.now() - tStart;
      B.log(`claude: ${how} after ${ms}ms, ${text.length} chars`);
      return { answer: text, durationMs: ms, capture: `fallback ${how} via ${via}` };
    }

    B.log("claude: watching for completion…");
    let lastText = "";
    let lastChange = Date.now();
    let streamingEndedAt = null;

    while (Date.now() - tStart < maxWaitMs) {
      await B.sleep(400);
      const { text, streamingDone } = queryResponse();

      if (text !== lastText) {
        lastText = text;
        lastChange = Date.now();
      }

      if (streamingDone && streamingEndedAt === null) {
        streamingEndedAt = Date.now();
      }
      if (!streamingDone) {
        streamingEndedAt = null;
      }

      const stableFor = Date.now() - lastChange;

      // Primary exit: Stop button gone (streamingDone), and text stable for a short buffer.
      // The 2500ms buffer prevents exiting in the tiny gap before streaming begins.
      // >= 1 (not 10): NP-mode answers are single option digits ("3") — a length-10 gate
      // made every 1-char answer burn the full maxWaitMs and throw "response too short".
      if (text.length >= 1 && streamingDone && stableFor >= 2500) {
        const ms = Date.now() - tStart;
        B.log(`claude: streaming-done+stable after ${ms}ms, ${text.length} chars`);
        return { answer: text, durationMs: ms };
      }

      // Safety fallback: UI indicates it IS streaming, but text hasn't changed in 60s.
      // Background tabs freeze text updates, so this MUST be longer than a full response generation.
      if (text.length >= 1 && !streamingDone && stableFor >= 60000) {
        const ms = Date.now() - tStart;
        B.log(`claude: stable-fallback after ${ms}ms, ${text.length} chars`);
        return { answer: text, durationMs: ms };
      }
    }

    if (lastText.length < 1) throw new Error(`claude: timeout, response empty`);
    const ms = Date.now() - tStart;
    B.log(`claude: timeout after ${ms}ms, ${lastText.length} chars`);
    return { answer: lastText, durationMs: ms };
  }

  window.__BENCH__.adapter = { name: "claude", ask };
  B.log("claude adapter ready (fresh-tab)");
})();