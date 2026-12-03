// @vitest-environment node
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { chromium, type Browser } from "playwright";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { MAX_SCROLL_PX, SCROLL_SPEED_PX_PER_SEC, planScroll } from "../../src/lib/recording.ts";
import { PAGE_HELPERS } from "./page-scripts.ts";

const servers: Server[] = [];
let browser: Browser | undefined;

async function getBrowser(): Promise<Browser> {
  if (!browser) {
    browser = await chromium.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
  }
  return browser;
}

async function serveHtml(html: string): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind test HTTP server");
  return `http://127.0.0.1:${addr.port}/`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

afterAll(async () => {
  if (browser) await browser.close().catch(() => {});
});

type DwHandle = Window & {
  __dw: {
    prepare: () => void;
    prescan: (o: {
      maxScroll: number;
      stepPx: number;
      delayMs: number;
      maxMs: number;
      stableChecks?: number;
      settleCheckMs?: number;
    }) => Promise<{ scrolledTo: number; finalMax: number }>;
    toTop: () => Promise<void>;
    measure: () => { pageHeight: number; viewportHeight: number; sectionTops: number[] };
    runPlan: (
      steps: ReturnType<typeof planScroll>,
      opts?: { speedPxPerSec?: number; maxScrollCap?: number },
    ) => Promise<{
      finalPos: number;
      finalMax: number;
      reachedBottom: boolean;
      checksPassed: number;
    }>;
  };
};

