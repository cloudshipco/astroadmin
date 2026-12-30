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
 *     buttons;
 *   - with nothing stubbed, a commit through the real server of a photo whose
 *     location cannot be removed and one whose can: the warning names only
 *     the first, and the second is committed without its location.
 *
 *   bun tests/media-warnings.test.js     (~8 s; CHROMIUM_PATH picks the browser)
 */

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import { launchChromium } from './chromium-path.js';
import { createChecker } from './helpers/check.js';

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

const { check, finish } = createChecker();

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

  await check('nothing stubbed: a real commit warns of the photo it could not clean, and cleans the other', async () => {
    await page.unrouteAll();
    const git = (...args) => execFileSync('git', args, { cwd: projectRoot });
    fs.writeFileSync(path.join(projectRoot, '.gitignore'), 'node_modules\n');
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('add', '-A');
    git('commit', '-qm', 'Start');
    const image = sharp({ create: { width: 16, height: 16, channels: 3, background: '#888' } }).jpeg();
    const located = await image.clone().withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 26/1', GPSLongitudeRef: 'W', GPSLongitude: '0/1 7/1 39/1' } }).toBuffer();
    assert.ok((await sharp(located).metadata()).exif, 'control: the photo has EXIF');
    const { findLocation } = await import('../server/utils/media-metadata.js');
    assert.ok(findLocation(located).location, 'control: the photo holds a location');
    assert.ok(!findLocation(await image.clone().toBuffer()).location, 'control: a plain photo holds none');
    // XMP that is not well formed, so it is not edited.
    const packet = Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta><rdf:Description exif:GPSLatitude="51,30.4N" <broken');
    const plain = await image.clone().toBuffer();
    const stuck = Buffer.concat([plain.subarray(0, 2), Buffer.from([0xff, 0xe1, 0, packet.length + 2]), packet, plain.subarray(2)]);
    fs.mkdirSync(path.join(projectRoot, 'public/images'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, 'public/images/cleanable.jpg'), located);
    fs.writeFileSync(path.join(projectRoot, 'public/images/stuck.jpg'), stuck);

    await page.goto(`${base}/dashboard/pages/home`);
    await page.locator('#editorForm [name="title"]').waitFor();
    assert.equal(await panel.count(), 0, 'control: no warning before the commit');
    await page.click('#changesBtn');
    await page.locator('[data-commit-changes]:not([disabled])').click();
    await page.click('[data-confirm-commit]');
    await panel.waitFor();
    assert.deepEqual(await panel.locator('li').allTextContents(), ['public/images/stuck.jpg still records where it was taken, and that could not be removed.']);
    assert.ok(await onTop(panel));
    const committed = git('cat-file', 'blob', 'HEAD:public/images/cleanable.jpg');
    assert.equal(committed.length, located.length);
    assert.deepEqual(findLocation(committed), { location: false, parsed: true, kinds: [] }, 'the committed photo has no location');
    const pixelsOf = (bytes) => sharp(bytes).raw().toBuffer();
    assert.ok((await pixelsOf(committed)).equals(await pixelsOf(located)), 'and is the same picture');
    assert.ok(fs.readFileSync(path.join(projectRoot, 'public/images/cleanable.jpg')).equals(committed));
    assert.equal(git('cat-file', 'blob', 'HEAD:public/images/stuck.jpg').equals(stuck), true);
  });
} finally {
  await browser?.close();
  server.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
}

finish();
