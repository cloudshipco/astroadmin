/**
 * What an editor can add, and what is then saved, in the real dashboard in
 * Chromium (Playwright), against a throwaway site, asserting the saved files:
 *   - a single-entry collection (#106) offers no "+ New" and no Delete once it
 *     has its entry; an empty one offers "+ New", which opens the one entry
 *     under its fixed id and saves it there. Control: an ordinary collection
 *     offers both;
 *   - a new entry shows "Choose..." for an enum nobody chose (#99) and saves
 *     no value for it until one is chosen;
 *   - a key with a dot in it, a list of choices and an untouched optional
 *     object in a new entry (#112);
 *   - blocks inside a card (#100): opened, added, deleted and dragged in the
 *     item modal with the mouse;
 *   - a warning reads "Order needs a number.", with zod's words folded away
 *     until "Technical details" is clicked (#60).
 *   - a field hidden or fixed for this entry (#46) is not there to edit, and
 *     is still saved; another entry has it;
 *   - the line saying the repository has newer changes (#51), when it has.
 *   - a collection whose file cannot be edited here (YAML, #85) says so in the
 *     picker and the reference picker, and offers no "+ New".
 * "Can be clicked" means elementFromPoint at the control's centre lands on it.
 *
 * Runs createServer() in this process (no git, no Astro preview).
 * CHROMIUM_PATH picks the browser, else a downloaded Playwright headless
 * shell. SCREENSHOTS=<dir> saves pictures.
 *
 *   bun tests/new-entry-browser.test.js     (~10 s)
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { launchChromium } from './chromium-path.js';
import { createChecker } from './helpers/check.js';

const repoRoot = path.resolve(import.meta.dir, '..');
const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-new-entry-')));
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
writeProjectFile('src/content.config.ts', `import { defineCollection, reference, z } from 'astro:content';
import { file, glob } from 'astro/loaders';
const list = (name, schema) => defineCollection({ loader: file('src/data/' + name + '.json'), schema: z.object(schema) });
const blocks = z.array(z.discriminatedUnion('type', [
  z.object({ type: z.literal('note'), heading: z.string(), note: z.string().min(1).optional() }),
  z.object({ type: z.literal('quote'), quote: z.string() }),
]));
export const collections = {
  settings: list('settings', { id: z.literal('site-settings'), title: z.string() }),
  banner: list('banner', { id: z.literal('site-banner'), title: z.string() }),
  yamlTeam: defineCollection({ loader: file('src/data/team.yaml'), schema: z.object({ name: z.string() }) }),
  pages: defineCollection({ loader: glob({ pattern: '**/*.json', base: './src/content/pages' }), schema: z.object({
    title: z.string(),
    order: z.number(),
    navLabel: z.string().optional().meta({ hideFor: ['home'] }),
    address: z.string().optional().meta({ readOnlyFor: ['home'] }),
    align: z.enum(['left', 'right']).optional(),
    theme: z.enum(['light', 'dark']),
    tone: z.enum(['calm', 'loud']).default('loud'),
    lead: reference('yamlTeam').optional(),
    'seo.title': z.string().optional(),
    seo: z.object({ summary: z.string().min(1), index: z.boolean().default(true) }).optional(),
    kinds: z.array(z.enum(['news', 'event'])).optional(),
    cards: z.array(z.object({ name: z.string(), blocks })),
  }) }),
};
`);
writeProjectFile('src/data/settings.json', `${JSON.stringify([{ id: 'site-settings', title: 'Site' }], null, 2)}\n`);
writeProjectFile('src/data/banner.json', '[]\n');
writeProjectFile('src/data/team.yaml', '- id: ada\n  name: Ada\n');
const HOME = {
  title: 'Home',
  order: 1,
  navLabel: 'Start',
  address: '/',
  theme: 'light',
  cards: [{ name: 'First', blocks: [{ type: 'quote', quote: 'one' }, { type: 'note', heading: 'two', note: 'kept' }, { type: 'quote', quote: 'three' }] }],
};
writeProjectFile('src/content/pages/home.json', `${JSON.stringify(HOME, null, 2)}\n`);

const { check, finish } = createChecker();

/** Poll a JSON file until `predicate` holds for it (saves are debounced). */
async function waitForSaved(relativePath, predicate, what) {
  const deadline = Date.now() + 8000;
  let text = '';
  while (Date.now() < deadline) {
    text = fs.existsSync(filePath(relativePath)) ? fs.readFileSync(filePath(relativePath), 'utf8') : '';
    try {
      const saved = JSON.parse(text);
      if (predicate(saved)) return saved;
    } catch { /* not there yet */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${what}; ${relativePath} is:\n${text}`);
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
  const screenshot = async (name) => {
    if (process.env.SCREENSHOTS) await page.screenshot({ path: path.join(process.env.SCREENSHOTS, `${name}.png`) });
  };

  /** Whether a click at the control's centre reaches it. */
  const canClick = (locator) => locator.evaluate((element) => {
    element.scrollIntoView({ block: 'center' });
    const box = element.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return false;
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return hit !== null && element.contains(hit);
  });
  const deleteButton = page.locator('#deleteEntryBtn');
  const pickerRows = async () => {
    await page.locator('.entry-picker-button').click();
    const rows = page.locator('.entry-picker-row');
    await rows.first().waitFor();
    return rows;
  };
  const openEntry = async (collection, slug) => {
    await page.goto(`${base}/dashboard/${collection}/${slug}`);
    await page.locator('#editorForm [name="title"]').waitFor();
  };
  const optionShown = (locator) => locator.evaluate((select) => select.selectedOptions[0].textContent.trim());

  await page.goto(`${base}/login`);
  await page.fill('#username', 'admin');
  await page.fill('#password', 'admin');
  await Promise.all([page.waitForURL(/dashboard/), page.press('#password', 'Enter')]);

  await check('a single-entry collection has no "+ New" and no Delete; an ordinary one has both (control)', async () => {
    await openEntry('settings', 'site-settings');
    assert.equal(await deleteButton.isVisible(), false, 'no Delete on the one entry');
    const names = await (await pickerRows()).allTextContents();
    await screenshot('picker');
    const newRows = names.map((name) => name.trim()).filter((name) => name.startsWith('+ New'));
    assert.equal(newRows.length, 2, JSON.stringify(names));
    assert.ok(newRows.some((name) => /page/i.test(name)) && newRows.some((name) => /banner/i.test(name)), JSON.stringify(newRows));
    assert.ok(await canClick(page.locator('.entry-picker-row.is-new').first()), 'control: a "+ New" row can be clicked');
    await page.keyboard.press('Escape');
    await openEntry('pages', 'home');
    assert.ok(await canClick(deleteButton), 'control: Delete can be clicked on a page');
  });

  await check('"+ New" of an empty single-entry collection saves the entry under its fixed id, then is gone', async () => {
    await (await pickerRows()).filter({ hasText: /new.*banner/i }).click();
    const title = page.locator('#editorForm [name="title"]');
    await page.waitForFunction(() => document.querySelector('#editorForm [name="title"]')?.value === '');
    assert.equal(await page.locator('#newItemModal').isVisible(), false, 'no name is asked for');
    assert.equal(await page.locator('#editorForm [name="id"]').isVisible(), false, 'nor offered as a field');
    await title.fill('Sale on');
    const saved = await waitForSaved('src/data/banner.json', (entries) => entries.length > 0 && entries[0].title === 'Sale on', 'the banner was not saved');
    assert.deepEqual(saved, [{ id: 'site-banner', title: 'Sale on' }]);
    await page.waitForFunction(() => /saved/i.test(document.getElementById('saveStatus').textContent));
    await page.waitForTimeout(500);
    assert.equal(await deleteButton.isVisible(), false, 'no Delete once it is saved');
    const names = await (await pickerRows()).allTextContents();
    assert.deepEqual(names.filter((name) => /new.*banner/i.test(name)), [], 'no second one is offered');
    await page.keyboard.press('Escape');
  });

  await check('a new page: "Choose..." is shown and not saved, a default is, and a choice is', async () => {
    await (await pickerRows()).filter({ hasText: /new page/i }).click();
    await page.fill('#newItemSlug', 'about');
    await page.click('#newItemCreateBtn');
    const theme = page.locator('#editorForm [name="theme"]');
    await theme.waitFor();
    assert.equal(await optionShown(theme), 'Choose...');
    assert.equal(await optionShown(page.locator('#editorForm [name="align"]')), 'Choose...');
    assert.match(await optionShown(page.locator('#editorForm [name="tone"]')), /^loud$/i);
    await page.locator('#editorForm [name="title"]').fill('About');
    const saved = await waitForSaved('src/content/pages/about.json', (entry) => entry.title === 'About', 'the page was not saved');
    assert.ok(!('theme' in saved) && !('align' in saved), JSON.stringify(saved));
    assert.equal(saved.tone, 'loud');
    await theme.selectOption('dark');
    const chosen = await waitForSaved('src/content/pages/about.json', (entry) => entry.theme === 'dark', 'the choice was not saved');
    assert.ok(!('align' in chosen), JSON.stringify(chosen));
  });

  // One page, filled in step by step; each check waits for its own save.
  const CONTACT = 'src/content/pages/contact.json';
  const field = (name) => page.locator(`#editorForm [name="${name}"]`);

  await check('a new page is saved without the optional object nobody filled in (#112)', async () => {
    await (await pickerRows()).filter({ hasText: /new page/i }).click();
    await page.fill('#newItemSlug', 'contact');
    await page.click('#newItemCreateBtn');
    await field('seo.summary').waitFor();
    assert.ok(await canClick(field('seo.summary')), 'control: the object is there to fill in');
    await field('title').fill('Contact');
    const saved = await waitForSaved(CONTACT, (entry) => entry.title === 'Contact', 'the page was not saved');
    assert.deepEqual(saved, { title: 'Contact', tone: 'loud', cards: [] });
  });

  await check('a key with a dot in it is saved as that key, not inside the object beside it (#112)', async () => {
    const box = page.locator('#editorForm .form-group', { has: page.locator('label', { hasText: /^\s*Seo\.title\s*$/ }) }).locator('input, textarea').first();
    assert.ok(await canClick(box));
    await box.fill('Dotted');
    const saved = await waitForSaved(CONTACT, (entry) => entry['seo.title'] === 'Dotted', 'the key was not saved');
    assert.ok(!('seo' in saved), JSON.stringify(saved));
    await field('seo.summary').fill('Nested');
    const both = await waitForSaved(CONTACT, (entry) => entry.seo?.summary === 'Nested', 'the object was not saved once filled in');
    assert.deepEqual([both['seo.title'], both.seo], ['Dotted', { summary: 'Nested', index: true }]);
  });

  await check('a row of a list of choices is a select, and its choice is saved (#112)', async () => {
    const add = page.locator('#editorForm .array-field[data-field="kinds"] > .add-array-item');
    assert.ok(await canClick(add));
    await add.click();
    const first = field('kinds[0]');
    assert.equal(await first.evaluate((element) => element.tagName), 'SELECT');
    assert.equal(await optionShown(first), 'Choose...');
    assert.ok(await canClick(first));
    await first.selectOption('event');
    await waitForSaved(CONTACT, (entry) => entry.kinds?.[0] === 'event', 'the choice was not saved');
    await add.click();
    await field('kinds[1]').selectOption('news');
    const saved = await waitForSaved(CONTACT, (entry) => entry.kinds?.length === 2 && entry.kinds[1] === 'news', 'the second choice was not saved');
    assert.deepEqual(saved, { title: 'Contact', tone: 'loud', cards: [], 'seo.title': 'Dotted', seo: { summary: 'Nested', index: true }, kinds: ['event', 'news'] });
  });

  await check('a warning is a sentence; zod\'s words are behind "Technical details"', async () => {
    await openEntry('pages', 'home');
    await page.locator('#editorForm [name="order"]').fill('');
    const line = page.locator('.entry-problems li', { hasText: 'Order needs a number.' }).first();
    await line.waitFor();
    assert.equal(await page.locator('.field-problem').first().textContent(), 'Order needs a number.');
    const raw = page.locator('.entry-problems details li');
    assert.equal(await raw.isVisible(), false, 'folded away');
    const heading = page.locator('.entry-problems details summary');
    assert.ok(await canClick(heading));
    await heading.click();
    assert.equal(await raw.isVisible(), true);
    assert.match(await raw.textContent(), /^order: Invalid input: expected number/);
    await screenshot('warning');
    await page.locator('#editorForm [name="order"]').fill('1');
    await waitForSaved('src/content/pages/home.json', (entry) => entry.order === 1, 'the number was not saved');
  });

  await check('blocks in the item modal: opened, added, deleted and dragged, then saved', async () => {
    await openEntry('pages', 'home');
    await page.locator('#editorForm .array-card-edit').first().click();
    const modal = page.locator('.array-item-edit-overlay');
    const blocks = modal.locator('.block-item');
    await blocks.first().waitFor();
    assert.equal(await blocks.count(), 3);
    const quote = modal.locator('[name="blocks[0].quote"]');
    assert.equal(await quote.isVisible(), false, 'closed at first');
    const header = blocks.nth(0).locator('.toggle-block-header');
    assert.ok(await canClick(header));
    await header.click();
    assert.equal(await quote.isVisible(), true, 'a click opens it');
    await screenshot('modal-blocks');
    await quote.fill('one, edited');
    await header.click();
    assert.equal(await quote.isVisible(), false, 'and another closes it');

    await modal.locator('.add-block-type').selectOption('note');
    const add = modal.locator('.add-block-btn');
    assert.ok(await canClick(add));
    await add.click();
    assert.equal(await blocks.count(), 4, 'one click adds one block');
    await modal.locator('[name="blocks[3].heading"]').fill('added');

    await blocks.nth(2).locator('.toggle-block-header').click();
    const remove = blocks.nth(2).locator('.remove-block');
    assert.ok(await canClick(remove));
    await remove.click();
    assert.equal(await blocks.count(), 3, 'one click deletes one block');

    // The note (second) is dragged above the first quote.
    await blocks.nth(1).locator('.block-drag-handle').dragTo(blocks.nth(0), { targetPosition: { x: 40, y: 3 } });
    assert.equal(await modal.locator('[name="blocks[0].heading"]').inputValue(), 'two', 'the drag moved it');

    await modal.locator('[data-save]').click();
    const saved = await waitForSaved('src/content/pages/home.json', (entry) => entry.cards[0].blocks[0].type === 'note', 'the card was not saved');
    // The new note's empty optional field, which the schema refuses, is left out.
    assert.deepEqual(saved, {
      ...HOME,
      cards: [{ name: 'First', blocks: [{ type: 'note', heading: 'two', note: 'kept' }, { type: 'quote', quote: 'one, edited' }, { type: 'note', heading: 'added' }] }],
    });
  });

  await check('a collection in a YAML file says why it has no entries, and offers no "+ New"', async () => {
    await openEntry('pages', 'home');
    const REASON = /stored in a YAML file, which cannot be edited here/;
    const names = await (await pickerRows()).allTextContents();
    assert.deepEqual(names.filter((name) => /team/i.test(name)), [], 'nothing to choose or add');
    assert.ok(names.some((name) => /new page/i.test(name)), 'control');
    const note = page.locator('.entry-picker-note');
    assert.match(await note.textContent(), REASON);
    assert.ok(await canClick(note), 'the sentence is in view');
    await screenshot('uneditable');
    await page.fill('.entry-picker-search', 'yaml team');
    assert.equal(await note.isVisible(), true, 'found by the collection name');
    assert.equal(await page.locator('.entry-picker-empty').isVisible(), false);
    await page.fill('.entry-picker-search', 'home');
    assert.equal(await note.count(), 0);
    assert.equal(await page.locator('.entry-picker-row').count(), 1, 'control: the search still finds an entry');
    await page.keyboard.press('Escape');
    await page.locator('#editorForm [data-collection="yamlTeam"] button').first().click();
    await page.getByText(REASON).last().waitFor();
  });

  await check('no script error in the dashboard', () => assert.deepEqual(pageErrors, []));

  await check('a field hidden or fixed for an entry has no control there, and is still saved (#46)', async () => {
    writeProjectFile('src/content/pages/home.json', `${JSON.stringify(HOME, null, 2)}\n`);
    writeProjectFile('src/content/pages/other.json', `${JSON.stringify({ ...HOME, title: 'Other' }, null, 2)}\n`);
    await openEntry('pages', 'other');
    assert.equal(await page.locator('[name="navLabel"], [name="address"]').count(), 2, 'control: another entry has both');
    await openEntry('pages', 'home');
    assert.equal(await page.locator('[name="navLabel"], [name="address"]').count(), 0);
    assert.match(await page.locator('[data-readonly-field="address"]').innerText(), /Address\s+\/\s+This is fixed/);
    await screenshot('readonly-field');
    await page.fill('#editorForm [name="title"]', 'Home again');
    const saved = await waitForSaved('src/content/pages/home.json', (entry) => entry.title === 'Home again', 'the title was not saved');
    assert.deepEqual(saved, { ...HOME, title: 'Home again' });
  });

  await check('the editor says when the repository has newer changes, and only then (#51)', async () => {
    const notice = page.locator('.behind-notice');
    await openEntry('pages', 'home');
    await page.waitForLoadState('networkidle');
    assert.equal(await notice.count(), 0);
    await page.route('**/api/git/behind', (route) => route.fulfill({ json: { success: true, behind: 3 } }));
    await openEntry('pages', 'home');
    await notice.waitFor();
    assert.match(await notice.innerText(), /3 newer changes/);
    await screenshot('behind-notice');
    await page.unroute('**/api/git/behind');
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('astroadmin:published')));
    await notice.waitFor({ state: 'detached' });
  });
} finally {
  await browser?.close();
  server.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
}
finish();
