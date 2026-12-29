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
 *     translation of it has one that works;
 *   - an <image>_alt stored empty is filled under its own key;
 *   - a file() entry has no language tabs, is saved, deleted, previewed and
 *     linked as one entry even after a French page was open, and that page's
 *     collection still opens in French afterwards;
 *   - Ctrl+S on an untouched entry leaves its file byte for byte, for each kind
 *     of file, and sends nothing for an entry no form can hold (a string, a
 *     list no schema describes), which is shown read-only;
 *   - a block, card, reference or inline row dragged with the mouse onto a sibling list
 *     stays where it was, on the page and in the item modal, and one dragged
 *     within its list moves with its own keys; one brought back to its own row,
 *     cancelled with Escape or dropped outside its list moves and saves nothing;
 *   - an unsent edit is saved in the language it was typed in when the editor
 *     switches language.
 *
 * Runs createServer() in this process (no git, no Astro preview).
 * CHROMIUM_PATH picks the browser, else a downloaded Playwright headless shell.
 *
 *   bun tests/stored-keys-browser.test.js     (~35 s)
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
  "export default { i18n: { enabled: true, defaultLocale: 'en', locales: ['en', 'fr'] }, singletons: ['about'], publicUrl: 'https://example.com', preview: { url: 'http://127.0.0.1:9', routes: { news: '/news/{slug}' } } };\n");
