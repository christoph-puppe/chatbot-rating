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
      if (!text) throwIfLimited();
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
      throwIfLimited();
      const feed = document.querySelector(SEL.feed);
      const diag = `hidden=${document.hidden} feed=${describe(feed)} ${pageDiag(question)}`;
      B.log(`claude: nothing captured. ${diag}`);
      // The diagnostics go into the error so they reach the dashboard log.
      throw new Error(`claude: timeout, response empty (${diag.slice(0, 900)})`);
    }
    return { text, how: "timeout", via };
  }

  // ---- Primary path since 2026-12: read the answer from claude.ai's own conversation API ----
  // Background tabs do not render the claude.ai transcript (the feed is missing from the DOM
  // until the tab is shown), so DOM capture fails there. The content script runs on the
  // claude.ai origin, so it can read the conversation the page just created, with the
  // page's own session cookie. Nothing leaves the browser.

  async function orgIds() {
    const ids = [];
    const m = document.cookie.match(/(?:^|;\s*)lastActiveOrg=([0-9a-f-]{36})/);
    if (m) ids.push(m[1]);
    try {
      const r = await fetch("/api/organizations", { credentials: "include" });
      if (r.ok) for (const o of await r.json()) if (o?.uuid && !ids.includes(o.uuid)) ids.push(o.uuid);
    } catch {}
    return ids;
  }

  function messageText(m) {
    if (Array.isArray(m?.content) && m.content.length) {
      return m.content.filter(c => c?.type === "text" && c.text).map(c => c.text).join("\n\n").trim();
    }
    return String(m?.text || "").trim();
  }

  async function captureViaApi(tStart, maxWaitMs) {
    // The page moves to /chat/<uuid> once the message is sent.
    let conv = null;
    while (Date.now() - tStart < Math.min(maxWaitMs, 60000)) {
      const m = location.pathname.match(/\/chat\/([0-9a-f-]{36})/);
      if (m) { conv = m[1]; break; }
      throwIfLimited();
      await B.sleep(300);
    }
    if (!conv) return { error: `no /chat/<id> url (url=${location.pathname}, hidden=${document.hidden})` };
    const orgs = await orgIds();
    if (!orgs.length) return { error: "no organization id" };

    let org = null, text = "", lastChange = Date.now(), lastStatus = "", lastApiLimitCheck = 0;
    while (Date.now() - tStart < maxWaitMs) {
      await B.sleep(1500);
      if (!text) throwIfLimited();
      for (const o of (org ? [org] : orgs)) {
        let r;
        try {
          r = await fetch(`/api/organizations/${o}/chat_conversations/${conv}?tree=True&rendering_mode=messages&render_all_tools=true`, { credentials: "include" });
        } catch (e) { lastStatus = String(e.message || e); continue; }
        lastStatus = String(r.status);
        if (!r.ok) continue;
        org = o;
        const data = await r.json();
        const msgs = (data.chat_messages || []).filter(m => m.sender === "assistant");
        const last = msgs[msgs.length - 1];
        const t = last ? messageText(last) : "";
        if (t !== text) { text = t; lastChange = Date.now(); }
        const stableFor = Date.now() - lastChange;
        if (!text && Date.now() - tStart > 20000 && Date.now() - lastApiLimitCheck > 10000) {
          lastApiLimitCheck = Date.now();
          const al = await apiLimit(o);
          if (al) throw new Error(`rate-limited: ${al.notice}${al.resetsAt ? ` [resetsAt=${al.resetsAt.toISOString()}]` : ""}`);
        }
        const stopped = !!(last && last.stop_reason);
        const st = data.settings || {};
        const model = { model: data.model || null, thinkingMode: st.thinking_mode ?? data.effective_thinking_mode ?? null, effort: st.effort_level ?? null,
          webSearch: st.enabled_web_search ?? null, memory: st.chat_memory_mode ?? null };
        if (text && stopped && stableFor >= 1500) return { text, how: `api stop_reason=${last.stop_reason}`, model };
        if (text && stableFor >= 8000 && !document.querySelector(SEL.stopBtn)) return { text, how: "api stable" };
        break;
      }
      if (!org && Date.now() - tStart > 30000) return { error: `conversation api status ${lastStatus}` };
    }
    return text ? { text, how: "api timeout" } : { error: `api: no assistant text (status ${lastStatus})` };
  }


  // ---- Usage limit (free tier) ----
  // When the account is out of messages, claude.ai shows a notice instead of an answer
  // ("You are out of free messages until 9:00 PM", "Message limit reached", German UI:
  // "Nachrichtenlimit erreicht … bis 21:00"), the composer may be disabled and no answer
  // ever arrives. Without this check every Claude cell burned the full maxWait and ended as
  // a generic "timeout, response empty". Now the adapter throws
  // "rate-limited: <notice> [resetsAt=<ISO>]"; the runner pauses Claude until that time
  // and re-queues the question.
  // Seen 2026-12-19 (free tier, [role] element): "You are out of free messages until 6:40 PM Upgrade";
  // conversation API then holds only the human message.
  const LIMIT_RE = /out of (free )?messages|(usage|message|rate) limit|limit (reached|erreicht)|you'?ve (hit|reached) (your|the)|nachrichtenlimit|nutzungslimit|keine (kostenlosen |weiteren )?nachrichten mehr|too many (requests|messages)|zu viele (anfragen|nachrichten)|resets? (at|in|on)\b|wird (um|am) .* zurückgesetzt/i;

  /** Visible limit notice text, or null. Short lines only, so an answer quoting these words never counts. */
  function limitNotice() {
    const els = document.querySelectorAll('[role="alert"], [role="alertdialog"], [role="dialog"], [role="status"], [data-sonner-toast], [data-testid*="limit" i], [class*="limit" i]');
    for (const el of els) {
      const t = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      if (t && t.length < 400 && LIMIT_RE.test(t)) return t.slice(0, 240);
    }
    // The notice often sits above the composer as plain text: scan the short lines of the page
    // outside any rendered answer.
    const lines = (document.body?.innerText || "").split("\n");
    for (const line of lines) {
      const t = line.trim();
      if (t.length > 8 && t.length < 200 && LIMIT_RE.test(t) && !document.querySelector(SEL.markdown + ', [data-testid="assistant-message"]')?.innerText?.includes(t)) return t;
    }
    return null;
  }

  const WD = { sun: 0, sunday: 0, sonntag: 0, so: 0, mon: 1, monday: 1, montag: 1, mo: 1, tue: 2, tuesday: 2, dienstag: 2, di: 2,
    wed: 3, wednesday: 3, mittwoch: 3, mi: 3, thu: 4, thursday: 4, donnerstag: 4, do: 4, fri: 5, friday: 5, freitag: 5, fr: 5,
    sat: 6, saturday: 6, samstag: 6, sa: 6 };

  /** Reset time from the notice text as a Date, or null. Accepts "9 PM", "9:30 pm", "21:00 Uhr", optional weekday, "in 3 hours". */
  function parseReset(text) {
    const t = String(text || "");
    let m = /\bin\s+(\d+)\s*(hours?|stunden?|std|h)\b(?:\s*(?:and|und)?\s*(\d+)\s*(minutes?|minuten?|min|m)\b)?/i.exec(t);
    if (m) return new Date(Date.now() + (+m[1] * 60 + (+m[3] || 0)) * 60000);
    m = /\bin\s+(\d+)\s*(minutes?|minuten?|min)\b/i.exec(t);
    if (m) return new Date(Date.now() + +m[1] * 60000);
    m = /\b(\d{1,2})(?:[:.](\d{2}))?\s*([ap])\.?\s?m\.?\b/i.exec(t);
    let h, min;
    if (m) { h = (+m[1] % 12) + (m[3].toLowerCase() === "p" ? 12 : 0); min = +m[2] || 0; }
    else {
      m = /\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/.exec(t);
      if (!m) return null;
      h = +m[1]; min = +m[2];
    }
    const d = new Date(); d.setSeconds(0, 0); d.setHours(h, min);
    const wm = /\b(sun(?:day)?|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sonntag|montag|dienstag|mittwoch|donnerstag|freitag|samstag)\b/i.exec(t);
    if (wm) { const add = (WD[wm[1].toLowerCase()] - d.getDay() + 7) % 7; d.setDate(d.getDate() + add); }
    if (/\b(tomorrow|morgen)\b/i.test(t) && !wm) d.setDate(d.getDate() + 1);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + (wm ? 7 : 1));
    return d;
  }

  function limitError(notice) {
    const r = parseReset(notice);
    return new Error(`rate-limited: ${notice}${r ? ` [resetsAt=${r.toISOString()}]` : ""}`);
  }
  /** Backup for tabs where the notice does not render: /api/organizations/<org>/usage carries a
   *  message_limit object for free accounts (seen 2026-12-19). Read tolerantly, field names vary. */
  async function apiLimit(org) {
    try {
      const r = await fetch(`/api/organizations/${org}/usage`, { credentials: "include" });
      if (!r.ok) return null;
      const ml = (await r.json())?.message_limit;
      if (!ml || typeof ml !== "object") return null;
      const exceeded = /exceed|limited|blocked/i.test(String(ml.type || ml.status || "")) || ml.remaining === 0 || ml.exceeded === true;
      if (!exceeded) return null;
      const ra = ml.resetsAt ?? ml.resets_at ?? ml.reset_at ?? null;
      const d = ra == null ? null : new Date(typeof ra === "number" ? (ra < 1e12 ? ra * 1000 : ra) : ra);
      return { notice: `usage api: ${JSON.stringify(ml).slice(0, 160)}`, resetsAt: d && !isNaN(d) ? d : null };
    } catch { return null; }
  }

  function throwIfLimited() { const n = limitNotice(); if (n) throw limitError(n); }

  async function ask(question, { maxWaitMs = 300000 } = {}) {
    B.log("claude: locating composer…");
    // Poll in short steps so a usage-limit notice (composer missing or disabled) ends the wait.
    let composer = null;
    const tC = Date.now();
    while (!composer && Date.now() - tC < maxWaitMs) {
      composer = await B.waitForSelector(SEL.composer, { timeoutMs: 3000 });
      if (!composer) throwIfLimited();
    }
    if (!composer) { throwIfLimited(); throw new Error("claude composer not found"); }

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
      B.log(`claude: no streaming wrapper (hidden=${document.hidden}) — reading the conversation API`);
      const api = await captureViaApi(tStart, maxWaitMs);
      if (api.text) {
        const ms = Date.now() - tStart;
        B.log(`claude: ${api.how} after ${ms}ms, ${api.text.length} chars`);
        return { answer: api.text, durationMs: ms, capture: api.how, model: api.model || null };
      }
      B.log(`claude: api capture failed: ${api.error}`);
      let fb;
      try { fb = await captureFallback(question, tStart, maxWaitMs); }
      catch (e) { if (/^rate-limited:/.test(e.message)) throw e; throw new Error(`${e.message} [api: ${api.error}]`); }
      const { text, how, via } = fb;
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

    if (lastText.length < 1) { throwIfLimited(); throw new Error(`claude: timeout, response empty`); }
    const ms = Date.now() - tStart;
    B.log(`claude: timeout after ${ms}ms, ${lastText.length} chars`);
    return { answer: lastText, durationMs: ms };
  }

  window.__BENCH__.adapter = { name: "claude", ask };
  B.log("claude adapter ready (fresh-tab)");
})();