/**
 * Stored keys the schema has no field for (#66), through the real
 * createServer() app, the real parser (zod 4 and zod 3), the real renderer and
 * binding (happy-dom), asserting the saved file.
 *
 * Pins:
 *   - a loose schema's extra keys, of any shape, survive a title-only edit in
 *     their places, and the file changes on the title's line only; in a JSON
 *     entry too, with `$schema` and an own `__proto__` key;
 *   - a schema that allows no other keys saves without them, as before;
 *   - a key that IS rendered and was left out of the save on purpose does not
 *     come back: an emptied optional, a cleared number, a hidden field, a key
 *     with a dot in its name;
 *   - an image's old built-in alt key is moved to the declared alt, never kept
 *     beside it, so a cleared alt stays cleared after a reload; one that was
 *     neither moved nor cleared is kept, and an undeclared `<image>_alt` is
 *     shown, edited and cleared under that key;
 *   - the same in every object that is edited: a nested object, a block, a
 *     list row, and a card's own object, block and nested object; through a
 *     reorder and a delete, and inside an object whose optional was emptied;
 *   - a plain z.object() allows other keys (it strips them), in zod 3 as in
 *     zod 4; only a strict one refuses them, at any depth;
 *   - nothing the API adds around an entry (locale, type) is written;
 *   - a new entry gains nothing.
 *
 *   bun tests/unrendered-keys.test.js     (<1 s)
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Window } from 'happy-dom';
import { createChecker } from './helpers/check.js';

const window = new Window({ url: 'http://localhost/' });
globalThis.window = window;
for (const name of ['document', 'FormData', 'CSS', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'MutationObserver']) globalThis[name] = window[name];
globalThis.confirm = () => true;
window.confirm = () => true;
// The image picker asks for a file's crop by a path; only the app is served here.
const realFetch = globalThis.fetch;
globalThis.fetch = (url, options) => (String(url).startsWith('/') ? Promise.resolve(new Response(null, { status: 404 })) : realFetch(url, options));

const repoRoot = path.resolve(import.meta.dir, '..');
const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-unrendered-')));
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
writeProjectFile('src/content.config.ts', `import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';
import { z as z3 } from 'zod/v3';
const folder = (name, schema) => defineCollection({ loader: glob({ pattern: '**/*.{md,json}', base: './src/content/' + name }), schema });
const nested = (zod, mode) => {
  const object = (shape) => (mode === 'strip' ? zod.object(shape) : zod.object(shape)[mode]());
  const blocks = zod.array(zod.discriminatedUnion('type', [
    object({ type: zod.literal('hero'), heading: zod.string(), meta: object({ tone: zod.string() }).optional() }),
    object({ type: zod.literal('quote'), quote: zod.string() }),
  ]));
  return object({
    title: zod.string(),
    seo: object({ summary: zod.string().optional() }).optional(),
    blocks: blocks.optional(),
    rows: zod.array(object({ label: zod.string() })).optional(),
    cards: zod.array(object({ name: zod.string(), note: zod.string().optional(), meta: object({ tone: zod.string() }).optional(), blocks: blocks.optional() })).optional(),
  });
};
const fields = (zod) => ({ title: zod.string(), note: zod.string().optional(), order: zod.number().optional() });
export const collections = {
  loose: folder('loose', z.object({
    ...fields(z),
    bannerImage: z.string().optional(), bannerAlt: z.string().optional(),
    'a.b': z.string().optional(),
  }).passthrough()),
  loose3: folder('loose3', z3.object(fields(z3)).passthrough()),
  strict: folder('strict', z.object(fields(z)).strict()),
  strict3: folder('strict3', z3.object(fields(z3)).strict()),
  strip3: folder('strip3', z3.object(fields(z3)).refine(() => true)),
  picker: folder('picker', z.object({ title: z.string(), bannerImage: z.string().optional() })),
  nestedStrip: folder('nestedStrip', nested(z, 'strip')),
  nestedStrip3: folder('nestedStrip3', nested(z3, 'strip')),
  nestedLoose3: folder('nestedLoose3', nested(z3, 'passthrough')),
  nestedStrict: folder('nestedStrict', nested(z, 'strict')),
  nestedStrict3: folder('nestedStrict3', nested(z3, 'strict')),
};
`);

const checker = createChecker();
const check = (name, run) => checker.check(name, async () => {
  try {
    await run();
  } finally {
    document.body.innerHTML = '';
  }
});

const fg = await import('../ui/form-generator.js');
const { savePayload } = await import('../ui/save-payload.js');
const { createServer } = await import('../server/index.js');
const { app } = await createServer();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

try {
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'admin' }) });
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' };
  const api = async (url, options = {}) => (await fetch(`${base}/api${url}`, { headers, ...options })).json();

  function type(form, name, value) {
    const control = form.querySelector(`[name="${name}"]`);
    assert.ok(control, `a control named ${name}`);
    control.value = value;
    control.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** Open a stored entry as the dashboard does, edit it, save it; the file's new text. */
  async function editEntry(collection, file, text, edit, { hidden = [] } = {}) {
    writeProjectFile(`src/content/${collection}/${file}`, text);
    return reopenAndEdit(collection, file, edit, { hidden });
  }
  async function reopenAndEdit(collection, file, edit, { hidden = [] } = {}) {
    const slug = file.replace(/\.\w+$/, '');
    const { schema } = (await api(`/collections/${collection}`)).collection;
    for (const key of hidden) schema.properties[key].hidden = true;
    const entry = await api(`/content/${collection}/${slug}`);
    const form = document.createElement('form');
    form.innerHTML = fg.generateForm(schema, entry.data);
    document.body.appendChild(form);
    fg.setupFormHandlers(form, () => {});
    fg.bindOriginalValues(form, entry.data);
    await edit(form);
    const payload = savePayload(form, fg.extractFormData(form, schema), entry.type);
    const result = await api(`/content/${collection}/${slug}`, { method: 'POST', body: JSON.stringify(payload) });
    assert.equal(result.success, true, JSON.stringify(result));
    form.remove();
    return fs.readFileSync(filePath(`src/content/${collection}/${file}`), 'utf8');
  }
  const editTitle = (form) => type(form, 'title', 'New');

  const EXTRAS = `---
