/**
 * Content files that start with a UTF-8 byte order mark (#112), as some
 * Windows editors write them.
 *
 * JSON: JSON.parse refuses the mark, so such an entry could not be opened, and
 * a file() collection in one was listed as empty. Astro's loaders use
 * JSON.parse too, so the site cannot be built with such a file: the entry now
 * opens, a save changes only what was edited and keeps the mark, and its
 * validation says what is wrong, whether or not its data is valid.
 *
 * Markdown: Astro and gray-matter both read past the mark. A save dropped it and
 * wrote the frontmatter out afresh; now it stays, and so does the rest.
 *
 * Through the real createServer() app, files compared as bytes. "control"
 * checks passed before the fix as well.
 *
 *   bun tests/byte-order-mark.test.js
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseFrontmatter as astroParse } from '@astrojs/internal-helpers/frontmatter';
import { file as astroFile } from 'astro/loaders';
import { createChecker } from './helpers/check.js';

const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-byte-order-mark-')));
process.env.ASTROADMIN_PROJECT_ROOT = projectRoot;
process.env.GIT_ENABLED = 'false';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin';
delete process.env.ADMIN_PASSWORD_HASH;
delete process.env.ASTROADMIN_CONTENT_STORE;

const MARK = Buffer.from([0xef, 0xbb, 0xbf]);
const marked = (text) => Buffer.concat([MARK, Buffer.from(text)]);
const inProject = (relativePath) => path.join(projectRoot, relativePath);
function writeProjectFile(relativePath, content) {
  fs.mkdirSync(path.dirname(inProject(relativePath)), { recursive: true });
  fs.writeFileSync(inProject(relativePath), content);
}
const assertBytes = (relativePath, expected, message) => {
  const actual = fs.readFileSync(inProject(relativePath));
  assert.ok(actual.equals(Buffer.from(expected)), `${message ?? relativePath}: ${JSON.stringify(actual.toString('utf8'))}`);
};

fs.symlinkSync(path.resolve(import.meta.dir, '..', 'node_modules'), inProject('node_modules'), 'dir');
writeProjectFile('package.json', JSON.stringify({ type: 'module' }));
writeProjectFile('src/content.config.ts', `import { defineCollection, z } from 'astro:content';
import { file, glob } from 'astro/loaders';
const schema = z.object({ title: z.string() }).passthrough();
export const collections = {
  cards: defineCollection({ loader: glob({ pattern: '**/*.json', base: './src/content/cards' }), schema }),
  listed: defineCollection({ loader: file('src/content/listed.json'), schema }),
  keyed: defineCollection({ loader: file('src/content/keyed.json'), schema: z.object({ id: z.string().optional(), title: z.string() }) }),
  ownParser: defineCollection({ loader: file('src/content/own.json', { parser: (text) => JSON.parse(text.replace(/^\\uFEFF/, '')) }), schema }),
  pages: defineCollection({ loader: glob({ pattern: '**/*.md', base: './src/content/pages' }), schema }),
};
`);

// Spacing and a number that writing the parsed data out again would change.
const CARD = '{ "title" : "Before",\n\n    "size": 1.0 }\n';
const LISTED = '[\n  { "id": "ada",  "title": "Before" },\n  { "id": "bo", "title": "Bo", "size": 1.0 }\n]\n';
const KEYED = '{\n  "10": { "title": "Before" },\n  "2": {"title": "Two"}\n}\n';
const OWN = '[{ "id": "x", "title": "Before" }]\n';
const PAGE = '---\n# A note\ntitle: "Before"\ncount: 1_0\n---\nBody.\n';

const { check, finish } = createChecker();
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

  const request = async (route, options = {}) => {
    const response = await fetch(`${base}/api/${route}`, {
      ...options, headers: { cookie, 'Content-Type': 'application/json' },
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text);
  };
  const open = (entry) => request(`content/${entry}`);
  const save = (entry, payload) => request(`content/${entry}`, { method: 'POST', body: JSON.stringify(payload) });
  const assertSaysWhy = (validation) => {
    assert.strictEqual(validation.status, 'invalid');
    assert.match(validation.issues.map((issue) => issue.message).join(), /byte order mark/);
  };
  const VALID = { status: 'valid', issues: [] };

  // --- What Astro does ------------------------------------------------------------

  /** The ids the installed Astro's own file() loader loads from a file. */
  const astroIds = async (relativePath) => {
    const ids = [];
    const logger = { debug() {}, warn() {}, error() {}, info() {} };
    await astroFile(relativePath).load({
      config: { root: pathToFileURL(`${projectRoot}/`) }, collection: 'any', logger,
      parseData: async ({ data }) => data, store: { clear() {}, set: ({ id }) => ids.push(id) },
    });
    return ids;
  };
  for (const text of [LISTED, KEYED]) {
    await check(`control: Astro refuses ${text[0]}...${text.trim().at(-1)} with the mark, and reads it without`, async () => {
      writeProjectFile('plain.json', text);
      assert.strictEqual((await astroIds('plain.json')).length, 2);
      writeProjectFile('marked.json', marked(text));
      await assert.rejects(() => astroIds('marked.json'), SyntaxError);
    });
  }

  // --- JSON -------------------------------------------------------------------------

  const JSON_FILES = [
    ['cards/one', 'src/content/cards/one.json', CARD, { title: 'Before', size: 1 }],
    ['listed/ada', 'src/content/listed.json', LISTED, { id: 'ada', title: 'Before' }],
    ['keyed/10', 'src/content/keyed.json', KEYED, { title: 'Before' }],
  ];
  for (const [entry, file, text, expectedData] of JSON_FILES) {
    const roundTrip = async (asStored) => {
      writeProjectFile(file, asStored(text));
      const opened = await open(entry);
      assert.deepStrictEqual(opened.data, expectedData);
      const validations = [opened.validation];
      validations.push((await save(entry, { data: opened.data, type: 'data' })).validation);
      assertBytes(file, asStored(text), 'nothing edited');
      validations.push((await save(entry, { data: { ...opened.data, title: 'After' }, type: 'data' })).validation);
      assertBytes(file, asStored(text.replace('Before', 'After')), 'the title edited');
      return validations;
    };
    await check(`${file} with the mark opens, keeps its bytes, and says the site cannot be built`, async () => {
      for (const validation of await roundTrip(marked)) assertSaysWhy(validation);
    });
    await check(`${file} with the mark and CRLF keeps both`, () => (
      roundTrip((content) => marked(content.replace(/\n/g, '\r\n')))));
    await check(`control: ${file} without the mark is valid and keeps its bytes`, async () => {
      for (const validation of await roundTrip((content) => content)) assert.deepStrictEqual(validation, VALID);
    });
  }

  await check('a schema problem is reported beside the mark', async () => {
    writeProjectFile('src/content/cards/bad.json', marked('{"title": 5}\n'));
    const { validation } = await open('cards/bad');
    assertSaysWhy(validation);
    assert.deepStrictEqual(validation.issues.map((issue) => issue.path).sort(), ['', 'title']);
  });

  await check('a file() collection with the mark lists, adds and deletes entries', async () => {
    for (const [collection, file, text] of [['listed', 'src/content/listed.json', LISTED], ['keyed', 'src/content/keyed.json', KEYED]]) {
      writeProjectFile(file, marked(text));
      const before = await request('collections');
      const entries = before.collections.find(({ name }) => name === collection).entries;
      assert.strictEqual(entries.length, 2, collection);
      await save(`${collection}/new`, { data: { title: 'New' }, type: 'data' });
      assert.deepStrictEqual((await open(`${collection}/new`)).data.title, 'New');
      await request(`content/${collection}/new`, { method: 'DELETE' });
      assertBytes(file, marked(text), collection);
    }
  });

  await check("a file() collection read by the site's own parser is not called unbuildable", async () => {
    writeProjectFile('src/content/own.json', marked(OWN));
    assert.deepStrictEqual((await open('ownParser/x')).validation, VALID);
  });

  await check('the keys of an object file with the mark name its entries: an id inside is ordinary', async () => {
    const { isObjectFile } = await import('../server/utils/schema-parser.js');
    writeProjectFile('src/content/keyed.json', marked(KEYED));
    writeProjectFile('src/content/listed.json', marked(LISTED));
    assert.strictEqual(isObjectFile(projectRoot, 'src/content/keyed.json'), true);
    assert.strictEqual(isObjectFile(projectRoot, 'src/content/listed.json'), false);
  });

  await check("the publish refusal's reading of committed text gives the reason and the schema's problems", async () => {
    const { validateCommittedText } = await import('../server/utils/content-validation.js');
    const { loadSchemas } = await import('../server/utils/collections.js');
    const schemas = await loadSchemas();
    const committed = (options) => validateCommittedText({ schemas, file: 'x.json', ...options });
    const bom = (text) => marked(text).toString('utf8');
    assertSaysWhy(await committed({ collection: 'cards', text: bom(CARD) }));
    assertSaysWhy(await committed({ collection: 'listed', text: bom(LISTED), itemId: 'bo' }));
    assertSaysWhy(await committed({ collection: 'keyed', text: bom(KEYED), itemId: '2' }));
    assertSaysWhy(await committed({ collection: 'cards', text: bom(CARD), schemas: null }));
    const bad = await committed({ collection: 'cards', text: bom('{"title": 5}') });
    assert.deepStrictEqual(bad.issues.map((issue) => issue.path).sort(), ['', 'title']);
    assert.deepStrictEqual(await committed({ collection: 'ownParser', text: bom(OWN), itemId: 'x' }), VALID);
    assert.deepStrictEqual(await committed({ collection: 'cards', text: CARD }), VALID, 'control: no mark');
    const broken = await committed({ collection: 'cards', text: bom('{"title": ') });
    assert.match(broken.issues[0].message, /JSON is not valid/, 'control: JSON that is broken besides');
  });

  // --- Markdown -----------------------------------------------------------------------

  await check('control: Astro reads past the mark in markdown', () => {
    assert.deepStrictEqual(astroParse(marked(PAGE).toString('utf8')).frontmatter, { title: 'Before', count: '1_0' });
  });

  for (const [label, asStored] of [
    ['with the mark', marked],
    ['with the mark and CRLF', (text) => marked(text.replace(/\n/g, '\r\n'))],
    ['without it (control)', (text) => text],
  ]) {
    await check(`a markdown file ${label} keeps its bytes and is valid`, async () => {
      writeProjectFile('src/content/pages/one.md', asStored(PAGE));
      const { data, body, validation } = await open('pages/one');
      assert.deepStrictEqual(data, { title: 'Before', count: '1_0' });
      assert.deepStrictEqual(validation, VALID);
      const payload = { data, body: body.replace(/\r\n/g, '\n'), type: 'content' };
      await save('pages/one', payload);
      assertBytes('src/content/pages/one.md', asStored(PAGE), 'nothing edited');
      await save('pages/one', { ...payload, data: { ...data, title: 'After' }, body: 'Changed.\n' });
      assertBytes('src/content/pages/one.md', asStored(PAGE.replace('"Before"', 'After').replace('Body.', 'Changed.')), 'edited');
    });
  }

  await check('a markdown file with the mark keeps it where its frontmatter is written out afresh', async () => {
    writeProjectFile('src/content/pages/flow.md', marked('---\n{ title: Before }\n---\nBody.\n'));
    await save('pages/flow', { data: { title: 'After' }, body: 'Body.\n', type: 'content' });
    assertBytes('src/content/pages/flow.md', marked('---\ntitle: After\n---\nBody.\n'));
  });
} finally {
  server.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
}

finish();
