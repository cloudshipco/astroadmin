/**
 * A single-entry collection (`singletons`) on a site with translations: what
 * cannot be deleted is one file, not the entry (server/utils/singletons.js),
 * over HTTP through the real createServer() app.
 *
 * Pins, for each set of files, which DELETE is refused and what the
 * collections API tells the editor (`keep`, `keepLocale`):
 *   - a translation can be deleted while the default language's file is there,
 *     whether that file is `home.en.md` or `home.md`;
 *   - the default language's last file cannot, even when a translation of it,
 *     or an entry that is only a translation, would remain;
 *   - with no file in the default language, the last translation cannot;
 *   - of two entries in the default language either can go, and then not the
 *     other; a translation that does not exist is a 404, not a refusal;
 *   - a second entry is still refused, and a translation of the one there taken;
 *   - a file() collection, single-entry or not, has no translations: a request
 *     for one in another language is refused (400) and changes nothing.
 *
 *   bun tests/single-entry-translations.test.js     (<1 s)
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChecker } from './helpers/check.js';

const repoRoot = path.resolve(import.meta.dir, '..');
const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-single-translations-')));
process.env.ASTROADMIN_PROJECT_ROOT = projectRoot;
process.env.GIT_ENABLED = 'false';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin';
delete process.env.ADMIN_PASSWORD_HASH;
delete process.env.ASTROADMIN_CONTENT_STORE;

const pagesFolder = path.join(projectRoot, 'src/content/page');
fs.mkdirSync(path.join(projectRoot, 'src/data'), { recursive: true });
fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(projectRoot, 'node_modules'), 'dir');
fs.writeFileSync(path.join(projectRoot, 'package.json'), '{"type":"module"}');
fs.writeFileSync(path.join(projectRoot, 'src/data/settings.json'), '[{"id":"one","title":"S"}]\n');
const NEWS = '{\n  "first": { "title": "Hello" }\n}\n';
fs.writeFileSync(path.join(projectRoot, 'src/data/news.json'), NEWS);
fs.writeFileSync(path.join(projectRoot, 'astroadmin.config.js'),
  "export default { i18n: { enabled: true, defaultLocale: 'en', locales: ['en', 'fr', 'de'] }, singletons: ['page', 'settings'] };\n");
fs.writeFileSync(path.join(projectRoot, 'src/content.config.ts'), `import { defineCollection, z } from 'astro:content';
import { file, glob } from 'astro/loaders';
const schema = z.object({ title: z.string() });
export const collections = {
  page: defineCollection({ loader: glob({ pattern: '**/*.md', base: './src/content/page' }), schema }),
  settings: defineCollection({ loader: file('src/data/settings.json'), schema }),
  news: defineCollection({ loader: file('src/data/news.json'), schema }),
};
`);

const { check, finish } = createChecker();
const { createServer } = await import('../server/index.js');
const { app } = await createServer();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

try {
  const login = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'admin' }),
  });
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' };
  const request = async (method, url, body) => {
    const response = await fetch(`${base}/api${url}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  const remove = async (slug, locale) => (await request('DELETE', `/content/page/${slug}?locale=${locale}`)).status;
  const save = async (slug, locale) => (await request('POST', `/content/page/${slug}?locale=${locale}`, { data: { title: 'N' }, body: '' })).status;
  const singletonOf = async (name) => (await request('GET', '/collections')).body.collections.find((collection) => collection.name === name).singleton;
  const files = () => fs.readdirSync(pagesFolder).sort();
  /** Start again from just these files. */
  function only(...names) {
    fs.rmSync(pagesFolder, { recursive: true, force: true });
    fs.mkdirSync(pagesFolder, { recursive: true });
    for (const name of names) fs.writeFileSync(path.join(pagesFolder, name), '---\ntitle: T\n---\n');
  }

  await check('translations go, the default language stays', async () => {
    only('home.en.md', 'home.fr.md', 'home.de.md');
    assert.deepEqual(await singletonOf('page'), { entryId: null, canCreate: false, keep: ['home'], keepLocale: 'en' });
    assert.equal(await remove('home', 'en'), 409);
    assert.equal(await remove('home', 'fr'), 200);
    assert.equal(await remove('home', 'fr'), 404, 'a translation that is not there');
    assert.equal(await remove('home', 'de'), 200);
    assert.equal(await remove('home', 'en'), 409);
    assert.deepEqual(files(), ['home.en.md']);
  });

  await check('the default language can be the file with no language in its name', async () => {
    only('home.md', 'home.fr.md');
    assert.deepEqual(await singletonOf('page'), { entryId: null, canCreate: false, keep: ['home'], keepLocale: null });
    assert.equal(await remove('home', 'fr'), 200);
    assert.deepEqual(files(), ['home.md']);
  });

  await check('an entry that is only a translation does not free the default language file', async () => {
    only('home.en.md', 'old.fr.md');
    assert.equal(await remove('home', 'en'), 409);
    assert.equal(await remove('old', 'fr'), 200);
    assert.deepEqual(files(), ['home.en.md']);
  });

  await check('with nothing in the default language, the last translation stays', async () => {
    only('home.fr.md', 'home.de.md');
    assert.deepEqual((await singletonOf('page')).keep, []);
    assert.equal(await remove('home', 'fr'), 200);
    assert.deepEqual(await singletonOf('page'), { entryId: null, canCreate: false, keep: ['home'], keepLocale: 'de' });
    assert.equal(await remove('home', 'de'), 409);
    assert.deepEqual(files(), ['home.de.md']);
  });

  await check('two last translations deleted at once: one stays', async () => {
    only('home.fr.md', 'home.de.md');
    assert.deepEqual((await Promise.all([remove('home', 'fr'), remove('home', 'de')])).sort(), [200, 409]);
    assert.equal(files().length, 1);
  });

  await check('of two entries either can go, and then not the other', async () => {
    only('home.en.md', 'copy.en.md', 'copy.fr.md');
    assert.equal(await remove('home', 'en'), 200);
    assert.equal(await remove('copy', 'en'), 409);
  });

  await check('a second entry is refused, a translation of the one there taken', async () => {
    only('home.en.md');
    assert.equal(await save('other', 'en'), 409);
    assert.equal(await save('home', 'fr'), 200);
    assert.deepEqual(files(), ['home.en.md', 'home.fr.md']);
  });

  await check('a file() collection has no translations: another language is refused, the entry untouched', async () => {
    const { collections } = (await request('GET', '/collections')).body;
    const translatable = Object.fromEntries(collections.map((collection) => [collection.name, collection.translatable]));
    assert.deepEqual(translatable, { page: true, settings: false, news: false });
    const url = '/content/news/first';
    for (const [method, body] of [['GET'], ['POST', { data: { title: 'Bonjour' } }], ['PUT', { data: { title: 'Bonjour' } }], ['DELETE']]) {
      const refused = await request(method, `${url}?locale=fr`, body);
      assert.equal(refused.status, 400, method);
      assert.equal(refused.body.message, 'The entries of this collection have no translations');
    }
    assert.equal(fs.readFileSync(path.join(projectRoot, 'src/data/news.json'), 'utf8'), NEWS);
    for (const query of ['', '?locale=en']) assert.deepEqual((await request('GET', url + query)).body.data, { title: 'Hello' });
    assert.equal((await request('DELETE', `${url}?locale=en`)).status, 200, 'control: the entry itself can be deleted');
  });

  await check('control: the one entry of a single-entry file() collection stays', async () => {
    assert.deepEqual(await singletonOf('settings'), { entryId: null, canCreate: false, keep: ['one'] });
    for (const query of ['', '?locale=en']) assert.equal((await request('DELETE', `/content/settings/one${query}`)).status, 409);
  });
} finally {
  server.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
}
finish();
