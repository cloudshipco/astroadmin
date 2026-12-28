/**
 * A save through the real dashboard in Chromium keeps what the editor did not
 * change, asserting the saved files. The site has translations, so its files
 * are `<slug>.en.md`:
 *   - a title edit keeps an image's alt text stored under `<image>_alt`, a key
 *     the schema does not declare, and every other undeclared key;
 *   - an edit inside a nested object, a block, a list row or a card (its
 *     editor's Done) keeps the undeclared keys beside it;
 *   - number-like keys (`'2024'`) are saved as an object's keys, not a list;
 *   - a new page starts a z.boolean().default(true) ticked and saves true;
 *   - in a single-entry collection the default language has no Delete, and a
 *     translation of it has one that works.
 *
 * Runs createServer() in this process (no git, no Astro preview).
 * CHROMIUM_PATH picks the browser, else a downloaded Playwright headless shell.
 *
 *   bun tests/stored-keys-browser.test.js     (~20 s)
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { launchChromium } from './chromium-path.js';
import { createChecker } from './helpers/check.js';

const repoRoot = path.resolve(import.meta.dir, '..');
const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-stored-keys-')));
process.env.ASTROADMIN_PROJECT_ROOT = projectRoot;
process.env.GIT_ENABLED = 'false';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin';
delete process.env.ADMIN_PASSWORD_HASH;
delete process.env.ASTROADMIN_CONTENT_STORE;

const filePath = (relativePath) => path.join(projectRoot, relativePath);
function writeProjectFile(relativePath, content) {
  fs.mkdirSync(path.dirname(filePath(relativePath)), { recursive: true });
  fs.writeFileSync(filePath(relativePath), content);
}
fs.symlinkSync(path.join(repoRoot, 'node_modules'), filePath('node_modules'), 'dir');
writeProjectFile('package.json', JSON.stringify({ type: 'module' }));
writeProjectFile('astroadmin.config.js',
  "export default { i18n: { enabled: true, defaultLocale: 'en', locales: ['en', 'fr'] }, singletons: ['about'] };\n");
writeProjectFile('src/content.config.ts', `import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';
const collection = (name, schema) => defineCollection({ loader: glob({ pattern: '**/*.md', base: './src/content/' + name }), schema: z.object(schema) });
export const collections = {
  about: collection('about', { title: z.string() }),
  pages: collection('pages', {
    title: z.string(),
    listed: z.boolean().default(true),
    heroImage: z.string().optional(),
    seo: z.object({ summary: z.string() }).optional(),
    totals: z.object({ '2024': z.string(), '2025': z.string() }).optional(),
    blocks: z.array(z.discriminatedUnion('type', [z.object({ type: z.literal('hero'), heading: z.string() })])).optional(),
    rows: z.array(z.object({ label: z.string() })).optional(),
    cards: z.array(z.object({ name: z.string(), detail: z.object({ tone: z.string() }), note: z.string().optional() })).optional(),
  }),
};
`);
const HOME = `---
title: Old
listed: false
heroImage: /images/hero.jpg
heroImage_alt: A harbour at dawn
legacyId: 17
seo:
  summary: s
  extra: seo
totals:
  '2024': ten
  '2025': twelve
blocks:
  - type: hero
    heading: one
    extra: block
rows:
  - label: first
    extra: row
cards:
  - name: card
    detail:
      tone: calm
      extra: detail
    extra: card
---

