/**
 * Single-entry collections (#106, server/utils/singletons.js), over HTTP
 * through the real createServer() app and the real schema parser.
 *
 * Pins:
 *   - what the collections API says of each collection (`singleton`): a file()
 *     collection whose `id` is a required literal (a number too), one keyed by
 *     a literal `slug` that no entry can hold an `id` beside (.strict()), and
 *     any collection `singletons` in astroadmin.config.js
 *     names. Controls: an ordinary file() collection, a glob() one whose
 *     schema has a literal id (its entries are keyed by file), and a literal
 *     id an entry may leave out for its slug are not single-entry, nor is one
 *     whose entries may carry an `id` beside a shared literal slug, or whose
 *     literal id is optional or read through a z.preprocess(), in both zods;
 *   - the check and the write are one step: of two deletes at once the last
 *     entry stays, and of two creates only one is made;
 *   - the server refuses a second entry and the deletion of the one there
 *     (409, a fixed sentence) and the file is byte-identical; editing the
 *     entry works, and an ordinary collection still takes both;
 *   - an empty or missing file: the entry can be created, under its fixed name
 *     only, and then no other;
 *   - a stray second entry can be edited and deleted, the fixed one not; where
 *     only the config says so, any can be deleted until one is left;
 *   - a file() collection stored as an OBJECT is keyed by its keys, so a
 *     literal `id` inside its entries does not make it single-entry;
 *   - `singletons` naming an undeclared collection is a warning, once.
 * Translations are single-entry-translations.test.js's. The buttons are checked in Chromium by new-entry-browser.test.js.
 *
 *   bun tests/single-entry.test.js     (<1 s)
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zodToJsonSchema from 'zod-to-json-schema';
import { z as zod3 } from 'zod/v3';
import { createChecker } from './helpers/check.js';

const repoRoot = path.resolve(import.meta.dir, '..');
const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-single-entry-')));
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
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const readJsonFile = (relativePath) => JSON.parse(fs.readFileSync(filePath(relativePath), 'utf8'));

fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(projectRoot, 'node_modules'), 'dir');
writeProjectFile('package.json', JSON.stringify({ type: 'module' }));
writeProjectFile('astroadmin.config.js', "export default { singletons: ['banner', 'emptyBanner', 'raceList', 'raceFolder', 'bannner'] };\n");
writeProjectFile('src/content.config.ts', `import { defineCollection, z } from 'astro:content';
import { file, glob } from 'astro/loaders';
import { z as z3 } from 'zod/v3';
const from = (name, schema) => defineCollection({ loader: file('src/data/' + name + '.json'), schema });
const list = (name, schema) => from(name, z.object(schema));
const folder = (name, schema) => defineCollection({ loader: glob({ pattern: '**/*.json', base: './src/content/' + name }), schema: z.object(schema) });
const title = z.string();
export const collections = {
  siteSettings: list('siteSettings', { id: z.literal('site-settings'), title }),
  bySlug: from('bySlug', z.object({ slug: z.literal('only'), title }).strict()),
  sharedSlug: list('sharedSlug', { slug: z.literal('shared'), title }),
  sharedSlug3: from('sharedSlug3', z3.object({ slug: z3.literal('shared'), title: z3.string() })),
  optionalId: list('optionalId', { id: z.literal('plain').optional(), title }),
  optionalId3: from('optionalId3', z3.object({ id: z3.literal('plain').optional(), title: z3.string() })),
  prepared: list('prepared', { id: z.preprocess((value) => String(value).toLowerCase(), z.literal('x')), title }),
  prepared3: from('prepared3', z3.object({ id: z3.preprocess((value) => String(value).toLowerCase(), z3.literal('x')), title: z3.string() })),
  raceList: list('raceList', { title }),
  raceFolder: folder('raceFolder', { title }),
  numbered: list('numbered', { id: z.literal(1), title }),
  missing: list('missing', { id: z.literal('fixed'), title }),
  stray: list('stray', { id: z.literal('real'), title }),
  people: list('people', { id: z.string(), title }),
  keyed: list('keyed', { id: z.literal('settings'), title }),
  eitherKey: list('eitherKey', { id: z.literal('a').optional(), slug: z.string(), title }),
  banner: folder('banner', { title }),
  emptyBanner: folder('emptyBanner', { title }),
  literalInFolder: folder('literalInFolder', { id: z.literal('x'), title }),
};
`);
writeProjectFile('src/data/siteSettings.json', json([{ id: 'site-settings', title: 'S' }]));
writeProjectFile('src/data/bySlug.json', json([{ slug: 'only', title: 'S' }]));
for (const name of ['sharedSlug', 'sharedSlug3']) {
  writeProjectFile(`src/data/${name}.json`, json([{ id: 'one', slug: 'shared', title: 'A' }, { id: 'two', slug: 'shared', title: 'B' }]));
}
for (const name of ['optionalId', 'optionalId3']) {
  writeProjectFile(`src/data/${name}.json`, json([{ id: 'plain', title: 'A' }, { slug: 'two', title: 'B' }]));
}
writeProjectFile('src/data/raceList.json', json([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }]));
writeProjectFile('src/content/raceFolder/a.json', json({ title: 'A' }));
writeProjectFile('src/content/raceFolder/b.json', json({ title: 'B' }));
writeProjectFile('src/data/numbered.json', json([{ id: 1, title: 'S' }]));
writeProjectFile('src/data/stray.json', json([{ id: 'real', title: 'S' }, { id: 'copy', title: 'C' }]));
writeProjectFile('src/data/people.json', json([{ id: 'ada', title: 'Ada' }]));
writeProjectFile('src/data/keyed.json', json({ en: { id: 'settings', title: 'E' } }));
writeProjectFile('src/data/eitherKey.json', json([{ slug: 'b', title: 'B' }]));
writeProjectFile('src/content/banner/one.json', json({ title: 'One' }));
writeProjectFile('src/content/banner/two.json', json({ title: 'Two' }));
writeProjectFile('src/content/literalInFolder/x.json', json({ id: 'x', title: 'X' }));

const { check, finish } = createChecker();

const warnings = [];
const realWarn = console.warn;
console.warn = (...args) => { warnings.push(args.join(' ')); };

const { createServer } = await import('../server/index.js');
const { app } = await createServer();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

try {
  const login = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin' }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const request = async (method, url, body) => {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: { cookie, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const save = (collection, slug, data) => request('POST', `/api/content/${collection}/${slug}`, { data, type: 'data' });
  const remove = (collection, slug) => request('DELETE', `/api/content/${collection}/${slug}`);
  const singletons = async () => {
    const { collections } = (await request('GET', '/api/collections')).body;
    return Object.fromEntries(collections.map(({ name, singleton }) => [name, singleton]));
  };

  const CREATE = 'This collection holds one entry only, so another cannot be added.';
  const DELETE = 'This entry cannot be deleted: the site always needs it.';

  await check('the collections API says which collections hold one entry, and what may be done', async () => {
    assert.deepEqual(await singletons(), {
      siteSettings: { entryId: 'site-settings', canCreate: false, keep: ['site-settings'] },
      bySlug: { entryId: 'only', canCreate: false, keep: ['only'] },
      numbered: { entryId: '1', canCreate: false, keep: ['1'] },
      missing: { entryId: 'fixed', canCreate: true, keep: [] },
      stray: { entryId: 'real', canCreate: false, keep: ['real'] },
      people: null,
      keyed: null,
      eitherKey: null,
      sharedSlug: null,
      sharedSlug3: null,
      optionalId: null,
      optionalId3: null,
      prepared: null,
      prepared3: null,
      raceList: { entryId: null, canCreate: false, keep: [] },
      raceFolder: { entryId: null, canCreate: false, keep: [] },
      banner: { entryId: null, canCreate: false, keep: [] },
      emptyBanner: { entryId: null, canCreate: true, keep: [] },
      literalInFolder: null,
    });
  });

  await check('a second entry and deleting the one there are refused, and the file is untouched', async () => {
    for (const [collection, slug] of [['siteSettings', 'site-settings'], ['bySlug', 'only'], ['numbered', '1']]) {
      const before = fs.readFileSync(filePath(`src/data/${collection}.json`), 'utf8');
      const created = await save(collection, 'another', { title: 'X' });
      assert.equal(created.status, 409, `${collection}: ${JSON.stringify(created.body)}`);
      assert.deepEqual(created.body, { success: false, error: 'Entry not created', message: CREATE });
      const deleted = await remove(collection, slug);
      assert.equal(deleted.status, 409, `${collection}: ${JSON.stringify(deleted.body)}`);
      assert.deepEqual(deleted.body, { success: false, error: 'Entry not deleted', message: DELETE });
      assert.equal(fs.readFileSync(filePath(`src/data/${collection}.json`), 'utf8'), before);
      // Positive control: the entry itself still saves.
      assert.equal((await save(collection, slug, { title: 'Edited' })).status, 200);
      assert.equal(readJsonFile(`src/data/${collection}.json`)[0].title, 'Edited');
    }
  });

  await check('an ordinary collection whose entries share a literal slug, or may leave out a literal id, takes and gives up entries', async () => {
    const entries = { sharedSlug: ['one', { id: 'next', slug: 'shared', title: 'N' }], optionalId: ['plain', { slug: 'next', title: 'N' }] };
    for (const name of ['sharedSlug', 'sharedSlug3', 'optionalId', 'optionalId3']) {
      const [first, added] = entries[name.replace('3', '')];
      assert.equal((await save(name, 'next', added)).status, 200, name);
      assert.equal((await remove(name, first)).status, 200, name);
      assert.equal(readJsonFile(`src/data/${name}.json`).length, 2, name);
    }
  });

  await check('two deletes at once leave the last entry, and two creates at once make one', async () => {
    const raceFiles = () => fs.readdirSync(filePath('src/content/raceFolder'));
    const holds = { raceList: () => readJsonFile('src/data/raceList.json').length, raceFolder: () => raceFiles().length };
    for (const [name, count] of Object.entries(holds)) {
      assert.equal(count(), 2, `${name}: control`);
      const deleted = await Promise.all([remove(name, 'a'), remove(name, 'b')]);
      assert.deepEqual(deleted.map(({ status }) => status).sort(), [200, 409], name);
      assert.equal(count(), 1, name);
    }
    writeProjectFile('src/data/raceList.json', '[]\n');
    for (const file of raceFiles()) fs.rmSync(filePath(`src/content/raceFolder/${file}`));
    for (const [name, count] of Object.entries(holds)) {
      const created = await Promise.all(['one', 'two', 'three'].map((slug) => save(name, slug, { title: 'New' })));
      assert.deepEqual(created.map(({ status }) => status).sort(), [200, 409, 409], name);
      assert.equal(count(), 1, name);
    }
  });

  await check('a new entry gets no id or slug the schema refuses', async () => {
    const created = { sharedSlug: { slug: 'shared', title: 'N' }, optionalId: { title: 'N' } };
    for (const name of ['sharedSlug', 'sharedSlug3', 'optionalId', 'optionalId3']) {
      const before = fs.readFileSync(filePath(`src/data/${name}.json`), 'utf8');
      for (const start of [before, '[]\n']) {
        writeProjectFile(`src/data/${name}.json`, start);
        const { status, body } = await save(name, 'fresh', created[name.replace('3', '')]);
        assert.equal(status, 200, name);
        assert.deepEqual(body.validation, { status: 'valid', issues: [] }, `${name}: ${JSON.stringify(readJsonFile(`src/data/${name}.json`))}`);
        assert.equal((await request('GET', `/api/content/${name}/fresh`)).status, 200, name);
      }
    }
  });

  await check('what a publish brings in while a save or a delete waits for it counts', async () => {
    const { withCheckoutExclusive } = await import('../server/utils/checkout-lock.js');
    const entry = (id) => ({ id, title: id });
    const during = async (before, action, after) => {
      writeProjectFile('src/data/raceList.json', json(before));
      let waiting;
      await withCheckoutExclusive(async () => {
        waiting = action();
        await new Promise((resolve) => setTimeout(resolve, 100));
        writeProjectFile('src/data/raceList.json', json(after));
      });
      const { status } = await waiting;
      return [status, readJsonFile('src/data/raceList.json').map(({ id }) => id)];
    };
    assert.deepEqual(await during([entry('a'), entry('b')], () => remove('raceList', 'a'), [entry('a')]), [409, ['a']]);
    assert.deepEqual(await during([], () => save('raceList', 'mine', { title: 'M' }), [entry('theirs')]), [409, ['theirs']]);
    assert.deepEqual(await during([entry('a')], () => remove('raceList', 'a'), [entry('a'), entry('b')]), [200, ['b']], 'control');
  });

  await check('a missing file: the entry is created under its fixed name, and no other', async () => {
    assert.equal((await save('missing', 'other', { title: 'X' })).status, 409);
    assert.equal(fs.existsSync(filePath('src/data/missing.json')), false);
    const created = await save('missing', 'fixed', { id: 'fixed', title: 'First' });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.validation.status, 'valid');
    assert.deepEqual(readJsonFile('src/data/missing.json'), [{ id: 'fixed', title: 'First' }]);
    assert.deepEqual((await singletons()).missing, { entryId: 'fixed', canCreate: false, keep: ['fixed'] });
    assert.equal((await save('missing', 'other', { title: 'X' })).status, 409);
  });

  await check('a stray entry beside the fixed one can be edited and deleted', async () => {
    assert.equal((await save('stray', 'copy', { title: 'Edited' })).status, 200);
    assert.equal((await remove('stray', 'real')).status, 409);
    assert.equal((await remove('stray', 'copy')).status, 200);
    assert.deepEqual(readJsonFile('src/data/stray.json').map((entry) => entry.id), ['real']);
  });

  await check('a configured collection: no third entry, and deletes until one is left', async () => {
    assert.equal((await save('banner', 'three', { title: 'X' })).status, 409);
    assert.equal(fs.existsSync(filePath('src/content/banner/three.json')), false);
    assert.equal((await remove('banner', 'two')).status, 200);
    assert.equal((await remove('banner', 'one')).status, 409);
    assert.equal(fs.existsSync(filePath('src/content/banner/one.json')), true);
    assert.equal((await save('emptyBanner', 'any-name', { title: 'First' })).status, 200);
    assert.equal((await save('emptyBanner', 'next', { title: 'X' })).status, 409);
  });

  await check('control: an ordinary collection takes a new entry and gives up its last', async () => {
    assert.equal((await save('people', 'bo', { title: 'Bo' })).status, 200);
    assert.equal((await remove('people', 'bo')).status, 200);
    assert.equal((await remove('people', 'ada')).status, 200);
    assert.deepEqual(readJsonFile('src/data/people.json'), []);
  });

  await check('an object file with a literal id inside its entries takes a second key, and gives it up', async () => {
    const created = await save('keyed', 'fr', { id: 'settings', title: 'F' });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.deepEqual(readJsonFile('src/data/keyed.json'), { en: { id: 'settings', title: 'E' }, fr: { id: 'settings', title: 'F' } });
    assert.equal((await remove('keyed', 'en')).status, 200);
    assert.deepEqual(Object.keys(readJsonFile('src/data/keyed.json')), ['fr']);
  });

  await check('`singletons` naming an undeclared collection warns once', async () => {
    const named = warnings.filter((line) => line.includes('"bannner"'));
    assert.equal(named.length, 1, JSON.stringify(warnings));
  });

  await check("zod 3's literal id is read the same way", async () => {
    const { pinnedEntryId } = await import('../server/utils/singletons.js');
    const parsed = (schema) => ({ loaderType: 'file', schema: zodToJsonSchema(schema, { $refStrategy: 'none' }) });
    assert.equal(pinnedEntryId(parsed(zod3.object({ id: zod3.literal('x'), title: zod3.string() }))), 'x');
    assert.equal(pinnedEntryId(parsed(zod3.object({ id: zod3.string() }))), null);
    const { loadSchemas } = await import('../server/utils/collections.js');
    const { prepared, prepared3 } = await loadSchemas();
    assert.equal(prepared.schema.properties.id.const, 'x', 'control: a preprocessed literal is still a const');
    assert.equal(pinnedEntryId(prepared), null, "a preprocessor can make other ids the literal");
    assert.equal(pinnedEntryId(prepared3), null);
  });
} finally {
  console.warn = realWarn;
  server.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
}

finish();
