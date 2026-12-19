// nav.js · sticky section nav shared by dashboard.html and compare.html.
// Marks the section in view and hides links whose section is not shown yet
// (results before a run, comparison before files are loaded).
(() => {
  const nav = document.querySelector(".topnav");
  if (!nav) return;
  const links = [...nav.querySelectorAll('a[href^="#"]')];
  const targets = links.map(a => [a, document.getElementById(a.getAttribute("href").slice(1))]).filter(([, el]) => el);

  // A clicked link stays marked until the user scrolls by hand, so a short
  // last section is not overruled by the "at the bottom" rule.
  let pinned = null;
  for (const [a] of targets) a.addEventListener("click", () => { pinned = a; schedule(); });
  for (const t of ["wheel", "touchmove", "keydown"]) addEventListener(t, () => { pinned = null; }, { passive: true });

  const shown = el => el.offsetParent !== null || getComputedStyle(el).position === "fixed";

  function update() {
    const line = nav.getBoundingClientRect().bottom + 24;
    let current = null;
    for (const [a, el] of targets) {
      const visible = shown(el);
      a.hidden = !visible;
      if (visible && el.getBoundingClientRect().top <= line) current = a;
    }
    // At the very bottom the last visible section counts as current.
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) {
      const last = targets.filter(([a]) => !a.hidden).pop();
      if (last) current = last[0];
    }
    if (pinned && !pinned.hidden) current = pinned;
    for (const [a] of targets) a.classList.toggle("active", a === current);
  }

  let queued = false;
  function schedule() { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; update(); }); } }
  addEventListener("scroll", schedule, { passive: true });
  addEventListener("resize", schedule);
  new MutationObserver(schedule).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["style", "class"], childList: true });
  update();
})();
