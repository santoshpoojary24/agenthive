import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { createHarness, type Harness } from '../test/helpers/harness.ts';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const SHOTS = path.join(ROOT, 'e2e', 'shots');
export const RZP_KEY_ID = 'rzp_test_e2efixture1';
export const RZP_KEY_SECRET = 'e2e-razorpay-test-secret';

export interface Env {
  h: Harness;
  browser: Browser;
  ctx: BrowserContext;
  page: Page;
  problems: string[];
  close: () => Promise<void>;
}

/** The real server (built web app included) with fake Instagram/Google/Gemini behind it, plus a real Chromium. */
export async function boot(opts: { viewport?: { width: number; height: number }; colorScheme?: 'light' | 'dark' } = {}): Promise<Env> {
  // Razorpay test keys, so the credits screen can start a top-up (the fake world plays Razorpay's API).
  const h = await createHarness({ webRoot: path.join(ROOT, 'dist', 'web'), overrides: { razorpay: { keyId: RZP_KEY_ID, keySecret: RZP_KEY_SECRET, inrPerUsd: 90 } } });
  // A fake microphone, allowed without a prompt, so the Talk button can be tried for real.
  const launchOpts = { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] };
  let browser: Browser;
  try {
    browser = await chromium.launch(launchOpts);
  } catch {
    try {
      browser = await chromium.launch({ ...launchOpts, channel: 'chrome' });
    } catch {
      browser = await chromium.launch({ ...launchOpts, channel: 'msedge' });
    }
  }
  const ctx = await browser.newContext({ viewport: opts.viewport ?? { width: 1360, height: 860 }, colorScheme: opts.colorScheme ?? 'light', baseURL: h.baseUrl, deviceScaleFactor: 1, permissions: ['microphone'] });
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror at ${page.url().replace(h.baseUrl, '')}: ${e.message}\n${(e.stack ?? "").split("\n").slice(0, 5).join("\n")}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource: the server responded with a status of 4\d\d/.test(m.text())) problems.push(`console: ${m.text().slice(0, 300)}`);
  });
  page.on('response', (r) => {
    if (r.status() >= 500) problems.push(`HTTP ${r.status()} ${r.request().method()} ${r.url().replace(h.baseUrl, '')}`);
  });
  return {
    h,
    browser,
    ctx,
    page,
    problems,
    close: async () => {
      await browser.close();
      await h.close();
    },
  };
}

export const shot = async (page: Page, name: string, full = false) => {
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: full });
};
