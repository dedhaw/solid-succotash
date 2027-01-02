import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "./fixtures";

const SRC = join(import.meta.dirname, "../../../packages/ui/src/features");
const wide = process.env.BENCH_WIDE === "1";
if (wide) test.use({ viewport: { width: 1280, height: 850 }, hasTouch: false, isMobile: false, deviceScaleFactor: 2 });
test.setTimeout(240_000);

test("bench", async ({ phone }) => {
  const { page } = phone;
  const repo = phone.daemon.makeRepo();
  const git = (...a: string[]) => execFileSync("git", ["-C", repo.path, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { stdio: "pipe" });
  // Real source files, edited: every 9th line changed, and some new files.
  const all = (readdirSync(SRC, { recursive: true }) as string[]).filter((p) => /\.(tsx?|css)$/.test(p)).sort();
  const picked = all.map((p) => [p.replaceAll("/", "__"), readFileSync(join(SRC, p), "utf8")] as const).filter(([, t]) => t.split("\n").length > 120).slice(0, 150);
  picked.forEach(([n, t], i) => { if (i % 4) writeFileSync(join(repo.path, n), t); });
  git("add", "-A"); git("commit", "-qm", "base");
  picked.forEach(([n, t], i) => writeFileSync(join(repo.path, n), i % 4 ? t.split("\n").map((l, k) => (k % 9 === 4 && l.trim() ? l.replace(/\w+/, "changed") + " // edited" : l)).join("\n") : t.split("\n").slice(0, 900).join("\n")));
  await phone.daemon.openOnComputer(repo.path);
  await page.goto("/");
  await page.getByRole("button", { name: repo.name }).first().click();
  await page.getByRole("button", { name: /^Review changes/ }).first().click();
  await expect(page.locator(".rv-file").first()).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  if (process.env.BENCH_CSS) await page.addStyleTag({ content: process.env.BENCH_CSS });
  const run = (speed: number, ms: number) => page.evaluate(async ({ speed, ms }) => {
    const el = document.querySelector<HTMLElement>(".rv-scroll")!;
    const gaps: number[] = []; let blank = 0;
    const begin = performance.now(); let last = begin;
    while (performance.now() - begin < ms) {
      await new Promise(requestAnimationFrame);
      const now = performance.now(); gaps.push(now - last); last = now;
      el.scrollTop += speed;
      if (document.querySelector(".rv-wait")) { const r = el.getBoundingClientRect(); const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); if (at?.closest(".rv-wait")) blank++; }
    }
    gaps.sort((a, b) => a - b);
    const q = (p: number) => Math.round(gaps[Math.floor((gaps.length - 1) * p)]! * 10) / 10;
    return { frames: gaps.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: q(1), over33: gaps.filter((g) => g > 33).length, blank, top: Math.round(el.scrollTop), height: el.scrollHeight, rows: document.querySelectorAll(".rv-row").length, dom: document.querySelectorAll("*").length };
  }, { speed, ms });
  console.log("BENCH files", picked.length, "wide", wide);
  console.log("BENCH first pass ", JSON.stringify(await run(120, 4_000)));
  // Everything that will be drawn is drawn.
  await page.evaluate(async () => { const el = document.querySelector<HTMLElement>(".rv-scroll")!; for (let i = 0; i < 400 && el.scrollTop + el.clientHeight < el.scrollHeight - 5; i++) { el.scrollTop += 2500; await new Promise((r) => setTimeout(r, 60)); } el.scrollTop = 0; });
  await page.waitForTimeout(1500);
  console.log("BENCH second pass", JSON.stringify(await run(60, 4_000)));
  console.log("BENCH relayout   ", JSON.stringify(await page.evaluate(() => { const el = document.querySelector<HTMLElement>(".rv-scroll")!; const t = performance.now(); el.style.width = `${el.clientWidth - 40}px`; el.style.flex = "none"; void el.scrollHeight; return Math.round(performance.now() - t); })), "ms");
});
