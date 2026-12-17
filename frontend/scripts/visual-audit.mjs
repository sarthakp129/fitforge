import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const frontendDir = dirname(dirname(fileURLToPath(import.meta.url)));
const repoRoot = resolve(frontendDir, '..');
const outDir = resolve(frontendDir, 'test-results/visual');
mkdirSync(outDir, { recursive: true });

const PORT = 4300 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = mkdtempSync(join(tmpdir(), 'fitforge-visual-'));

const server = spawn(process.execPath, ['--no-warnings', 'backend/src/index.js'], {
  cwd: repoRoot,
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    NODE_ENV: 'development',
    DEMO_ACCOUNT: 'true',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {}
    await wait(100);
  }
  throw new Error(`Backend failed to start on ${BASE}`);
}

const VIEWPORTS = [
  { name: 'desktop-1440', width: 1440, height: 900, hasTouch: false },
  { name: 'mobile-390', width: 390, height: 844, hasTouch: true },
  { name: 'mobile-360', width: 360, height: 740, hasTouch: true },
];

async function inspectPage(page) {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const sw = document.documentElement.scrollWidth;
    const overflow = [];
    for (const el of document.querySelectorAll('*')) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.position === 'fixed') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.right > vw + 2) {
        if (el.closest('.table-scroll, .rail, .heat, .tab-bar, .reveal')) continue;
        overflow.push({
          tag: el.tagName.toLowerCase(),
          cls: String(el.className || '').slice(0, 40),
          right: Math.round(r.right),
          w: Math.round(r.width),
          text: (el.textContent || '').trim().slice(0, 30),
        });
      }
    }
    const h1 = document.querySelector('h1');
    const body = document.body;
    const header = document.querySelector('header, nav.nav');
    const fab = document.querySelector('.fab');
    const bottomNav = document.querySelector('.bottom-nav');
    return {
      vw,
      sw,
      overflowX: sw > vw + 1,
      bodyFS: getComputedStyle(body).fontSize,
      h1FS: h1 ? getComputedStyle(h1).fontSize : null,
      headerH: header ? Math.round(header.getBoundingClientRect().height) : null,
      fabRect: fab ? { top: Math.round(fab.getBoundingClientRect().top), bottom: Math.round(fab.getBoundingClientRect().bottom), right: Math.round(fab.getBoundingClientRect().right) } : null,
      bottomNavTop: bottomNav && getComputedStyle(bottomNav).display !== 'none' ? Math.round(bottomNav.getBoundingClientRect().top) : null,
      overflowCount: overflow.length,
      overflowSample: overflow.slice(0, 5),
    };
  });
}

let browser;
try {
  await waitForServer();
  browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome-stable', headless: true });

  for (const vp of VIEWPORTS) {
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: vp.hasTouch });
    const page = await context.newPage();
    const consoleErrors = [];
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', (e) => consoleErrors.push(String(e)));

    // Public Landing
    await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('h1', { timeout: 10000 });
    await page.waitForTimeout(600);
    await page.evaluate(() => document.querySelectorAll('.reveal').forEach((el) => el.classList.add('reveal-in')));
    await page.waitForTimeout(250);
    console.log(`[${vp.name}] / =>`, JSON.stringify(await inspectPage(page)));
    await page.screenshot({ path: resolve(outDir, `${vp.name}-landing-top.png`), fullPage: false });
    if (vp.name !== 'mobile-360') {
      await page.screenshot({ path: resolve(outDir, `${vp.name}-landing-full.png`), fullPage: true });
    }

    // Demo login -> inner views (test both SPA routing and direct reload)
    const demoBtn = page.locator('header button[aria-label="Demo account"]');
    await demoBtn.waitFor({ state: 'visible', timeout: 10000 });
    await demoBtn.click();
    await page.waitForURL('**/dashboard', { timeout: 15000 });
    await page.waitForSelector('h1', { timeout: 10000 });
    await page.waitForTimeout(700);

    const routes = ['/dashboard', '/training', '/nutrition', '/progress', '/settings'];
    for (const route of routes) {
      await page.goto(`${BASE}${route}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('h1', { timeout: 10000 });
      await page.waitForTimeout(600);
      await page.evaluate(() => document.querySelectorAll('.reveal').forEach((el) => el.classList.add('reveal-in')));
      await page.waitForTimeout(200);
      const actualPath = new URL(page.url()).pathname;
      console.log(`[${vp.name}] ${route} (actual: ${actualPath}) =>`, JSON.stringify(await inspectPage(page)));
      if (vp.name !== 'mobile-360' || route === '/dashboard' || route === '/nutrition' || route === '/training') {
        await page.screenshot({ path: resolve(outDir, `${vp.name}-${route.slice(1)}.png`), fullPage: false });
      }
    }

    if (consoleErrors.length) console.log(`[${vp.name}] consoleErrors:`, consoleErrors);
    await context.close();
  }
  console.log('Saved screenshots to', outDir);
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
  await wait(150);
  try { server.kill('SIGKILL'); } catch {}
  rmSync(dataDir, { recursive: true, force: true });
}
