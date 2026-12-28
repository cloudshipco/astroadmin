/**
 * Media warnings after a publish or a commit (#105): `mediaWarnings` in the
 * response names photos and videos whose location could not be removed. In
 * Chromium, the real dashboard, with the publish and commit answers stubbed
 * (the server side is tests/media-location.test.js).
 *
 * Pins, by elementFromPoint and geometry:
 *   - after a published, build-failed and deploy-failed answer the warning and
 *     the ordinary outcome are both on screen, neither over the other;
 *   - it is still there after a success toast would be gone, until dismissed;
 *   - a file name holding markup is text;
 *   - the next answer without warnings takes it away (and shows none);
 *   - a commit from the Changes panel shows it too, clear of that panel's
 *     buttons.
 *
 *   bun tests/media-warnings.test.js     (~8 s; CHROMIUM_PATH picks the browser)
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { launchChromium } from './chromium-path.js';

const repoRoot = path.resolve(import.meta.dir, '..');
const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-media-warnings-')));
process.env.ASTROADMIN_PROJECT_ROOT = projectRoot;
process.env.GIT_ENABLED = 'true';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin';
delete process.env.ADMIN_PASSWORD_HASH;
delete process.env.ASTROADMIN_CONTENT_STORE;
const writeProjectFile = (relativePath, content) => {
  const fullPath = path.join(projectRoot, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
};
fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(projectRoot, 'node_modules'), 'dir');
writeProjectFile('package.json', JSON.stringify({ type: 'module' }));
writeProjectFile('src/content.config.ts', `import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';
export const collections = { pages: defineCollection({ loader: glob({ pattern: '**/*.md', base: './src/content/pages' }), schema: z.object({ title: z.string() }) }) };
`);
writeProjectFile('src/content/pages/home.md', '---\ntitle: Home\n---\n');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`✅ ${name}`);
  } catch (error) {
    failed++;
    console.log(`❌ ${name}\n   ${error.stack || error.message}`);
  }
}

const HOSTILE_FILE = 'public/images/a"><img src=x onerror=alert(1)>.jpg';
const MESSAGE = `${HOSTILE_FILE} still records where it was taken, and that could not be removed.`;
const mediaWarnings = [
  { file: HOSTILE_FILE, code: 'location-not-removed', message: MESSAGE },
  { file: null, code: 'not-checked', message: 'Photos and videos in this publish could not be checked for the place a photo or video was taken.' },
];

const { createServer } = await import('../server/index.js');
const { app } = await createServer();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

let browser;
try {
  browser = await launchChromium(chromium);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let answer = null;
  const stub = (route) => route.fulfill({ json: answer });
  await page.route('**/api/publish', stub);
  await page.route('**/api/git/commit', stub);
  await page.route('**/api/git/log*', (route) => route.fulfill({ json: { success: true, commits: [] } }));
  await page.route('**/api/git/status', (route) => route.fulfill({ json: { success: true, status: { modified: ['src/content/pages/home.md'], created: [], deleted: [], renamed: [] } } }));

  await page.goto(`${base}/login`);
  await page.fill('#username', 'admin');
  await page.fill('#password', 'admin');
  await Promise.all([page.waitForURL(/dashboard/), page.press('#password', 'Enter')]);
  await page.goto(`${base}/dashboard/pages/home`);
  await page.locator('#editorForm [name="title"]').waitFor();

  const panel = page.locator('.media-warnings-panel');
  const toast = page.locator('.notification').last();
  const onTop = (locator) => locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return hit !== null && element.contains(hit);
  });
  async function publish(body) {
    answer = body;
    await page.evaluate(() => document.querySelectorAll('.notification').forEach((element) => element.remove()));
    await page.click('#publishBtn');
    await page.click('[data-confirm-commit]');
    await toast.waitFor();
  }

  const git = { committed: true, pushed: true, commit: null };
  for (const [name, body, outcome] of [
    ['published', { success: true, ...git, build: { success: true }, deploy: { success: true, adapter: 'rsync', dryRun: false } }, /live on your site/],
    ['a failed build', { success: false, ...git, error: 'Build failed', message: 'Build failed', build: { success: false, error: 'The build failed' } }, /build/i],
    ['a failed deploy', { success: false, ...git, error: 'Deployment failed', message: 'Built, but deployment failed', build: { success: true }, deploy: { success: false, adapter: 'rsync' } }, /deploy|upload/i],
  ]) {
    await check(`${name}: the outcome and the warning are both on screen`, async () => {
      await publish({ ...body, mediaWarnings });
      await panel.waitFor();
      assert.match(await toast.textContent(), outcome);
      assert.deepEqual(await panel.locator('li').allTextContents(), mediaWarnings.map(({ message }) => message));
      assert.equal(await panel.locator('img').count(), 0, 'the file name is text');
      assert.ok(await onTop(toast) && await onTop(panel), 'one covers the other');
    });
  }

  await check('it outlasts a 3 s toast and goes when dismissed', async () => {
    await page.waitForTimeout(3500);
    assert.equal(await panel.isVisible(), true);
    const close = panel.locator('button');
    assert.ok(await onTop(close));
    await close.click();
    assert.equal(await panel.count(), 0);
  });

  await check('an answer without warnings shows none, and takes the last one away', async () => {
    await publish({ success: true, ...git, mediaWarnings });
    await panel.waitFor();
    await publish({ success: true, ...git, mediaWarnings: [] });
    assert.equal(await panel.count(), 0);
    await publish({ success: true, ...git });
    assert.equal(await panel.count(), 0);
  });

  await check('a commit from the Changes panel shows it, clear of its buttons', async () => {
    answer = { success: true, message: 'ok', mediaWarnings };
    await page.click('#changesBtn');
    const commitAll = page.locator('[data-commit-changes]:not([disabled])');
    await commitAll.click();
    await page.click('[data-confirm-commit]');
    await panel.waitFor();
    await page.getByText('Changes saved successfully!').waitFor();
    assert.ok(await onTop(panel));
    const warning = await panel.boundingBox();
    const changes = await page.locator('#changesPanel').boundingBox();
    assert.ok(warning.x + warning.width <= changes.x, 'the warning covers the Changes panel');
    if (process.env.SCREENSHOTS) await page.screenshot({ path: path.join(process.env.SCREENSHOTS, 'media-warnings.png') });
  });
} finally {
  await browser?.close();
  server.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