Body.
`;
writeProjectFile('src/content/pages/home.en.md', HOME);
writeProjectFile('src/content/about/index.en.md', '---\ntitle: About\n---\n');
writeProjectFile('src/content/about/index.fr.md', '---\ntitle: A propos\n---\n');

const { check, finish } = createChecker();

/** Wait for a file to hold exactly `expected` (saves are debounced). */
async function waitForText(relativePath, expected) {
  const read = () => (fs.existsSync(filePath(relativePath)) ? fs.readFileSync(filePath(relativePath), 'utf8') : null);
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline && read() !== expected) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(read(), expected);
}

const { createServer } = await import('../server/index.js');
const { app } = await createServer();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

let browser;
try {
  browser = await launchChromium(chromium);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(8000);
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('dialog', (dialog) => dialog.accept());
  const control = (name) => page.locator(`#editorForm [name="${name}"]`);
  const open = async (collection, slug) => {
    await page.goto(`${base}/dashboard/${collection}/${slug}`);
    await control('title').waitFor();
  };

  await page.goto(`${base}/login`);
  await page.fill('#username', 'admin');
  await page.fill('#password', 'admin');
  await Promise.all([page.waitForURL(/dashboard/), page.press('#password', 'Enter')]);

  const homeFile = 'src/content/pages/home.en.md';
  let current = HOME;
  /** Make one edit and wait for the file to differ in just that. */
  const editing = async (from, to, edit) => {
    assert.equal(current.split(from).length, 2, 'control: the fixture holds the text once');
    await edit();
    current = current.replace(from, to);
    await waitForText(homeFile, current);
  };
  /** Set a control inside a block, which is drawn closed. */
  const fillClosed = async (name, value) => {
    await page.locator('#editorForm .toggle-block-header').first().click();
    await control(name).fill(value);
  };

  await check('a title edit changes the title only: the alt text and the undeclared keys stay', async () => {
    await open('pages', 'home');
    await editing('title: Old', 'title: New', () => control('title').fill('New'));
  });
  await check('the alt text is shown, and an edit of it is saved under the key it had', async () => {
    assert.equal(await control('heroImage_alt').inputValue(), 'A harbour at dawn');
    await editing('A harbour at dawn', 'A harbour at dusk', () => control('heroImage_alt').fill('A harbour at dusk'));
  });
  await check('an edit in a nested object, a block and a row keeps the undeclared keys beside it', async () => {
    await editing('summary: s', 'summary: S2', () => control('seo.summary').fill('S2'));
    await editing('heading: one', 'heading: two', () => fillClosed('blocks[0].heading', 'two'));
    await editing('label: first', 'label: last', () => control('rows[0].label').fill('last'));
  });
  await check('an edit of a number-like key saves the object it is in', async () => {
    await editing("'2024': ten", "'2024': eleven", () => control('totals.2024').fill('eleven'));
  });
  await check("a card edited in its editor keeps its own undeclared keys and its object's", async () => {
    await editing('tone: calm', 'tone: loud', async () => {
      await page.locator('#editorForm .array-card-edit').first().click();
      const editor = page.locator('.array-item-edit-overlay');
      await editor.locator('[name="detail.tone"]').fill('loud');
      await editor.locator('[data-save]').click();
    });
  });

  await check('a new page starts a boolean at its default, and saves it', async () => {
    await page.locator('.entry-picker-button').click();
    await page.locator('.entry-picker-row.is-new', { hasText: /page/i }).click();
    await page.fill('#newItemSlug', 'contact');
    await page.click('#newItemCreateBtn');
    await page.waitForFunction(() => document.querySelector('#editorForm [name="title"]')?.value === '');
    assert.equal(await control('listed').isChecked(), true);
    await control('title').fill('Contact');
    const saved = () => (fs.existsSync(filePath('src/content/pages/contact.en.md')) ? fs.readFileSync(filePath('src/content/pages/contact.en.md'), 'utf8') : '');
    for (let attempt = 0; attempt < 60 && !saved().includes('title: Contact'); attempt++) await page.waitForTimeout(100);
    assert.match(saved(), /^title: Contact\nlisted: true$/m);
  });

  await check('a single entry: no Delete in the default language; its translation can be deleted', async () => {
    const deleteButton = page.locator('#deleteEntryBtn');
    await open('about', 'index');
    assert.equal(await deleteButton.isVisible(), false);
    await page.locator('.locale-tab', { hasText: /fr/i }).click();
    await page.waitForFunction(() => document.querySelector('#editorForm [name="title"]')?.value === 'A propos');
    assert.equal(await deleteButton.isVisible(), true);
    await deleteButton.click();
    await waitForText('src/content/about/index.fr.md', null);
    await open('about', 'index');
    assert.equal(await deleteButton.isVisible(), false);
    assert.equal(fs.existsSync(filePath('src/content/about/index.en.md')), true);
  });

  await check('no script error in the dashboard', () => assert.deepEqual(pageErrors, []));
} finally {
  await browser?.close();
  server.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
}
process.exit(finish().failed > 0 ? 1 : 0);