legacyId: 17
title: Old
since: 2024-01-02
nested:
  list: [1, two, null]
  empty: {}
nothing: null
note: kept
---

Body.
`;
  for (const collection of ['loose', 'loose3', 'strip3']) {
    await check(`${collection}: extra keys survive a title edit, and only the title's line changes`, async () => {
      assert.equal(await editEntry(collection, 'page.md', EXTRAS, editTitle), EXTRAS.replace('title: Old', 'title: New'));
    });
    await check(`${collection}: an emptied optional and a cleared number do not come back`, async () => {
      const text = await editEntry(collection, 'page.md', '---\ntitle: Old\nnote: gone\norder: 3\nextra: x\n---\n', (form) => {
        type(form, 'note', '');
        type(form, 'order', '');
      });
      assert.equal(text, '---\ntitle: Old\nextra: x\n---\n');
    });
  }

  for (const collection of ['strict', 'strict3']) {
    await check(`${collection}: a key the schema refuses is left out, as before`, async () => {
      assert.equal(await editEntry(collection, 'page.md', '---\ntitle: Old\nextra: x\n---\n', editTitle), '---\ntitle: New\n---\n');
    });
  }

  await check('a JSON entry keeps $schema and an own __proto__ key, and nothing else is added', async () => {
    const text = '{\n  "$schema": "./page.schema.json",\n  "title": "Old",\n  "__proto__": {\n    "polluted": true\n  },\n  "last": 1\n}\n';
    assert.equal(await editEntry('loose', 'data.json', text, editTitle), text.replace('Old', 'New'));
    assert.equal({}.polluted, undefined);
  });

  await check('a hidden field and a key with a dot in its name keep their own rules', async () => {
    const text = '---\ntitle: Old\nnote: hidden\na.b: dotted\nextra: x\n---\n';
    assert.equal(await editEntry('loose', 'page.md', text, editTitle, { hidden: ['note', 'a.b'] }), text.replace('Old', 'New'), 'stored values kept');
    const cleared = await editEntry('loose', 'page.md', text, (form) => form.querySelector('[data-literal-key][name="a.b"]').setAttribute('value', '""'), { hidden: ['a.b'] });
    assert.ok(!cleared.includes('dotted'), `a changed hidden value does not come back:\n${cleared}`);
  });

  await check("an image's old alt key is moved, not kept, and a cleared alt stays cleared", async () => {
    const moved = await editEntry('loose', 'page.md', '---\ntitle: Old\nbannerImage: /images/a.jpg\nbannerImageAlt: Dusk\nextra: x\n---\n', editTitle);
    assert.ok(moved.includes('bannerAlt: Dusk') && !moved.includes('bannerImageAlt') && moved.includes('extra: x'), moved);
    for (const oldKey of ['bannerImageAlt', 'bannerImage_alt']) {
      await editEntry('loose', 'page.md', `---\ntitle: Old\nbannerImage: /images/a.jpg\nbannerAlt: Own\n${oldKey}: Older\nextra: x\n---\n`, (form) => type(form, 'bannerAlt', ''));
      const text = await reopenAndEdit('loose', 'page.md', editTitle);
      assert.equal(text, '---\ntitle: New\nbannerImage: /images/a.jpg\nextra: x\n---\n', oldKey);
    }
  });

  await check("an old alt key beside a declared alt with its own text is kept", async () => {
    const text = '---\ntitle: Old\nbannerImage: /images/a.jpg\nbannerAlt: Own\nbannerImageAlt: Older\nbannerImage_alt: Oldest\n---\n';
    assert.equal(await editEntry('loose', 'page.md', text, editTitle), text.replace('title: Old', 'title: New'));
    assert.equal(await reopenAndEdit('loose', 'page.md', (form) => type(form, 'bannerAlt', 'Edited')), text.replace('title: Old', 'title: New').replace('Own', 'Edited'));
    const onlyOldest = '---\ntitle: Old\nbannerImage: /images/a.jpg\nbannerImage_alt: Oldest\n---\n';
    assert.equal(await editEntry('loose', 'page.md', onlyOldest, editTitle), onlyOldest.replace('title: Old', 'title: New'));
  });

  await check('with no declared alt, <image>_alt is shown and saved under its own key', async () => {
    for (const key of ['bannerImage_alt', 'bannerImageAlt']) {
      const text = `---\ntitle: Old\nbannerImage: /images/a.jpg\n${key}: Dusk\n---\n`;
      assert.equal(await editEntry('picker', 'page.md', text, (form) => {
        assert.equal(form.querySelector('[data-alt-input]').value, 'Dusk');
        editTitle(form);
      }), text.replace('Old', 'New'), key);
      assert.equal(await editEntry('picker', 'page.md', text, (form) => type(form, key, 'Dawn')), text.replace('Dusk', 'Dawn'), key);
      assert.equal(await editEntry('picker', 'page.md', text, (form) => type(form, key, '')), '---\ntitle: Old\nbannerImage: /images/a.jpg\n---\n', key);
    }
    // Stored empty: the text goes in the key the site's template reads.
    for (const key of ['bannerImage_alt', 'bannerImageAlt']) {
      const empty = `---\ntitle: Old\nbannerImage: /images/a.jpg\n${key}: ''\n---\n`;
      assert.equal(await editEntry('picker', 'page.md', empty, editTitle), empty.replace('Old', 'New'), key);
      const filled = await editEntry('picker', 'page.md', empty, (form) => type(form, key, 'Dusk'));
      assert.equal(filled, empty.replace("''", 'Dusk'), key);
    }
    // Both stored: the one not shown is kept, but does not come back into an emptied box.
    const both = '---\ntitle: Old\nbannerImage: /images/a.jpg\nbannerImageAlt: Dusk\nbannerImage_alt: Dawn\n---\n';
    assert.equal(await editEntry('picker', 'page.md', both, editTitle), both.replace('Old', 'New'));
    assert.equal(await editEntry('picker', 'page.md', both, (form) => type(form, 'bannerImageAlt', '')), '---\ntitle: Old\nbannerImage: /images/a.jpg\n---\n');
    const added = await editEntry('picker', 'page.md', '---\ntitle: Old\nbannerImage: /images/a.jpg\n---\n', (form) => type(form, 'bannerImageAlt', 'Dusk'));
    assert.ok(added.includes('bannerImageAlt: Dusk'), added);
  });

  const NESTED = `---
title: Old
seo:
  summary: s
  extra: seo
blocks:
  - type: hero
    heading: one
    extra: block one
    empty: ''
    meta:
      tone: calm
      extra: block meta
  - type: quote
    quote: two
    extra: block two
rows:
  - label: first
    extra: row one
  - label: second
    extra: row two
cards:
  - name: card
    note: ''
    extra: card
    meta:
      tone: calm
      extra: card meta
    blocks:
      - type: quote
        quote: inner
        extra: card block
---
`;
  const click = async (element) => {
    element.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  /** Edit the one card in its item editor, and press Done. */
  const inCard = (edit) => async (form) => {
    const openEditor = () => document.querySelector('.array-item-edit-overlay');
    // The editor's module is imported on the first click, however long that takes.
    const until = async (condition) => {
      for (let attempt = 0; attempt < 500 && !condition(); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(condition(), 'the item editor opened, then closed');
    };
    await click(form.querySelector('[data-edit-card]'));
    await until(() => openEditor() !== null);
    edit(openEditor());
    await click(openEditor().querySelector('[data-save]'));
    await until(() => openEditor() === null);
  };
  const edits = [
    ['a nested object', 'summary: s', 'summary: New', (form) => type(form, 'seo.summary', 'New')],
    ['a block', 'heading: one', 'heading: New', (form) => type(form, 'blocks[0].heading', 'New')],
    ['an object in a block', 'tone: calm', 'tone: New', (form) => type(form, 'blocks[0].meta.tone', 'New')],
    ['a list row', 'label: second', 'label: New', (form) => type(form, 'rows[1].label', 'New')],
    ['a card', 'name: card', 'name: New', inCard((overlay) => type(overlay, 'name', 'New'))],
    ["a card's block", 'quote: inner', 'quote: New', inCard((overlay) => type(overlay, 'blocks[0].quote', 'New'))],
    ["a card's object", 'tone: calm\n      extra: card meta', 'tone: New\n      extra: card meta', inCard((overlay) => type(overlay, 'meta.tone', 'New'))],
    ['an emptied optional beside an extra key', '  summary: s\n', '', (form) => type(form, 'seo.summary', '')],
  ];
  for (const collection of ['nestedStrip', 'nestedStrip3', 'nestedLoose3']) {
    for (const [where, from, to, edit] of edits) {
      await check(`${collection}: ${where} edited changes only that line`, async () => {
        assert.equal(await editEntry(collection, 'page.md', NESTED, edit), NESTED.replace(from, to));
      });
    }
    await check(`${collection}: moved and deleted, each block and row keeps its own extra keys`, async () => {
      await editEntry(collection, 'moves.json', JSON.stringify({
        title: 'Old',
        blocks: [{ type: 'hero', heading: 'one', extra: 1 }, { type: 'quote', quote: 'two', extra: 2 }, { type: 'quote', quote: 'three' }],
        rows: [{ label: 'first', extra: 1 }, { label: 'second', extra: 2 }],
      }), async (form) => {
        const drag = (name, clientY) => Object.assign(new window.Event(name, { bubbles: true, cancelable: true }), { dataTransfer: {}, clientY });
        const [first, second] = form.querySelectorAll('.block-item');
        second.dispatchEvent(drag('dragstart', 0));
        first.dispatchEvent(drag('dragover', -1));
        first.dispatchEvent(drag('drop', -1));
        type(form, 'blocks[0].quote', 'moved');
        type(form, 'blocks[1].heading', 'moved too');
        type(form, 'blocks[2].quote', 'plain');
        await click(form.querySelector('.array-field[data-field="rows"] .remove-array-item'));
        type(form, 'rows[0].label', 'left');
      });
      const { blocks, rows } = JSON.parse(fs.readFileSync(filePath(`src/content/${collection}/moves.json`), 'utf8'));
      assert.deepEqual(blocks, [{ type: 'quote', quote: 'moved', extra: 2 }, { type: 'hero', heading: 'moved too', extra: 1 }, { type: 'quote', quote: 'plain' }]);
      assert.deepEqual(rows, [{ label: 'left', extra: 2 }]);
    });
  }
  for (const collection of ['nestedStrict', 'nestedStrict3']) {
    await check(`${collection}: an edited object that refuses other keys is saved without them`, async () => {
      const text = await editEntry(collection, 'page.md', NESTED, async (form) => {
        type(form, 'seo.summary', 'New');
        type(form, 'blocks[0].meta.tone', 'New');
        type(form, 'rows[0].label', 'New');
        await inCard((overlay) => {
          type(overlay, 'name', 'New');
          type(overlay, 'meta.tone', 'New');
        })(form);
      });
      const left = text.match(/extra: .*/g);
      assert.deepEqual(left, ['extra: block two', 'extra: row two', 'extra: card block'], `only what was not edited keeps its keys:\n${text}`);
    });
  }

  await check('a new entry gains nothing (control)', async () => {
    const { schema } = (await api('/collections/loose3')).collection;
    const form = document.createElement('form');
    form.innerHTML = fg.generateForm(schema, {});
    document.body.appendChild(form);
    fg.setupFormHandlers(form, () => {});
    type(form, 'title', 'New');
    assert.deepEqual(fg.extractFormData(form, schema), { title: 'New' });
  });
} finally {
  server.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
}

checker.finish();
