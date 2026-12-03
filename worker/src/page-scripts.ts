// Helpers injected into the recorded page (runs inside Chromium, plain JS).
// Installed once after load as window.__dw; Node calls them via page.evaluate.

const COOKIE_SELECTORS = [
  "#onetrust-banner-sdk",
  "#onetrust-consent-sdk",
  "#CybotCookiebotDialog",
  "#CybotCookiebotDialogBodyUnderlay",
  "#usercentrics-root",
  "#cookie-banner",
  "#cookie-notice",
  "#cookieConsent",
  "#cookie-law-info-bar",
  ".cookie-banner",
  ".cookie-notice",
  ".cookie-consent",
  ".cc-window",
  ".cc-banner",
  ".qc-cmp2-container",
  ".osano-cm-window",
  ".truste_box_overlay",
  ".fc-consent-root",
  "[aria-label*='cookie' i][role='dialog']",
  "[class*='CookieBanner']",
  "[id*='cookie-consent' i]",
].join(",");

export const PAGE_HELPERS = String.raw`
(() => {
  if (window.__dw) return;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
  const docScroller = () => document.scrollingElement || document.documentElement;
  const isDoc = (el) => el === docScroller() || el === document.documentElement;

  function docHeight() {
    const se = docScroller();
    return Math.max(
      se ? se.scrollHeight : 0,
      document.documentElement ? document.documentElement.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0,
    );
  }

  function seMaxScroll(se) {
    if (!se) return 0;
    const vh = se === document.documentElement ? innerHeight : se.clientHeight;
    return Math.max(0, se.scrollHeight - vh);
  }

  function findScroller() {
    const se = docScroller();
    const docMax = seMaxScroll(se);
    let best = null;
    let bestH = 0;
    for (const el of document.querySelectorAll("body, body *")) {
      if (el === se || el === document.documentElement) continue;
      if (el.clientHeight < innerHeight * 0.5) continue;
      if (el.clientWidth < innerWidth * 0.5) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const oy = cs.overflowY;
      if (oy !== "auto" && oy !== "scroll") continue;
      const h = el.scrollHeight - el.clientHeight;
      if (h > bestH) { best = el; bestH = h; }
    }
    if (best && (docMax <= 4 || bestH > docMax + 40)) return best;
    return se;
  }

  function fixedHeaderHeight() {
    let h = 0;
    for (const el of document.elementsFromPoint(innerWidth / 2, 4)) {
      let node = el;
      while (node && node !== document.body) {
        const cs = getComputedStyle(node);
        if (cs.position === "fixed" || cs.position === "sticky") {
          const r = node.getBoundingClientRect();
          if (r.top <= 8 && r.height < innerHeight * 0.3) h = Math.max(h, r.bottom);
          break;
        }
        node = node.parentElement;
      }
    }
    return Math.round(h);
  }

  // Catch-all for consent banners the known selectors miss: any fixed/sticky
  // box whose text talks about cookies or consent (works in most languages).
  const CONSENT_RE = /cookie|consent|gdpr|rgpd|dsgvo|datenschutz/i;
  function hideConsent() {
    let hidden = 0;
    for (const el of document.querySelectorAll("body *")) {
      const cs = getComputedStyle(el);
      if (cs.position !== "fixed" && cs.position !== "sticky") continue;
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const text = (el.innerText || "").slice(0, 2000);
      if (!text || text.length > 1500 || !CONSENT_RE.test(text)) continue;
      el.style.setProperty("display", "none", "important");
      hidden++;
    }
    return hidden;
  }

  function unlockOverflow() {
    for (const el of [document.documentElement, document.body]) {
      if (!el) continue;
      const oy = getComputedStyle(el).overflowY;
      if (oy === "hidden" || oy === "clip") {
        el.style.setProperty("overflow-y", "visible", "important");
      }
    }
  }

  const api = {
    hideConsent,
    el: null,
    scroller() {
      if (!this.el || !this.el.isConnected) this.el = findScroller();
      return this.el;
    },
    refreshScroller() {
      this.el = findScroller();
      return this.el;
    },
    pos() {
      const s = this.scroller();
      return isDoc(s) ? Math.max(window.scrollY || 0, s ? s.scrollTop : 0) : s.scrollTop;
    },
    max() {
      const s = this.scroller();
      if (isDoc(s)) return Math.max(0, docHeight() - innerHeight);
      return Math.max(0, s.scrollHeight - s.clientHeight);
    },
    to(y) {
      const s = this.scroller();
      if (!s) return;
      if (isDoc(s)) {
        window.scrollTo({ top: y, left: 0, behavior: "instant" });
        if (Math.abs((s.scrollTop || 0) - y) > 2) s.scrollTop = y;
      } else {
        if (s.scrollTo) s.scrollTo({ top: y, left: 0, behavior: "instant" });
        if (Math.abs((s.scrollTop || 0) - y) > 2) s.scrollTop = y;
      }
    },
    prepare() {
      const st = document.createElement("style");
      st.setAttribute("data-dw", "");
      st.textContent =
        "html,body,*{scroll-behavior:auto!important;scroll-snap-type:none!important}" +
        "html{scrollbar-width:none!important}" +
        "::-webkit-scrollbar{width:0!important;height:0!important;display:none!important}" +
        ${JSON.stringify(COOKIE_SELECTORS)} + "{display:none!important;visibility:hidden!important}";
      (document.head || document.documentElement).appendChild(st);
      // Consent popups often lock scrolling; undo it once they're hidden.
      hideConsent();
      unlockOverflow();
      for (const v of document.querySelectorAll("video")) {
        v.muted = true;
        try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch {}
      }
      this.el = findScroller();
    },
    async prescan(o) {
      const t0 = performance.now();
      const nudge = () => { try { window.dispatchEvent(new Event("scroll")); } catch {} };
      const cap = o.maxScroll;
      const minStableChecks = o.stableChecks || 3;
      const settleCheckMs = o.settleCheckMs || 350;
      let y = 0;
      let stable = 0;
      let lastMax = Math.min(cap, this.max());

      for (;;) {
        if (performance.now() - t0 > o.maxMs) break;
        hideConsent();
        unlockOverflow();
        this.refreshScroller();
        const max = Math.min(cap, this.max());
        if (max !== lastMax) {
          lastMax = max;
          stable = 0;
        }
        if (y < max) {
          y = Math.min(max, y + o.stepPx);
          this.to(y);
          nudge();
          if (window.__dwReport) window.__dwReport(max ? y / max : 1);
          stable = 0;
          await sleep(o.delayMs);
          continue;
        }
        // At current apparent bottom: wait across multiple checks for lazy sections / dynamic content.
        this.to(max);
        nudge();
        if (window.__dwReport) window.__dwReport(1);
        await sleep(settleCheckMs);
        this.refreshScroller();
        const nextMax = Math.min(cap, this.max());
        if (nextMax > max + 2) {
          lastMax = nextMax;
          stable = 0;
          continue;
        }
        stable++;
        if (stable >= minStableChecks) break;
      }

      hideConsent();
      unlockOverflow();
      return { scrolledTo: y, finalMax: Math.min(cap, this.max()) };
    },
    async eagerMedia(ms) {
      for (const el of document.querySelectorAll("img[loading='lazy'],iframe[loading='lazy']")) el.loading = "eager";
      const pending = [...document.images].filter((i) => !i.complete);
      await Promise.race([
        Promise.allSettled(pending.map((i) => (i.decode ? i.decode() : Promise.resolve()))),
        sleep(ms),
      ]);
    },
    async toTop() {
      hideConsent();
      unlockOverflow();
      this.refreshScroller();
      this.to(0);
      await raf();
      this.to(0);
      await sleep(50);
    },
    measure() {
      this.refreshScroller();
      const s = this.scroller();
      const doc = isDoc(s);
      const cur = this.pos();
      const offset = doc ? 0 : s.getBoundingClientRect().top;
      const header = fixedHeaderHeight();
      const root = doc ? (document.body || document.documentElement) : s;
      const sel = "section, header, footer, article, main > *, [class*='section' i], [id*='section' i], body > div > div, body > div > main > *";
      const tops = [];
      for (const el of root.querySelectorAll(sel)) {
        const r = el.getBoundingClientRect();
        if (r.height < innerHeight * 0.3 || r.width < innerWidth * 0.5) continue;
        const cs = getComputedStyle(el);
        if (cs.position === "fixed" || cs.position === "sticky" || cs.display === "none" || cs.visibility === "hidden") continue;
        tops.push(Math.round(r.top - offset + cur - header));
        if (tops.length >= 400) break;
      }
      return { pageHeight: this.max() + innerHeight, viewportHeight: innerHeight, sectionTops: tops };
    },
    async runPlan(steps, opts = {}) {
      hideConsent();
      unlockOverflow();
      this.refreshScroller();
      this.to(0);

      const cap = typeof opts.maxScrollCap === "number" ? opts.maxScrollCap : 20000;
      const defaultSpeed = typeof opts.speedPxPerSec === "number" && opts.speedPxPerSec > 0 ? opts.speedPxPerSec : 500;
      let lastScroll = -1;
      steps.forEach((s, i) => { if (s.kind !== "hold") lastScroll = i; });
      const nudge = () => {
        try {
          window.dispatchEvent(new Event("scroll"));
          const s = this.scroller();
          if (s && !isDoc(s)) s.dispatchEvent(new Event("scroll"));
        } catch {}
      };
      const liveCapMax = () => Math.min(cap, this.max());

      const smoothScrollTo = async (startY, getTarget, speedPxPerSec) => {
        let cursor = startY;
        let prev = performance.now();
        let lastPos = this.pos();
        let stuckFrames = 0;
        for (;;) {
          await raf();
          const now = performance.now();
          const dt = Math.min(0.1, Math.max(0.001, (now - prev) / 1000));
          prev = now;
          const target = getTarget();
          const curPos = this.pos();
          if (cursor >= target - 0.5 && curPos >= target - 2) {
            this.to(target);
            nudge();
            break;
          }
          cursor = Math.min(target, cursor + speedPxPerSec * dt);
          this.to(cursor);
          nudge();
          const afterPos = this.pos();
          if (cursor >= target - 0.5 && afterPos >= target - 2) {
            this.to(target);
            nudge();
            break;
          }
          if (cursor >= target - 0.5 && Math.abs(afterPos - lastPos) < 0.5) {
            stuckFrames++;
            if (stuckFrames === 10) {
              hideConsent();
              unlockOverflow();
              this.refreshScroller();
            }
            if (stuckFrames >= 120) break;
          } else {
            stuckFrames = 0;
          }
          lastPos = afterPos;
        }
        return cursor;
      };

      const verifyBottom = async (startCursor, speedPxPerSec) => {
        let cursor = startCursor;
        const verifyStart = performance.now();
        const requiredStable = 3;
        let stable = 0;
        while (stable < requiredStable && performance.now() - verifyStart < 15000) {
          await sleep(250);
          hideConsent();
          unlockOverflow();
          this.refreshScroller();
          const curMax = liveCapMax();
          const curPos = this.pos();
          if (curMax > cursor + 2 || curPos < curMax - 2) {
            stable = 0;
            cursor = await smoothScrollTo(curPos, liveCapMax, speedPxPerSec);
          } else {
            this.to(curMax);
            nudge();
            stable++;
          }
        }
        return stable;
      };

      let finalPos = 0;
      let finalMax = liveCapMax();
      let checksPassed = 0;
      let scrolledToBottom = false;

      for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        const start = performance.now();
        const dur = Math.max(1, s.seconds * 1000);
        if (s.kind === "hold") {
          const isFinalHold = i === steps.length - 1;
          if (isFinalHold && !scrolledToBottom && liveCapMax() > this.pos() + 2) {
            const cursor = await smoothScrollTo(this.pos(), liveCapMax, defaultSpeed);
            checksPassed = await verifyBottom(cursor, defaultSpeed);
            scrolledToBottom = true;
          }
          const atBottom = (i > lastScroll && lastScroll >= 0) || (isFinalHold && liveCapMax() > 0);
          const at = atBottom ? liveCapMax() : s.at;
          this.to(at);
          nudge();
          while (performance.now() - start < dur) {
            if (atBottom) {
              const target = liveCapMax();
              if (this.pos() < target - 2) {
                await smoothScrollTo(this.pos(), liveCapMax, defaultSpeed);
              } else {
                this.to(target);
              }
            }
            await raf();
          }
          if (atBottom || isFinalHold) {
            finalMax = liveCapMax();
            finalPos = this.pos();
          }
          continue;
        }

        const last = i === lastScroll;
        const stepSpeed = s.seconds > 0 && s.to > s.from ? (s.to - s.from) / s.seconds : defaultSpeed;
        const cursor = await smoothScrollTo(
          s.from,
          () => (last ? liveCapMax() : Math.min(s.to, liveCapMax())),
          stepSpeed,
        );

        if (last) {
          checksPassed = await verifyBottom(cursor, stepSpeed);
          scrolledToBottom = true;
          finalMax = liveCapMax();
          finalPos = this.pos();
        }
      }

      return {
        finalPos,
        finalMax,
        reachedBottom: finalPos >= finalMax - 2,
        checksPassed,
      };
    },
  };
  window.__dw = api;
})();
`;
