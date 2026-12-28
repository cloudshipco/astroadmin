/**
 * Stored top-level keys the schema has no field for (#66), through the real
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
 *     beside it, so a cleared alt stays cleared after a reload;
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

const window = new Window({ url: 'http://localhost/' });
globalThis.window = window;
for (const name of ['document', 'FormData', 'CSS', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'MutationObserver']) globalThis[name] = window[name];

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
};
`);

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`✅ ${name}`);
  } catch (error) {
    failed++;
    console.log(`❌ ${name}\n   ${String(error.message).split('\n').slice(0, 24).join('\n   ')}`);
  } finally {
    document.body.innerHTML = '';
  }
}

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
    edit(form);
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
  for (const collection of ['loose', 'loose3']) {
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

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