writeProjectFile('src/content.config.ts', `import { defineCollection, reference, z } from 'astro:content';
import { file, glob } from 'astro/loaders';
const collection = (name, schema) => defineCollection({ loader: glob({ pattern: '**/*.md', base: './src/content/' + name }), schema: z.object(schema) });
const strips = z.array(z.discriminatedUnion('type', [z.object({ type: z.literal('hero'), heading: z.string() })]));
const people = z.array(z.object({ name: z.string(), detail: z.object({ tone: z.string() }) }));
const rows = z.array(z.object({ label: z.string() }));
const pairs = { left: strips, right: strips, leftCards: people, rightCards: people, leftPages: z.array(reference('about')), rightPages: z.array(reference('about')), leftRows: rows, rightRows: rows, leftWords: z.array(z.string()), rightWords: z.array(z.string()) };
const folder = (name, schema) => defineCollection({ loader: glob({ pattern: '**/*.{md,json}', base: './src/content/' + name }), ...(schema ? { schema } : {}) });
export const collections = {
  news: defineCollection({ loader: file('src/data/news.json'), schema: z.object({ title: z.string() }) }),
  team: defineCollection({ loader: file('src/data/team.json'), schema: z.object({ id: z.string(), title: z.string() }) }),
  labels: defineCollection({ loader: file('src/data/labels.json') }),
  sides: folder('sides', z.object({ title: z.string(), ...pairs, sections: z.array(z.object({ name: z.string(), ...pairs })) })),
  loose: folder('loose'),
  lists: folder('lists', z.array(z.object({ name: z.string(), detail: z.object({ tone: z.string() }) }))),
  words: folder('words', z.array(z.string())),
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

const NEWS = '{\n  "first": { "title": "Hello" },\n  "second": { "title": "Goodbye" }\n}\n';
const LABELS = '{ "word": "Hello", "list": ["news", "reviews"], "nothing": null, "named": { "a": 1, "b": [null] } }\n';
// Every kind of file an entry can be: [collection/slug, file, text].
const UNTOUCHED = [
  ['pages/plain', 'src/content/pages/plain.en.md', "---\nheroImage_alt:   ''\ntitle: 'Plain'  # a note\nextra: {a: 1}\n---\n\nBody.\n\n"],
  ['loose/data', 'src/content/loose/data.en.json', '{\n  "title": "Loose",\n  "list": ["b", "a"],\n  "none": null\n}\n'],
  ['loose/tight', 'src/content/loose/tight.en.json', '{"title":"Tight","size":1.0,\n\n    "list":[ 1,2 ]}'],
  ['lists/names', 'src/content/lists/names.en.json', '[ {"detail": {"tone": "calm", "x": 1}, "name": "N"} ]\n'],
  ['words/few', 'src/content/words/few.en.json', '["one",   "two"]\n'],
  ['news/first', 'src/data/news.json', NEWS],
  ['team/ann', 'src/data/team.json', '[\n  { "title": "Ann", "id": "ann", "extra": [1,2] },\n  { "id": "bo", "title": "Bo" }\n]\n'],
  ['labels/named', 'src/data/labels.json', LABELS],
];
for (const [, file, text] of UNTOUCHED) writeProjectFile(file, text);
const UNHELD = [
  ['labels/word', 'src/data/labels.json', LABELS, 'Hello'],
  ['labels/list', 'src/data/labels.json', LABELS, ['news', 'reviews']],
  ['labels/nothing', 'src/data/labels.json', LABELS, null],
  ['loose/list', 'src/content/loose/list.en.json', '["b",  "a"]', ['b', 'a']],
  ['lists/object', 'src/content/lists/object.en.json', '{"name":  "N"}', { name: 'N' }],
];
for (const [, file, text] of UNHELD) writeProjectFile(file, text);

const hero = (heading, owner) => ({ type: 'hero', heading, owner });
const person = (name, owner) => ({ name, detail: { tone: name }, owner });
const SIDES = {
  left: [hero('one', 1), hero('two', 2)],
  right: [hero('three', 3)],
  leftCards: [person('a', 1), person('b', 2)],
  rightCards: [person('c', 3)],
  leftPages: ['p1', 'p2'],
  rightPages: ['p3'],
  leftRows: [{ label: 'r1', owner: 1 }, { label: 'r2', owner: 2 }],
  rightRows: [{ label: 'r3', owner: 3 }],
  leftWords: ['w1', 'w2'],
  rightWords: ['w3'],
};
const SIDES_ENTRY = { title: 'Sides', ...SIDES, sections: [{ name: 'S', ...SIDES }] };
writeProjectFile('src/content/sides/both.en.json', JSON.stringify(SIDES_ENTRY));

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

  await check('an alt text stored empty is filled under the key it has', async () => {
    const [, file, text] = UNTOUCHED[0];
    await open('pages', 'plain');
    await control('heroImage_alt').fill('Dusk');
    await waitForText(file, text.replace("  ''", 'Dusk'));
    writeProjectFile(file, text);
  });

  await check('an unsent edit is saved in the language it was typed in when the language is switched', async () => {
    const text = (title) => `---\ntitle: ${title}\n---\n\n${title} body.\n`;
    for (const locale of ['en', 'fr']) writeProjectFile(`src/content/pages/both.${locale}.md`, text(locale));
    await open('pages', 'both');
    for (const [from, to] of [['en', 'fr'], ['fr', 'en']]) {
      await control('title').fill(`${from} edited`);
      await page.locator(`.locale-tab[data-locale="${to}"]`).click(); // inside the autosave's delay
      await waitForText(`src/content/pages/both.${from}.md`, text(from).replace(`title: ${from}`, `title: ${from} edited`));
      await page.waitForFunction((title) => document.querySelector('#editorForm [name="title"]')?.value === title, to === 'en' ? 'en edited' : to);
      if (to === 'fr') assert.equal(fs.readFileSync(filePath('src/content/pages/both.fr.md'), 'utf8'), text('fr'));
    }
    assert.equal(fs.readFileSync(filePath('src/content/pages/both.en.md'), 'utf8'), text('en').replace('title: en', 'title: en edited'));
  });

  const previews = [];
  page.on('request', (request) => { if (request.url().startsWith('http://127.0.0.1:9/')) previews.push(new URL(request.url()).pathname); });
  const tabs = () => page.locator('.locale-tab:visible').allTextContents().then((names) => names.map((name) => name.trim().slice(0, 2)));
  const pick = async (value, title) => {
    await page.selectOption('#pageSelector', value, { force: true });
    await page.waitForFunction((expected) => document.getElementById('editorTitle').textContent.includes(expected), title);
    await page.locator('#contentForm').waitFor();
  };
  await check('a file() entry has no languages: saved, previewed, linked and deleted as one entry', async () => {
    await open('pages', 'home');
    assert.deepEqual(await tabs(), ['EN', 'FR'], 'control: a glob() page has its tabs');
    await page.locator('.locale-tab', { hasText: /fr/i }).click();
    await page.waitForFunction(() => document.getElementById('editorTitle').textContent.includes('(FR)'));
    assert.match(await page.getAttribute('#viewLiveBtn', 'href'), /\/fr\/?$/);
    previews.length = 0;
    await pick('news/first', 'Hello');
    assert.deepEqual(await tabs(), []);
    assert.equal(await page.textContent('#editorTitle'), 'Editing: Hello');
    assert.equal(await page.getAttribute('#viewLiveBtn', 'href'), 'https://example.com/news/first');
    for (let attempt = 0; attempt < 40 && previews.length === 0; attempt++) await page.waitForTimeout(50);
    assert.deepEqual([...new Set(previews)], ['/news/first']);
    await control('title').fill('Hi');
    await waitForText('src/data/news.json', NEWS.replace('"Hello"', '"Hi"'));

    // A new entry of it, straight from a page with tabs, has none either.
    await pick('pages/home', 'home');
    assert.deepEqual(await tabs(), ['EN', 'FR'], 'control: back on a page');
    assert.match(await page.textContent('#editorTitle'), /\(FR\)$/, 'the language chosen before is kept');
    await page.locator('.entry-picker-button').click();
    await page.fill('.entry-picker-search', 'new:news');
    await page.locator('.entry-picker-row.is-new').click();
    await page.fill('#newItemSlug', 'third');
    await page.click('#newItemCreateBtn');
    await page.waitForFunction(() => document.querySelector('#editorForm [name="title"]')?.value === '');
    assert.deepEqual(await tabs(), []);
    await control('title').fill('Third');
    for (let attempt = 0; attempt < 60 && !fs.readFileSync(filePath('src/data/news.json'), 'utf8').includes('Third'); attempt++) await page.waitForTimeout(100);
    await page.waitForFunction(() => /^Editing/.test(document.getElementById('editorTitle').textContent));
    assert.deepEqual(await tabs(), []);

    await pick('news/first', 'H');
    const asked = page.waitForEvent('dialog');
    await page.click('#deleteEntryBtn');
    const question = (await asked).message();
    assert.match(question, /delete "first" from news\?/);
    assert.doesNotMatch(question, /translation/);
    for (let attempt = 0; attempt < 60 && 'first' in JSON.parse(fs.readFileSync(filePath('src/data/news.json'), 'utf8')); attempt++) await page.waitForTimeout(100);
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath('src/data/news.json'), 'utf8')), { second: { title: 'Goodbye' }, third: { title: 'Third' } });
    assert.equal(fs.existsSync(filePath('src/content/pages/home.en.md')), true);
    writeProjectFile('src/data/news.json', NEWS);
  });

  const posts = [];
  page.on('request', (request) => { if (request.method() === 'POST' && request.url().includes('/api/content/')) posts.push(request.url()); });
  await check('Ctrl+S on an untouched entry leaves every kind of file byte for byte', async () => {
    for (const [entry, file, text] of UNTOUCHED) {
      await page.goto(`${base}/dashboard/${entry}`);
      await page.locator('#contentForm').waitFor({ state: 'attached' }); // no schema: no fields
      const saved = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/api/content/'));
      await page.keyboard.press('Control+s');
      assert.equal((await saved).status(), 200, entry);
      assert.equal(JSON.stringify(fs.readFileSync(filePath(file), 'utf8')), JSON.stringify(text), entry);
    }
  });
  await check('an entry no form can hold is shown read-only, and nothing saves over it', async () => {
    for (const [entry, file, text, stored] of UNHELD) {
      await page.goto(`${base}/dashboard/${entry}`);
      const shown = page.locator('#editorForm textarea[readonly]');
      await shown.waitFor();
      assert.deepEqual(JSON.parse(await shown.inputValue()), stored);
      assert.match(await page.textContent('#editorForm'), /cannot be edited here/);
      posts.length = 0;
      await page.keyboard.press('Control+s');
      await shown.click();
      await page.keyboard.type('x');
      await page.waitForTimeout(1300); // past the autosave
      await page.goto(`${base}/dashboard/about/index`); // leaving
      await control('title').waitFor();
      assert.deepEqual(posts, [], entry);
      assert.equal(fs.readFileSync(filePath(file), 'utf8'), text, entry);
    }
  });

  /**
   * Drag with the mouse, in steps, as a person does: the browser sends the drag
   * events. Dropped just inside the target's top or bottom edge.
   */
  const mouseDrag = async (source, target, edge) => {
    await source.scrollIntoViewIfNeeded();
    const from = await source.boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2 + 6, { steps: 2 });
    const to = await target.boundingBox();
    const y = edge === 'top' ? to.y + 4 : to.y + to.height - 4;
    await page.mouse.move(to.x + to.width / 2, y, { steps: 6 });
    // The drop line moves what is under a still pointer: a real drag goes on
    // reporting where it is, Playwright's only when it moves.
    for (let step = 1; step <= 4; step++) await page.mouse.move(to.x + to.width / 2 + step, y);
    await page.mouse.up();
  };
  const KINDS = [
    ['left', 'right', '.block-item', '.block-drag-handle'],
    ['leftCards', 'rightCards', '.array-card', '.array-card-handle'],
    ['leftPages', 'rightPages', '.reference-card', '.reference-card-handle'],
    ['leftRows', 'rightRows', '.array-item', '.array-item-handle'],
    ['leftWords', 'rightWords', '.array-item', '.array-item-handle'],
  ];
  const dragEach = async (root, target) => {
    for (const [left, right, row, handle] of KINDS) {
      const list = (field) => root.locator(`[data-field="${field}"] ${row}`);
      const drop = target === 'sibling' ? list(right).first() : list(left).first();
      await mouseDrag(list(left).nth(1).locator(handle), drop, target === 'sibling' ? 'bottom' : 'top');
    }
  };
  const reversed = () => ({ ...SIDES, left: [...SIDES.left].reverse(), leftCards: [...SIDES.leftCards].reverse(), leftPages: [...SIDES.leftPages].reverse(), leftRows: [...SIDES.leftRows].reverse(), leftWords: [...SIDES.leftWords].reverse() });
  const readSides = () => JSON.parse(fs.readFileSync(filePath('src/content/sides/both.en.json'), 'utf8'));
  const savedSides = async (title) => {
    for (let attempt = 0; attempt < 80 && readSides().title !== title; attempt++) await page.waitForTimeout(100);
    return readSides();
  };
  // Tall enough for a list and its sibling to be in view together.
  await page.setViewportSize({ width: 1440, height: 2400 });
  await check('a drag brought back to its own row, cancelled with Escape or dropped outside its list moves and saves nothing', async () => {
    const before = fs.readFileSync(filePath('src/content/sides/both.en.json'), 'utf8');
    const problems = [];
    const centre = async (locator) => {
      const box = await locator.boundingBox();
      return [box.x + box.width / 2, box.y + box.height / 2];
    };
    const wander = async (x, y) => {
      await page.mouse.move(x, y); // in one jump: nothing on the way changes the target
      for (let step = 1; step <= 4; step++) await page.mouse.move(x + step, y);
    };
    const ENDINGS = {
      'back on its own row': async (row) => wander(...await centre(row)),
      Escape: async () => page.keyboard.press('Escape'),
      'outside its list': async () => wander(...await centre(control('title'))),
    };
    for (const [left, , row, handle] of KINDS) {
      for (const [ending, finishDrag] of Object.entries(ENDINGS)) {
        await open('sides', 'both');
        posts.length = 0;
        const rows = page.locator(`#contentForm [data-field="${left}"] ${row}`);
        const order = () => rows.evaluateAll((all) => all.map((item) => item.textContent + [...item.querySelectorAll('input')].map((input) => input.value)));
        const shown = await order();
        const dragged = await rows.nth(1).elementHandle();
        await page.mouse.move(...await centre(rows.nth(1).locator(handle)));
        await page.mouse.down();
        const [x] = await centre(rows.first());
        await wander(x, (await rows.first().boundingBox()).y + 4); // its top half: a real move
        assert.equal(await page.locator('#contentForm').locator('.block-drop-indicator, .drop-before, .drop-after').count(), 1, `control: ${left} shows where it would land`);
        await finishDrag(dragged);
        await page.mouse.up();
        await page.waitForTimeout(1300); // past the autosave
        const now = await order();
        if (JSON.stringify(now) !== JSON.stringify(shown) || posts.length > 0) problems.push(`${left}, ${ending}`);
      }
    }
    const after = fs.readFileSync(filePath('src/content/sides/both.en.json'), 'utf8');
    writeProjectFile('src/content/sides/both.en.json', before);
    assert.deepEqual(problems, []);
    assert.equal(after, before);
  });
  await check('on the page: a row dragged onto a sibling list stays; within its list it moves', async () => {
    await open('sides', 'both');
    await dragEach(page.locator('#contentForm'), 'sibling');
    await control('title').fill('stayed');
    assert.deepStrictEqual(await savedSides('stayed'), { ...SIDES_ENTRY, title: 'stayed' });
    await dragEach(page.locator('#contentForm'), 'own');
    await control('title').fill('moved');
    assert.deepStrictEqual(await savedSides('moved'), { ...SIDES_ENTRY, title: 'moved', ...reversed() });
  });
  await check('an inline row moves by its handle only: not by its text box or its edge', async () => {
    await open('sides', 'both');
    posts.length = 0;
    const rows = page.locator('#contentForm [data-field="leftWords"] .array-item');
    const words = () => rows.locator('input').evaluateAll((inputs) => inputs.map((input) => input.value));
    const before = await words();
    await mouseDrag(rows.nth(1).locator('input'), rows.first(), 'top');
    const box = await rows.nth(1).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + 3);
    await page.mouse.down();
    for (let step = 1; step <= 6; step++) await page.mouse.move(box.x + box.width / 2 + step, box.y - step * 6);
    await page.mouse.up();
    await page.waitForTimeout(1300); // past the autosave
    assert.deepEqual(await words(), before);
    assert.deepEqual(posts, []);
    await mouseDrag(rows.nth(1).locator('.array-item-handle'), rows.first(), 'top');
    assert.deepEqual(await words(), [...before].reverse(), 'control: the handle moves it');
    await mouseDrag(rows.nth(1).locator('.array-item-handle'), rows.first(), 'top');
    assert.deepEqual(await words(), before);
    for (let attempt = 0; attempt < 60 && JSON.stringify(readSides().leftWords) !== JSON.stringify(before); attempt++) await page.waitForTimeout(100);
  });
  await check('in the item modal: the same', async () => {
    const editSection = async (target, title) => {
      await page.locator('#contentForm [data-field="sections"] .array-card-edit').click();
      const editor = page.locator('.array-item-edit-overlay');
      await dragEach(editor, target);
      await editor.locator('[data-save]').click();
      await control('title').fill(title);
      return (await savedSides(title)).sections;
    };
    assert.deepStrictEqual(await editSection('sibling', 'modal stayed'), [{ name: 'S', ...SIDES }]);
    assert.deepStrictEqual(await editSection('own', 'modal moved'), [{ name: 'S', ...reversed() }]);
  });

  await check('no script error in the dashboard', () => assert.deepEqual(pageErrors, []));
} finally {
  await browser?.close();
  server.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
}
finish();
