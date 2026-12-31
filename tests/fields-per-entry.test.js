/**
 * A field that is hidden or fixed for some entries (#46):
 * `.meta({ hideFor: [slug], readOnlyFor: [slug] })`.
 *
 * Neither has a control, so what matters is the save: every stored value of
 * such a field is still in the file, byte for byte, when another field is
 * edited, whatever its kind (required, null, '', a list, an object, an image
 * whose alt box is shown), in a loose and a .strict() schema. A required field
 * with nothing stored is shown, or nobody could fill it in.
 *
 * Through the real parser (zod 4), createServer() app and renderer.
 *
 *   bun tests/fields-per-entry.test.js
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Window } from 'happy-dom';
import { createChecker } from './helpers/check.js';

const window = new Window({ url: 'http://localhost/' });
for (const name of ['document', 'FormData', 'CSS', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'MutationObserver']) globalThis[name] = window[name];
globalThis.window = window;

const repoRoot = path.resolve(import.meta.dir, '..');
const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-fields-per-entry-')));
Object.assign(process.env, { ASTROADMIN_PROJECT_ROOT: projectRoot, GIT_ENABLED: 'false', ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'admin' });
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
const hide = { hideFor: ['faq', 'help/contact'] };
const fields = {
  title: z.string(),
  slug: z.string().meta({ label: 'Address', readOnlyFor: ['faq'] }),
  navLabel: z.string().meta(hide),
  navOrder: z.number().nullable().meta(hide),
  menu: z.boolean().default(false).meta(hide),
  tagline: z.string().optional().meta(hide),
  heroImage: z.string().optional().meta(hide),
  heroImageAlt: z.string().optional(),
  tags: z.array(z.string()).optional().meta(hide),
  seo: z.object({ text: z.string(), extra: z.string().optional() }).optional().meta(hide),
  steps: z.array(z.string()).optional().meta({ readOnlyFor: ['faq'] }),
  layout: z.literal('page').meta(hide),
  published: z.coerce.date().optional().meta({ readOnlyFor: ['faq'] }),
  updated: z.coerce.date().optional().meta(hide),
};
const pages = (name, schema) => defineCollection({ loader: glob({ pattern: '**/*.json', base: './src/content/' + name }), schema });
export const collections = { posts: defineCollection({ loader: glob({ pattern: '**/*.md', base: './src/content/posts' }), schema: z.object({ title: z.string(), published: fields.published, updated: fields.updated }) }), pages: pages('pages', z.object(fields)), strictPages: pages('strictPages', z.object(fields).strict()) };
`);
const STORED = {
  title: 'Questions', slug: '/faq', navLabel: '', navOrder: null, menu: true, tagline: '',
  heroImage: '/images/a.jpg', heroImageAlt: 'A <b>photo</b>', tags: [], seo: { text: 'x', extra: '' }, steps: ['one', 'two'], layout: 'page',
};
const serialise = (data) => `${JSON.stringify(data, null, 2)}\n`;

const { check, finish } = createChecker();
const { generateForm, extractFormData, setupFormHandlers, bindOriginalValues } = await import('../ui/form-generator.js');
const { createServer } = await import('../server/index.js');
const { app } = await createServer();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

try {
  const login = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'admin' }),
  });
  assert.equal(login.status, 200, 'login');
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const getJson = async (url) => {
    const response = await fetch(`${base}${url}`, { headers: { cookie } });
    assert.equal(response.status, 200, `${url}: ${await response.clone().text()}`);
    return response.json();
  };
  /** An entry opened as the dashboard opens it. */
  async function open(collection, slug, data) {
    writeProjectFile(`src/content/${collection}/${slug}.json`, serialise(data));
    const { schema } = (await getJson(`/api/collections/${collection}`)).collection;
    const entry = await getJson(`/api/content/${collection}/${encodeURIComponent(slug)}`);
    const form = document.createElement('form');
    form.innerHTML = generateForm(schema, entry.data, slug);
    document.body.appendChild(form);
    setupFormHandlers(form, () => {});
    bindOriginalValues(form, entry.data);
    const save = async () => {
      const response = await fetch(`${base}/api/content/${collection}/${encodeURIComponent(slug)}`, {
        method: 'POST', headers: { cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: extractFormData(form, schema), type: 'data' }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return { validation: (await response.json()).validation, text: fs.readFileSync(filePath(`src/content/${collection}/${slug}.json`), 'utf8') };
    };
    const type = (name, text) => {
      const control = form.querySelector(`[name="${name}"]`);
      control.value = text;
      control.dispatchEvent(new window.Event('input', { bubbles: true }));
    };
    return { form, schema, save, type };
  }
  const HIDDEN = ['navLabel', 'navOrder', 'menu', 'tagline', 'heroImage', 'tags', 'seo'];
  const shows = (form, name) => form.querySelector(`[name="${name}"], [name^="${name}["], [name^="${name}."], [data-field="${name}"], [data-object-field="${name}"], [data-array-items="${name}"]`) !== null;

  for (const collection of ['pages', 'strictPages']) {
    await check(`${collection}: hidden and fixed fields keep their stored values when the title is edited`, async () => {
      const { form, save, type } = await open(collection, 'faq', STORED);
      for (const name of HIDDEN) assert.ok(!shows(form, name) && !form.querySelector(`[data-readonly-field="${name}"]`), `${name} is hidden`);
      type('title', 'Common questions');
      const { text, validation } = await save();
      assert.equal(text, serialise({ ...STORED, title: 'Common questions' }));
      assert.equal(validation.status, 'valid', JSON.stringify(validation));
    });
  }

  await check('control: another entry shows every field, and an edit of one is saved', async () => {
    const { form, save, type } = await open('pages', 'about', STORED);
    for (const name of [...HIDDEN, 'slug', 'steps']) assert.ok(shows(form, name), `${name} is shown`);
    type('navLabel', 'About');
    assert.equal(JSON.parse((await save()).text).navLabel, 'About');
  });

  await check('a slug with a folder is matched whole', async () => {
    assert.ok(!shows((await open('pages', 'help/contact', STORED)).form, 'navLabel'));
    assert.ok(shows((await open('pages', 'contact', STORED)).form, 'navLabel'));
  });

  await check('a fixed field shows its label and value as text, with nothing to edit', async () => {
    const { form } = await open('pages', 'faq', STORED);
    const text = (name) => form.querySelector(`[data-readonly-field="${name}"]`).textContent.replace(/\s+/g, ' ').trim();
    assert.match(text('slug'), /^Address \/faq This is fixed for this entry/);
    assert.match(text('steps'), /2 items/);
    assert.equal(form.querySelectorAll('[data-readonly-field] :is(input, textarea, select, button)').length, 0);
  });

  await check('an image is hidden while its alt box stays: the alt is edited once, the image kept', async () => {
    const { form, save, type } = await open('pages', 'faq', STORED);
    assert.equal(form.querySelectorAll('[name="heroImageAlt"]').length, 1);
    type('heroImageAlt', 'Another');
    assert.equal((await save()).text, serialise({ ...STORED, heroImageAlt: 'Another' }));
  });

  await check('a required field with nothing stored is shown; an optional one, or one with a default, is not', async () => {
    const { navLabel, tagline, menu, ...rest } = STORED;
    const { form } = await open('pages', 'faq', rest);
    assert.ok(shows(form, 'navLabel'));
    assert.ok(!shows(form, 'tagline'));
    assert.ok(!shows(form, 'menu'));
  });

  await check('dates: a fixed one is shown as a date, and both keep their YAML form', async () => {
    const stored = '---\ntitle: Post\npublished: 2026-01-05\nupdated: 2026-02-06T07:08:09Z\n---\n\nWords.\n';
    writeProjectFile('src/content/posts/faq.md', stored);
    const { schema } = (await getJson('/api/collections/posts')).collection;
    const entry = await getJson('/api/content/posts/faq');
    const form = document.createElement('form');
    form.innerHTML = generateForm(schema, entry.data, 'faq');
    bindOriginalValues(form, entry.data);
    assert.equal(form.querySelector('[data-readonly-field="published"] .form-readonly-value').textContent, '2026-01-05');
    const title = form.querySelector('[name="title"]');
    title.value = 'Post two';
    title.dispatchEvent(new window.Event('input', { bubbles: true }));
    const response = await fetch(`${base}/api/content/posts/faq`, {
      method: 'POST', headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: extractFormData(form, schema), type: 'content' }),
    });
    assert.equal(response.status, 200);
    assert.equal(fs.readFileSync(filePath('src/content/posts/faq.md'), 'utf8'), stored.replace('Post', 'Post two'));
  });

  await check('a stored value is text, never markup', async () => {
    const { form } = await open('pages', 'faq', { ...STORED, slug: '<img src=x onerror=alert(1)>' });
    assert.equal(form.querySelector('[data-readonly-field="slug"] img'), null);
    assert.ok(form.querySelector('[data-readonly-field="slug"]').textContent.includes('<img src=x'));
  });

  await check('a new entry shows every field', async () => {
    const { schema } = await open('pages', 'faq', STORED);
    const form = document.createElement('form');
    form.innerHTML = generateForm(schema, {});
    for (const name of [...HIDDEN, 'slug']) assert.ok(shows(form, name), name);
  });
} finally {
  server.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
}
finish();