describe("full-page scroll engine", () => {
  it("scrolls from top to the actual bottom of a long 9000px page", async () => {
    const sections = Array.from(
      { length: 9 },
      (_, i) => `<section style="height:1000px">Section ${i + 1}</section>`,
    ).join("");
    const url = await serveHtml(`<!doctype html>
      <html>
        <body style="margin:0">
          ${sections}
          <footer id="final-footer" style="height:300px;background:#111;color:#fff">End of page</footer>
        </body>
      </html>`);

    const b = await getBrowser();
    const page = await b.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.goto(url, { waitUntil: "load" });
      await page.addScriptTag({ content: PAGE_HELPERS });
      await page.evaluate(() => (window as unknown as DwHandle).__dw.prepare());
      await page.evaluate((o) => (window as unknown as DwHandle).__dw.prescan(o), {
        maxScroll: MAX_SCROLL_PX,
        stepPx: 500,
        delayMs: 30,
        maxMs: 20_000,
        stableChecks: 3,
        settleCheckMs: 80,
      });
      await page.evaluate(() => (window as unknown as DwHandle).__dw.toTop());
      const m = await page.evaluate(() => (window as unknown as DwHandle).__dw.measure());
      expect(m.pageHeight).toBeGreaterThanOrEqual(9300);

      const steps = planScroll({
        pageHeightPx: m.pageHeight,
        viewportHeightPx: m.viewportHeight,
        sectionTops: m.sectionTops,
        settings: { scrollSpeed: "fast", pauseSeconds: 0 },
      });
      // Use fast speed for deterministic test runtime while still smoothly sweeping.
      const fastSteps = steps.map((s) =>
        s.kind === "hold"
          ? { ...s, seconds: 0.2 }
          : { ...s, seconds: Math.max(0.5, (s.to - s.from) / 4000) },
      );

      const result = await page.evaluate(
        ({ s, runOpts }) => (window as unknown as DwHandle).__dw.runPlan(s, runOpts),
        {
          s: fastSteps,
          runOpts: { speedPxPerSec: SCROLL_SPEED_PX_PER_SEC.fast, maxScrollCap: MAX_SCROLL_PX },
        },
      );

      expect(result.reachedBottom).toBe(true);
      expect(result.checksPassed).toBeGreaterThanOrEqual(3);
      expect(result.finalPos).toBeGreaterThanOrEqual(result.finalMax - 2);

      const footerRect = await page.locator("#final-footer").boundingBox();
      expect(footerRect).not.toBeNull();
      expect(footerRect!.y + footerRect!.height).toBeLessThanOrEqual(805);
    } finally {
      await page.close();
    }
  }, 20_000);

  it("handles dynamically loaded sections that expand page height during and after initial scroll", async () => {
    const url = await serveHtml(`<!doctype html>
      <html>
        <body style="margin:0">
          <section style="height:2000px">Top content</section>
          <div id="dynamic-container"></div>
          <footer id="dynamic-footer" style="height:250px">Final dynamic footer</footer>
          <script>
            let stage = 0;
            window.addEventListener("scroll", () => {
              const nearBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 200;
              if (nearBottom && stage === 0) {
                stage = 1;
                setTimeout(() => {
                  const s1 = document.createElement("section");
                  s1.style.height = "1500px";
                  s1.textContent = "Lazy batch 1";
                  document.getElementById("dynamic-container").appendChild(s1);
                }, 150);
              } else if (nearBottom && stage === 1 && document.getElementById("dynamic-container").children.length === 1) {
                stage = 2;
                setTimeout(() => {
                  const s2 = document.createElement("section");
                  s2.style.height = "1500px";
                  s2.textContent = "Lazy batch 2";
                  document.getElementById("dynamic-container").appendChild(s2);
                }, 150);
              }
            });
          </script>
        </body>
      </html>`);

    const b = await getBrowser();
    const page = await b.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.goto(url, { waitUntil: "load" });
      await page.addScriptTag({ content: PAGE_HELPERS });
      await page.evaluate(() => (window as unknown as DwHandle).__dw.prepare());
      const pre = await page.evaluate((o) => (window as unknown as DwHandle).__dw.prescan(o), {
        maxScroll: MAX_SCROLL_PX,
        stepPx: 500,
        delayMs: 60,
        maxMs: 20_000,
        stableChecks: 3,
        settleCheckMs: 250,
      });
      // Initial height was 2250 (max ~1450); after 2 lazy batches it grows to 5250 (max ~4450).
      expect(pre.finalMax).toBeGreaterThanOrEqual(4400);

      await page.evaluate(() => (window as unknown as DwHandle).__dw.toTop());
      const m = await page.evaluate(() => (window as unknown as DwHandle).__dw.measure());
      expect(m.pageHeight).toBeGreaterThanOrEqual(5200);

      const steps = [
        { kind: "hold" as const, at: 0, seconds: 0.1 },
        { kind: "scroll" as const, from: 0, to: m.pageHeight - m.viewportHeight, seconds: 1.2 },
        { kind: "hold" as const, at: m.pageHeight - m.viewportHeight, seconds: 0.2 },
      ];
      const result = await page.evaluate(
        ({ s, runOpts }) => (window as unknown as DwHandle).__dw.runPlan(s, runOpts),
        { s: steps, runOpts: { speedPxPerSec: 3000, maxScrollCap: MAX_SCROLL_PX } },
      );

      expect(result.reachedBottom).toBe(true);
      expect(result.finalMax).toBeGreaterThanOrEqual(4400);
      const footerRect = await page.locator("#dynamic-footer").boundingBox();
      expect(footerRect).not.toBeNull();
      expect(footerRect!.y + footerRect!.height).toBeLessThanOrEqual(805);
    } finally {
      await page.close();
    }
  }, 20_000);

  it("scrolls to bottom on pages using CSS scroll-snap and an inner overflow container", async () => {
    const sections = Array.from(
      { length: 6 },
      (_, i) => `<section style="height:800px;scroll-snap-align:start">Snap ${i + 1}</section>`,
    ).join("");
    const url = await serveHtml(`<!doctype html>
      <html style="height:100%;overflow:hidden">
        <body style="margin:0;height:100%;overflow:hidden">
          <main id="app-scroller" style="height:100vh;overflow-y:auto;scroll-snap-type:y mandatory">
            ${sections}
            <footer id="inner-footer" style="height:200px">Inner container footer</footer>
          </main>
        </body>
      </html>`);

    const b = await getBrowser();
    const page = await b.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.goto(url, { waitUntil: "load" });
      await page.addScriptTag({ content: PAGE_HELPERS });
      await page.evaluate(() => (window as unknown as DwHandle).__dw.prepare());
      await page.evaluate((o) => (window as unknown as DwHandle).__dw.prescan(o), {
        maxScroll: MAX_SCROLL_PX,
        stepPx: 500,
        delayMs: 30,
        maxMs: 20_000,
        stableChecks: 3,
        settleCheckMs: 80,
      });
      await page.evaluate(() => (window as unknown as DwHandle).__dw.toTop());
      const m = await page.evaluate(() => (window as unknown as DwHandle).__dw.measure());
      expect(m.pageHeight).toBeGreaterThanOrEqual(5000);

      const steps = [
        { kind: "hold" as const, at: 0, seconds: 0.1 },
        { kind: "scroll" as const, from: 0, to: m.pageHeight - m.viewportHeight, seconds: 1.0 },
        { kind: "hold" as const, at: m.pageHeight - m.viewportHeight, seconds: 0.15 },
      ];
      const result = await page.evaluate(
        ({ s, runOpts }) => (window as unknown as DwHandle).__dw.runPlan(s, runOpts),
        { s: steps, runOpts: { speedPxPerSec: 3500, maxScrollCap: MAX_SCROLL_PX } },
      );

      expect(result.reachedBottom).toBe(true);
      expect(result.finalPos).toBeGreaterThanOrEqual(4190);
      const footerRect = await page.locator("#inner-footer").boundingBox();
      expect(footerRect).not.toBeNull();
      expect(footerRect!.y + footerRect!.height).toBeLessThanOrEqual(805);
    } finally {
      await page.close();
    }
  }, 20_000);

  it("ignores a tall narrow sidebar and scrolls the main page to its footer", async () => {
    const mainSections = Array.from(
      { length: 5 },
      (_, i) => `<section style="height:900px">Main ${i + 1}</section>`,
    ).join("");
    const sidebarItems = Array.from(
      { length: 120 },
      (_, i) => `<div style="height:100px">Nav ${i + 1}</div>`,
    ).join("");
    const url = await serveHtml(`<!doctype html>
      <html>
        <body style="margin:0;display:flex">
          <aside style="position:fixed;left:0;top:0;width:260px;height:100vh;overflow-y:auto">${sidebarItems}</aside>
          <main style="margin-left:260px;flex:1">
            ${mainSections}
            <footer id="main-footer" style="height:200px">Main page footer</footer>
          </main>
        </body>
      </html>`);

    const b = await getBrowser();
    const page = await b.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.goto(url, { waitUntil: "load" });
      await page.addScriptTag({ content: PAGE_HELPERS });
      await page.evaluate(() => (window as unknown as DwHandle).__dw.prepare());
      await page.evaluate((o) => (window as unknown as DwHandle).__dw.prescan(o), {
        maxScroll: MAX_SCROLL_PX,
        stepPx: 500,
        delayMs: 30,
        maxMs: 15_000,
        stableChecks: 3,
        settleCheckMs: 80,
      });
      await page.evaluate(() => (window as unknown as DwHandle).__dw.toTop());
      const m = await page.evaluate(() => (window as unknown as DwHandle).__dw.measure());
      const steps = [
        { kind: "hold" as const, at: 0, seconds: 0.1 },
        { kind: "scroll" as const, from: 0, to: m.pageHeight - m.viewportHeight, seconds: 1.0 },
        { kind: "hold" as const, at: m.pageHeight - m.viewportHeight, seconds: 0.15 },
      ];
      const result = await page.evaluate(
        ({ s, runOpts }) => (window as unknown as DwHandle).__dw.runPlan(s, runOpts),
        { s: steps, runOpts: { speedPxPerSec: 3500, maxScrollCap: MAX_SCROLL_PX } },
      );

      expect(result.reachedBottom).toBe(true);
      expect(result.finalPos).toBeGreaterThanOrEqual(3890);
      const footerRect = await page.locator("#main-footer").boundingBox();
      expect(footerRect).not.toBeNull();
      expect(footerRect!.y + footerRect!.height).toBeLessThanOrEqual(805);
    } finally {
      await page.close();
    }
  }, 20_000);

  it("scrolls to bottom even if content hydrates during the initial hero hold", async () => {
    const url = await serveHtml(`<!doctype html>
      <html>
        <body style="margin:0">
          <section style="height:800px">Hero</section>
          <div id="late-root"></div>
          <script>
            setTimeout(() => {
              const d = document.createElement("div");
              d.innerHTML = '<section style="height:2600px">Hydrated body</section><footer id="late-footer" style="height:200px">Late footer</footer>';
              document.getElementById("late-root").appendChild(d);
            }, 250);
          </script>
        </body>
      </html>`);

    const b = await getBrowser();
    const page = await b.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.goto(url, { waitUntil: "load" });
      await page.addScriptTag({ content: PAGE_HELPERS });
      await page.evaluate(() => (window as unknown as DwHandle).__dw.prepare());
      const steps = [
        { kind: "hold" as const, at: 0, seconds: 0.5 },
        { kind: "hold" as const, at: 0, seconds: 0.2 },
      ];
      const result = await page.evaluate(
        ({ s, runOpts }) => (window as unknown as DwHandle).__dw.runPlan(s, runOpts),
        { s: steps, runOpts: { speedPxPerSec: 3500, maxScrollCap: MAX_SCROLL_PX } },
      );

      expect(result.reachedBottom).toBe(true);
      expect(result.finalMax).toBeGreaterThanOrEqual(2790);
      const footerRect = await page.locator("#late-footer").boundingBox();
      expect(footerRect).not.toBeNull();
      expect(footerRect!.y + footerRect!.height).toBeLessThanOrEqual(805);
    } finally {
      await page.close();
    }
  }, 20_000);

  it("scrolls to bottom when html/body use height:100% and overflow-x:hidden (body as scrollport)", async () => {
    const sections = Array.from(
      { length: 6 },
      (_, i) => `<section style="height:800px">Section ${i + 1}</section>`,
    ).join("");
    const url = await serveHtml(`<!doctype html>
      <html style="height:100%;overflow-x:hidden">
        <body style="margin:0;height:100%;overflow-x:hidden">
          ${sections}
          <footer id="body-footer" style="height:200px">Body scroller footer</footer>
        </body>
      </html>`);

    const b = await getBrowser();
    const page = await b.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.goto(url, { waitUntil: "load" });
      await page.addScriptTag({ content: PAGE_HELPERS });
      await page.evaluate(() => (window as unknown as DwHandle).__dw.prepare());
      await page.evaluate((o) => (window as unknown as DwHandle).__dw.prescan(o), {
        maxScroll: MAX_SCROLL_PX,
        stepPx: 500,
        delayMs: 30,
        maxMs: 15_000,
        stableChecks: 3,
        settleCheckMs: 80,
      });
      await page.evaluate(() => (window as unknown as DwHandle).__dw.toTop());
      const m = await page.evaluate(() => (window as unknown as DwHandle).__dw.measure());
      expect(m.pageHeight).toBeGreaterThanOrEqual(5000);

      const steps = [
        { kind: "hold" as const, at: 0, seconds: 0.1 },
        { kind: "scroll" as const, from: 0, to: m.pageHeight - m.viewportHeight, seconds: 1.0 },
        { kind: "hold" as const, at: m.pageHeight - m.viewportHeight, seconds: 0.15 },
      ];
      const result = await page.evaluate(
        ({ s, runOpts }) => (window as unknown as DwHandle).__dw.runPlan(s, runOpts),
        { s: steps, runOpts: { speedPxPerSec: 3500, maxScrollCap: MAX_SCROLL_PX } },
      );

      expect(result.reachedBottom).toBe(true);
      expect(result.finalPos).toBeGreaterThanOrEqual(4190);
      const footerRect = await page.locator("#body-footer").boundingBox();
      expect(footerRect).not.toBeNull();
      expect(footerRect!.y + footerRect!.height).toBeLessThanOrEqual(805);
    } finally {
      await page.close();
    }
  }, 20_000);
});
