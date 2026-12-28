/**
 * A file() collection stored as a JSON object, `{ "<id>": {...} }` (#85).
 *
 * Astro's file() loader takes this shape as well as an array: the KEY is the
 * entry id, each value goes to the schema as written (no id is added), and an
 * `id` inside that differs from the key is ordinary data. The files store threw
 * on it, so such a collection was validated but could not be listed or edited.
 *
 * Through the real parser and the real createServer() app: list, read, save,
 * create and delete, each leaving the rest of the file byte for byte (key order
 * with number-like keys, `__proto__`, odd spacing, CRLF, `$schema`), never
 * turned into an array. Array collections are the controls (file-entry-keys
 * covers them fully). Files the store cannot edit (YAML, TOML, an object read
 * by a custom parser) are refused with a fixed sentence, not listed as empty.
 * The ids are also compared with the installed Astro's own file() loader.
 *
 *   bun tests/file-object-collection.test.js
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = path.resolve(import.meta.dir, '..');
const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-file-object-')));
process.env.ASTROADMIN_PROJECT_ROOT = projectRoot;
process.env.GIT_ENABLED = 'false';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin';
delete process.env.ADMIN_PASSWORD_HASH;
delete process.env.ASTROADMIN_CONTENT_STORE;

const inProject = (relativePath) => path.join(projectRoot, relativePath);
function writeProjectFile(relativePath, content) {
  fs.mkdirSync(path.dirname(inProject(relativePath)), { recursive: true });
  fs.writeFileSync(inProject(relativePath), content);
}

fs.symlinkSync(path.join(repoRoot, 'node_modules'), inProject('node_modules'), 'dir');
writeProjectFile('package.json', JSON.stringify({ type: 'module' }));
writeProjectFile('src/content.config.ts', `import { defineCollection, z } from 'astro:content';
import { file } from 'astro/loaders';
const person = z.object({ name: z.string(), age: z.number().optional(), tags: z.array(z.string()).optional() }).strict();
export const collections = {
  people: defineCollection({ loader: file('src/content/people.json'), schema: person }),
  crlf: defineCollection({ loader: file('src/content/crlf.json'), schema: person }),
  empty: defineCollection({ loader: file('src/content/empty.json'), schema: person }),
  // An id and a slug inside are data: the key names the entry.
  withIds: defineCollection({
    loader: file('src/content/with-ids.json'),
    schema: z.object({ id: z.string(), slug: z.string(), name: z.string() }),
  }),
  listed: defineCollection({ loader: file('src/content/listed.json'), schema: z.object({ id: z.string(), name: z.string() }) }),
  yamlTeam: defineCollection({ loader: file('src/content/team.yaml'), schema: person }),
  newYaml: defineCollection({ loader: file('src/content/not-there.yml'), schema: person }),
  tomlTeam: defineCollection({ loader: file('src/content/team.toml'), schema: person }),
  parsed: defineCollection({
    loader: file('src/content/pets.json', { parser: (text) => JSON.parse(text).dogs }),
    schema: z.object({ id: z.string() }),
  }),
};
`);

// Hand-formatted: number-like keys out of order (JSON.parse puts 2 before 10),
// one inline entry, odd spacing, a key named __proto__ and an escaped key.
const PEOPLE_JSON = `{
    "$schema": "./people.schema.json",
    "zoe": { "name": "Zoe",   "tags": ["a", "b"] },

    "10": {
        "name": "Ten",
        "age": 10
    },
    "2": {"name": "Two"},
    "__proto__": { "name": "Proto" },
    "caf\\u00e9/one" : { "name": "Café" }
}
`;
const peoplePath = inProject('src/content/people.json');
const WITH_IDS_JSON = `{
  "about": {
    "id": "different",
    "slug": "about-us",
    "name": "About"
  }
}
`;
writeProjectFile('src/content/people.json', PEOPLE_JSON);
writeProjectFile('src/content/crlf.json', '{\r\n  "9": { "name": "Nine" },\r\n  "1": { "name": "One" }\r\n}\r\n');
writeProjectFile('src/content/empty.json', '{}\n');
writeProjectFile('src/content/with-ids.json', WITH_IDS_JSON);
writeProjectFile('src/content/listed.json', '[\n  {\n    "id": "one",\n    "name": "One"\n  }\n]\n');
const YAML_TEXT = '# The team\nzoe:\n  name: Zoe # the first\n';
writeProjectFile('src/content/team.yaml', YAML_TEXT);
writeProjectFile('src/content/team.toml', '[zoe]\nname = "Zoe"\n');
const PETS_JSON = '{ "dogs": [{ "id": "rex" }], "cats": [{ "id": "tom" }] }\n';
writeProjectFile('src/content/pets.json', PETS_JSON);

let passed = 0;
const failures = [];
async function check(name, fn) {
  writeProjectFile('src/content/people.json', PEOPLE_JSON);
  try {
    await fn();
    passed++;
    console.log(`✅ ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`❌ ${name}\n   ${String(error.stack || error.message).split('\n').slice(0, 25).join('\n   ')}`);
  }
}

const { createServer } = await import('../server/index.js');
const { app } = await createServer();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

try {
  const loginResponse = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin' }),
  });
  assert.equal(loginResponse.status, 200, 'login');
  const cookie = loginResponse.headers.get('set-cookie').split(';')[0];
  const request = async (method, url, payload) => {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: { cookie, 'Content-Type': 'application/json' },
      ...(payload === undefined ? {} : { body: typeof payload === 'string' ? payload : JSON.stringify(payload) }),
    });
    const text = await response.text();
    return { status: response.status, text, json: JSON.parse(text) };
  };
  const entryUrl = (collection, slug) => `/api/content/${collection}/${encodeURIComponent(slug)}`;
  const ok = async (method, url, payload) => {
    const result = await request(method, url, payload);
    assert.equal(result.status, 200, `${method} ${url}: ${result.text}`);
    return result.json;
  };
  const people = () => fs.readFileSync(peoplePath, 'utf8');

  await check('lists the keys Astro\'s own file() loader stores, $schema left out', async () => {
    const { file } = await import(pathToFileURL(path.join(repoRoot, 'node_modules/astro/dist/content/loaders/file.js')).href);
    const stored = new Map();
    const quiet = () => {};
    await file('src/content/people.json').load({
      config: { root: pathToFileURL(`${projectRoot}/`) },
      logger: { debug: quiet, warn: quiet, error: quiet, info: quiet },
      parseData: async ({ data }) => data,
      store: { clear: () => stored.clear(), set: ({ id, data }) => stored.set(id, data) },
      collection: 'people',
    });
    assert.deepEqual([...stored.keys()], ['2', '10', 'zoe', '__proto__', 'café/one'], 'control: what Astro stores');
    assert.deepEqual((await ok('GET', '/api/collections/people')).collection.entries, [...stored.keys()]);
    const previews = (await ok('GET', '/api/collections/people/entries?preview=true')).entries;
    assert.deepEqual(previews.map((entry) => [entry.slug, entry.title, entry.data]), [...stored].map(([id, data]) => [id, data.name, data]));
    const all = (await ok('GET', '/api/collections')).collections.find(({ name }) => name === 'people');
    assert.equal(all.entryCount, 5);
  });

  await check('each entry opens by its key, with no id added, and is valid under a strict schema', async () => {
    for (const [slug, data] of [['zoe', { name: 'Zoe', tags: ['a', 'b'] }], ['10', { name: 'Ten', age: 10 }], ['__proto__', { name: 'Proto' }], ['café/one', { name: 'Café' }]]) {
      const entry = await ok('GET', entryUrl('people', slug));
      assert.deepEqual(entry.data, data, slug);
      assert.equal(entry.validation.status, 'valid', slug);
    }
    for (const missing of ['constructor', 'toString', '$schema', 'nobody']) {
      assert.equal((await request('GET', entryUrl('people', missing))).status, 404, missing);
    }
  });

  await check('a save changes only its entry: number-like keys keep their place, the rest its bytes', async () => {
    const saved = await ok('PUT', entryUrl('people', '10'), { data: { age: 11, name: 'Ten' } });
    assert.equal(saved.validation.status, 'valid', JSON.stringify(saved.validation));
    assert.equal(people(), PEOPLE_JSON.replace('"age": 10', '"age": 11'));
  });

  await check('a save with nothing changed writes the same bytes', async () => {
    for (const [slug, data] of [['zoe', { tags: ['a', 'b'], name: 'Zoe' }], ['2', { name: 'Two' }], ['__proto__', { name: 'Proto' }]]) {
      await ok('PUT', entryUrl('people', slug), { data });
      assert.equal(people(), PEOPLE_JSON, slug);
    }
  });

  await check('__proto__ is an ordinary key: saved and deleted in place, no prototype touched', async () => {
    await ok('PUT', entryUrl('people', '__proto__'), { data: { name: 'Edited' } });
    assert.equal(people(), PEOPLE_JSON.replace('{ "name": "Proto" }', '{\n        "name": "Edited"\n    }'));
    assert.equal({}.name, undefined);
    await ok('DELETE', entryUrl('people', '__proto__'));
    assert.equal(people(), PEOPLE_JSON.replace('    "__proto__": { "name": "Proto" },\n', ''));
  });

  await check('a new entry is added last under its key, with no id, in the file\'s indentation', async () => {
    const created = await ok('POST', entryUrl('people', '1'), { data: { name: 'New' } });
    assert.equal(created.validation.status, 'valid', JSON.stringify(created.validation));
    const before = PEOPLE_JSON.slice(0, PEOPLE_JSON.lastIndexOf('\n}'));
    assert.ok(people().startsWith(before), 'the existing text changed');
    assert.match(people().slice(before.length), /^,\n+ {4}"1": \{\n {8}"name": "New"\n {4}\}\n\}\n$/);
    assert.deepEqual((await ok('GET', entryUrl('people', '1'))).data, { name: 'New' });
  });

  await check('delete takes out one entry wherever it sits, and the last one leaves an empty object', async () => {
    await ok('DELETE', entryUrl('people', 'café/one'));
    assert.equal(people(), PEOPLE_JSON.replace(',\n    "caf\\u00e9/one" : { "name": "Café" }', ''));
    await ok('DELETE', entryUrl('people', '10'));
    assert.ok(people().includes('"tags": ["a", "b"] },\n\n    "2": {"name": "Two"},'), people());
    assert.equal((await request('DELETE', entryUrl('people', '10'))).status, 404);
    await ok('POST', entryUrl('empty', 'only'), { data: { name: 'Only' } });
    assert.equal(fs.readFileSync(inProject('src/content/empty.json'), 'utf8'), '{\n  "only": {\n    "name": "Only"\n  }\n}\n');
    await ok('DELETE', entryUrl('empty', 'only'));
    assert.deepEqual(JSON.parse(fs.readFileSync(inProject('src/content/empty.json'), 'utf8')), {});
  });

  await check('a CRLF file keeps its line endings and its order', async () => {
    await ok('PUT', entryUrl('crlf', '1'), { data: { name: 'Uno' } });
    assert.equal(fs.readFileSync(inProject('src/content/crlf.json'), 'utf8'),
      '{\r\n  "9": { "name": "Nine" },\r\n  "1": {\r\n    "name": "Uno"\r\n  }\r\n}\r\n');
  });

  await check('a $schema string is not an entry, and cannot be written over', async () => {
    const refused = await request('POST', entryUrl('people', '$schema'), { data: { name: 'x' } });
    assert.equal(refused.status, 400, refused.text);
    assert.equal(people(), PEOPLE_JSON);
  });

  await check('concurrent saves of different entries all land', async () => {
    await Promise.all(['zoe', '10', '2'].map((slug) => ok('PUT', entryUrl('people', slug), { data: { name: `${slug}!` } })));
    const stored = JSON.parse(people());
    assert.deepEqual([stored.zoe, stored['10'], stored['2']], [{ name: 'zoe!' }, { name: '10!' }, { name: '2!' }]);
    assert.ok(people().indexOf('"10"') < people().indexOf('"2"'), 'the order changed');
  });

  await check('an id or slug inside an entry is data: editable, saved as sent, not the entry\'s name', async () => {
    const { schema } = (await ok('GET', '/api/collections/withIds')).collection;
    assert.equal(schema.properties.id['x-astroadmin-entry-id'], undefined, 'the id is marked as the entry\'s name');
    assert.equal(schema.properties.slug['x-astroadmin-entry-id'], undefined, 'the slug is marked as the entry\'s name');
    const listed = (await ok('GET', '/api/collections/listed')).collection.schema;
    assert.equal(listed.properties.id['x-astroadmin-entry-id'], true, 'control: an array entry\'s id is marked');
    await ok('PUT', entryUrl('withIds', 'about'), { data: { id: 'changed', slug: 'about-the-team', name: 'About' } });
    assert.equal(fs.readFileSync(inProject('src/content/with-ids.json'), 'utf8'),
      WITH_IDS_JSON.replace('"different"', '"changed"').replace('"about-us"', '"about-the-team"'));
  });

  await check('control: an array collection stays an array, its new entry carrying its id', async () => {
    await ok('POST', entryUrl('listed', 'two'), { data: { name: 'Two' } });
    assert.deepEqual(JSON.parse(fs.readFileSync(inProject('src/content/listed.json'), 'utf8')), [{ id: 'one', name: 'One' }, { name: 'Two', id: 'two' }]);
  });

  await check('YAML, TOML and custom-parser files are refused with a reason, and never written', async () => {
    for (const [collection, file, text, reason] of [
      ['yamlTeam', 'team.yaml', YAML_TEXT, /stored in a YAML file/],
      ['tomlTeam', 'team.toml', null, /stored in a TOML file/],
      ['newYaml', 'not-there.yml', null, /stored in a YAML file/],
      ['parsed', 'pets.json', PETS_JSON, /custom parser/],
    ]) {
      const before = text ?? (fs.existsSync(inProject(`src/content/${file}`)) ? fs.readFileSync(inProject(`src/content/${file}`), 'utf8') : null);
      for (const [method, url, payload] of [
        ['GET', `/api/collections/${collection}`],
        ['GET', `/api/collections/${collection}/entries`],
        ['GET', `/api/collections/${collection}/entries?preview=true`],
        ['GET', entryUrl(collection, 'zoe')],
        ['PUT', entryUrl(collection, 'zoe'), { data: { name: 'x' } }],
        ['POST', entryUrl(collection, 'new'), { data: { name: 'x' } }],
        ['DELETE', entryUrl(collection, 'zoe')],
      ]) {
        const refused = await request(method, url, payload);
        assert.equal(refused.status, 400, `${method} ${url}: ${refused.status} ${refused.text}`);
        assert.match(refused.json.message, reason, `${method} ${url}`);
        assert.ok(!refused.text.includes(projectRoot), 'a server path in the refusal');
      }
      const after = fs.existsSync(inProject(`src/content/${file}`)) ? fs.readFileSync(inProject(`src/content/${file}`), 'utf8') : null;
      assert.equal(after, before, `${file} was written`);
    }
    // The whole list still loads, and says why such a collection has no entries.
    const { collections } = await ok('GET', '/api/collections');
    assert.match(collections.find(({ name }) => name === 'yamlTeam').uneditable, /YAML/);
    const editable = collections.find(({ name }) => name === 'people');
    assert.equal(editable.entryCount, 5, 'control');
    assert.equal('uneditable' in editable, false, 'control');
  });
} finally {
  server.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
}

console.log('='.repeat(40));
console.log(`\n📊 ${passed} passed, ${failures.length} failed\n`);
process.exit(failures.length > 0 ? 1 : 0);
