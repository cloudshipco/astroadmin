/**
 * A save changes only what the editor changed (server/utils/content-format.js,
 * through the files store's writeContent).
 *
 * The editor sends an entry's keys in its own order (form order, a file()
 * entry's `id` last) and dates as strings. A save must still keep existing keys
 * where they were, leave untouched file() entries and frontmatter keys byte for
 * byte, keep an inline JSON array inline, and keep an unquoted YAML date a date
 * (z.date() refuses the quoted string it used to become).
 *
 * Self-contained: builds its own temp project root.
 *
 *   bun tests/content-round-trip.test.js
 */

import assert from 'assert';
import fsSync from 'fs';
import os from 'os';
import path from 'path';
import { createChecker } from './helpers/check.js';

const tmpRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'aa-roundtrip-'));
process.env.ASTROADMIN_PROJECT_ROOT = tmpRoot;
delete process.env.ASTROADMIN_CONTENT_STORE;
fsSync.symlinkSync(path.resolve(import.meta.dir, '..', 'node_modules'), path.join(tmpRoot, 'node_modules'), 'dir');
fsSync.mkdirSync(path.join(tmpRoot, 'src/content/pages'), { recursive: true });
fsSync.writeFileSync(path.join(tmpRoot, 'src/content.config.ts'), `import { defineCollection } from 'astro:content';
import { glob, file } from 'astro/loaders';
import { z } from 'astro/zod';
export const collections = {
  pages: defineCollection({
    loader: glob({ pattern: '**/*.md', base: './src/content/pages' }),
    schema: z.object({ title: z.string(), draft: z.boolean(), publishDate: z.date(), tags: z.array(z.string()) }),
  }),
  authors: defineCollection({
    loader: glob({ pattern: '**/*.json', base: './src/content/authors' }),
    schema: z.object({ name: z.string() }),
  }),
  team: defineCollection({
    loader: file('src/content/team.json'),
    schema: z.object({ name: z.string(), active: z.boolean(), skills: z.array(z.string()) }),
  }),
};
`);

const TEAM_JSON = `[
  {
    "id": "ada",
    "name": "Ada",
    "active": true,
    "skills": ["analysis", "engines"]
  },
  {
    "id": "grace",
    "name": "Grace",
    "active": false,
    "skills": ["compilers"]
  }
]
`;

const HOME_MD = `---
title: Welcome home
draft: false
# shown on the index page
publishDate: 2026-01-15
tags:
  - intro
  - welcome
---

This is the **home** page body.
`;

const teamPath = path.join(tmpRoot, 'src/content/team.json');
const homePath = path.join(tmpRoot, 'src/content/pages/home.md');

const { readContent, writeContent } = await import('../server/utils/content.js');
const matter = (await import('gray-matter')).default;

const { check, finish } = createChecker();

/** What the editor sends back for an entry: its own key order, `id` dropped. */
async function editorSave(collection, slug, change, keyOrder) {
  const entry = await readContent(collection, slug);
  const data = JSON.parse(JSON.stringify(entry.data)); // dates become ISO strings, as over HTTP
  delete data.id;
  Object.assign(data, change);
  const reordered = {};
  for (const key of keyOrder) if (key in data) reordered[key] = data[key];
  for (const key of Object.keys(data)) if (!(key in reordered)) reordered[key] = data[key];
  await writeContent(collection, slug, { data: reordered, body: entry.body, type: entry.type });
}

try {
  console.log('\n🧪 A save changes only what the editor changed\n' + '='.repeat(40));

  await check('file(): an edited entry keeps its key order and id position; the other entry is byte-identical', async () => {
    fsSync.writeFileSync(teamPath, TEAM_JSON);
    await editorSave('team', 'ada', { active: false }, ['skills', 'active', 'name']);
    const after = fsSync.readFileSync(teamPath, 'utf-8');
    // Positive control: the edit landed.
    assert.equal(JSON.parse(after)[0].active, false, 'the edit was saved');
    assert.deepEqual(Object.keys(JSON.parse(after)[0]), ['id', 'name', 'active', 'skills'], 'key order kept, id first');
    assert.equal(after, TEAM_JSON.replace('"active": true', '"active": false'), `only the edited value changed:\n${after}`);
  });

  await check('file(): a new key is appended after the existing ones', async () => {
    fsSync.writeFileSync(teamPath, TEAM_JSON);
    await editorSave('team', 'grace', { role: 'Admiral' }, ['role', 'name', 'skills', 'active']);
    const parsed = JSON.parse(fsSync.readFileSync(teamPath, 'utf-8'));
    assert.deepEqual(Object.keys(parsed[1]), ['id', 'name', 'active', 'skills', 'role']);
    assert.deepEqual(parsed[1].skills, ['compilers']);
  });

  await check('frontmatter: an edit keeps key order, comments, and an unquoted date unquoted', async () => {
    fsSync.writeFileSync(homePath, HOME_MD);
    await editorSave('pages', 'home', { title: 'Welcome back', publishDate: '2026-01-15' }, ['title', 'publishDate', 'tags', 'draft']);
    const after = fsSync.readFileSync(homePath, 'utf-8');
    assert.equal(after, HOME_MD.replace('title: Welcome home', 'title: Welcome back'), `only the title changed:\n${after}`);
    const reread = await readContent('pages', 'home');
    assert.ok(reread.data.publishDate instanceof Date, 'publishDate is still a Date for Astro');
    assert.equal(reread.body.trim(), 'This is the **home** page body.', 'body kept');
  });

  await check('frontmatter: a changed unquoted date stays an unquoted, date-only date', async () => {
    fsSync.writeFileSync(homePath, HOME_MD);
    await editorSave('pages', 'home', { publishDate: '2026-02-01' }, ['publishDate', 'title', 'draft', 'tags']);
    const after = fsSync.readFileSync(homePath, 'utf-8');
    assert.match(after, /^publishDate: 2026-02-01$/m, after);
    const data = matter(after, {}).data;
    assert.ok(data.publishDate instanceof Date && data.publishDate.toISOString() === '2026-02-01T00:00:00.000Z');
    assert.deepEqual(Object.keys(data), ['title', 'draft', 'publishDate', 'tags']);
  });

  await check('frontmatter: a quoted date in a z.date() stays as it is until it is changed, then is a date', async () => {
    const quoted = HOME_MD.replace('publishDate: 2026-01-15', "publishDate: '2026-01-15'");
    fsSync.writeFileSync(homePath, quoted);
    await editorSave('pages', 'home', { draft: true }, ['title', 'draft', 'publishDate', 'tags']);
    assert.equal(fsSync.readFileSync(homePath, 'utf-8'), quoted.replace('draft: false', 'draft: true'));
    await editorSave('pages', 'home', { publishDate: '2026-03-01' }, ['title', 'draft', 'publishDate', 'tags']);
    assert.equal(fsSync.readFileSync(homePath, 'utf-8'), HOME_MD.replace('draft: false', 'draft: true').replace('2026-01-15', '2026-03-01'));
  });

  await check('frontmatter: a removed key is dropped and a new key appended', async () => {
    fsSync.writeFileSync(homePath, HOME_MD);
    const entry = await readContent('pages', 'home');
    const data = JSON.parse(JSON.stringify(entry.data));
    delete data.draft;
    await writeContent('pages', 'home', { data: { summary: 'Hi', ...data }, body: entry.body, type: 'content' });
    const parsed = matter(fsSync.readFileSync(homePath, 'utf-8'), {});
    assert.deepEqual(Object.keys(parsed.data), ['title', 'publishDate', 'tags', 'summary']);
    assert.ok(parsed.data.publishDate instanceof Date);
  });

  await check('file(): deleting an entry leaves the others byte-identical', async () => {
    const { deleteContent } = await import('../server/utils/content.js');
    fsSync.writeFileSync(teamPath, TEAM_JSON);
    await deleteContent('team', 'ada');
    const after = fsSync.readFileSync(teamPath, 'utf-8');
    assert.equal(JSON.parse(after).length, 1, 'deleted');
    // The whole surviving entry, byte for byte as written: a check on one of
    // its lines passed with its name (or any other field) changed.
    const graceStart = TEAM_JSON.indexOf('  {\n    "id": "grace"');
    assert.ok(graceStart > 0, 'control: the fixture holds grace as written');
    const graceText = TEAM_JSON.slice(graceStart, TEAM_JSON.lastIndexOf('  }') + 3);
    assert.equal(after, `[\n${graceText}\n]\n`, `grace kept as written:\n${after}`);
  });

  await check('file(): a file with one-item-per-line arrays keeps that style for the edited entry', async () => {
    const expanded = `${JSON.stringify(JSON.parse(TEAM_JSON), null, 2)}\n`;
    fsSync.writeFileSync(teamPath, expanded);
    await editorSave('team', 'ada', { name: 'Ada L' }, ['name', 'skills', 'active']);
    assert.equal(fsSync.readFileSync(teamPath, 'utf-8'), expanded.replace('"Ada"', '"Ada L"'));
  });

  // Oddly laid out on purpose: 1.0, an escape, uneven spacing and separators.
  const ODD_JSON = `[
  {"id": "ada", "name": "Ada", "score": 1.0, "skills": ["a","b"]},
    {"id": "bo",  "name": "B\\u00f6", "score": 2.50, "skills": [ "c" ]} ,

  {
    "id": "cy",
    "name": "Cy",
    "active": true,
    "skills": ["d"]
  }
]
`;
  for (const [ending, original] of [['LF', ODD_JSON], ['CRLF', ODD_JSON.replace(/\n/g, '\r\n')]]) {
    const newline = ending === 'CRLF' ? '\r\n' : '\n';
    const lines = original.split(newline);
    await check(`file(), ${ending}: an edited entry leaves every other byte, separators too`, async () => {
      fsSync.writeFileSync(teamPath, original);
      await editorSave('team', 'cy', { name: 'Cyd' }, ['name']);
      assert.equal(fsSync.readFileSync(teamPath, 'utf-8'), original.replace('"Cy"', '"Cyd"'));
    });
    await check(`file(), ${ending}: adding and deleting an entry leaves every other byte`, async () => {
      const { deleteContent } = await import('../server/utils/content.js');
      fsSync.writeFileSync(teamPath, original);
      await writeContent('team', 'di', { data: { id: 'di', name: 'Di', active: true, skills: ['e'] }, type: 'data' });
      const added = fsSync.readFileSync(teamPath, 'utf-8');
      assert.ok(added.startsWith(lines.slice(0, 10).join(newline)), added);
      assert.deepEqual(JSON.parse(added)[3], { id: 'di', name: 'Di', active: true, skills: ['e'] });
      assert.equal(added.replace(/\r\n/g, '').includes(ending === 'CRLF' ? '\n' : '\r'), false, 'one kind of line ending');
      await deleteContent('team', 'di');
      assert.equal(fsSync.readFileSync(teamPath, 'utf-8'), original);
      await deleteContent('team', 'ada');
      const left = fsSync.readFileSync(teamPath, 'utf-8');
      assert.ok(left.includes(lines[2].trim().slice(0, -2)), left);
      assert.ok(left.endsWith(lines.slice(4).join(newline)), left);
    });
  }

  await check('a JSON entry with CRLF line endings keeps them', async () => {
    const authorPath = path.join(tmpRoot, 'src/content/authors/ada.json');
    fsSync.mkdirSync(path.dirname(authorPath), { recursive: true });
    const original = '{\r\n    "name": "Ada",\r\n    "tags": [\r\n        "x"\r\n    ]\r\n}\r\n';
    fsSync.writeFileSync(authorPath, original);
    await editorSave('authors', 'ada', { name: 'Ada L' }, ['name']);
    assert.equal(fsSync.readFileSync(authorPath, 'utf-8'), original.replace('"Ada"', '"Ada L"'));
  });

  await check('frontmatter: a nested change re-writes only that key; values the splice cannot follow fall back safely', async () => {
    fsSync.writeFileSync(homePath, HOME_MD);
    await editorSave('pages', 'home', { tags: ['intro'] }, ['tags', 'title']);
    assert.equal(fsSync.readFileSync(homePath, 'utf-8'), HOME_MD.replace('  - intro\n  - welcome\n', '  - intro\n'));
    // An alias to an anchor on an edited key: the kept text would dangle, so the
    // whole frontmatter is re-serialised, and the data is still exactly right.
    fsSync.writeFileSync(homePath, `---\ntitle: &t Welcome\ndraft: false\npublishDate: 2026-01-15\ntags:\n  - *t\n---\nBody\n`);
    await editorSave('pages', 'home', { title: 'Changed' }, ['title']);
    const parsed = matter(fsSync.readFileSync(homePath, 'utf-8'), {});
    assert.equal(parsed.data.title, 'Changed');
    assert.deepEqual(parsed.data.tags, ['Welcome']);
    assert.ok(parsed.data.publishDate instanceof Date);
    assert.equal(parsed.content.trim(), 'Body');
  });

  await check('a new entry in a JSON-only glob() collection is a .json file the loader reads, whatever type the editor sends', async () => {
    const result = await writeContent('authors', 'new-author', { data: { name: 'New Author' }, body: '', type: 'content' });
    assert.equal(path.extname(result.filePath), '.json', result.filePath);
    assert.ok(!fsSync.existsSync(path.join(tmpRoot, 'src/content/authors/new-author.md')), 'no unreadable .md');
    assert.deepEqual(JSON.parse(fsSync.readFileSync(path.join(tmpRoot, 'src/content/authors/new-author.json'), 'utf-8')), { name: 'New Author' });
    const reread = await readContent('authors', 'new-author');
    assert.equal(reread.data.name, 'New Author');
  });

  await check('a new entry follows the schema: its z.date() field is an unquoted date', async () => {
    // No original to follow, so key order is the editor's. publishDate is z.date()
    // in this collection, and the schema parser marks it a date, so the new value
    // must be a YAML date: a quoted string would fail z.date() at build time.
    await writeContent('pages', 'fresh', { data: { title: 'Fresh', draft: true, publishDate: '2026-04-01', tags: [] }, body: 'Hi', type: 'content' });
    const written = fsSync.readFileSync(path.join(tmpRoot, 'src/content/pages/fresh.md'), 'utf-8');
    assert.equal(written, '---\ntitle: Fresh\ndraft: true\npublishDate: 2026-04-01\ntags: []\n---\nHi\n');
    assert.ok(matter(written, {}).data.publishDate instanceof Date, 'publishDate reads back as a Date');
  });

  // Fields the collection's parsed JSON schema marks as dates: the serialiser
  // is handed the schema, as content-files.js does.
  const DATE = { type: 'string', format: 'date', 'x-astroadmin-date': true };
  const { serializeMarkdown } = await import('../server/utils/content-format.js');

  await check('schema date field: a NEW YYYY-MM-DD value is written as an unquoted date (new entry and new key)', async () => {
    const schema = { type: 'object', properties: { publishDate: DATE, code: { type: 'string' } } };
    const fresh = await serializeMarkdown('Hi', { title: 'T', publishDate: '2026-02-01' }, null, { schema });
    assert.match(fresh, /^publishDate: 2026-02-01$/m, fresh);
    assert.ok(matter(fresh, {}).data.publishDate instanceof Date);
    const added = await serializeMarkdown('Hi', { title: 'T', publishDate: '2026-02-01' }, '---\ntitle: T\n---\nHi\n', { schema });
    assert.equal(added, '---\ntitle: T\npublishDate: 2026-02-01\n---\nHi\n');
  });

  await check('a date-time edited without a zone or seconds stays a Date, read as UTC like YAML', async () => {
    // A datetime-local input sends 2026-01-16T09:30 (no seconds, no zone). YAML reads
    // a zoneless timestamp as UTC; JavaScript's Date() would read it as local time.
    const original = '---\nwhen: 2026-01-15T10:00:00.000Z\n---\nHi\n';
    for (const sent of ['2026-01-16T09:30', '2026-01-16 09:30:00']) {
      const out = await serializeMarkdown('Hi', { when: sent }, original);
      const when = matter(out, {}).data.when;
      assert.ok(when instanceof Date, `${sent}: must stay a Date, got ${JSON.stringify(when)} in ${out}`);
      assert.equal(when.toISOString(), '2026-01-16T09:30:00.000Z', sent);
    }
    const fresh = await serializeMarkdown('Hi', { when: '2026-01-16T09:30' }, null, { schema: { type: 'object', properties: { when: DATE } } });
    assert.equal(matter(fresh, {}).data.when.toISOString(), '2026-01-16T09:30:00.000Z', fresh);
  });

  await check('schema date field: a quoted value stays a string where the schema takes date text; a non-date field is never converted', async () => {
    const schema = { type: 'object', properties: { publishDate: { ...DATE, 'x-accepts-date-text': true }, code: { type: 'string' } } };
    const kept = await serializeMarkdown('Hi', { publishDate: '2026-03-01' }, "---\npublishDate: '2026-01-15'\n---\nHi\n", { schema });
    assert.equal(matter(kept, {}).data.publishDate, '2026-03-01');
    const other = await serializeMarkdown('Hi', { code: '2026-02-01' }, null, { schema });
    assert.equal(matter(other, {}).data.code, '2026-02-01', 'not in the date set: stays a string');
    const noSchema = await serializeMarkdown('Hi', { publishDate: '2026-02-01' }, null);
    assert.equal(matter(noSchema, {}).data.publishDate, '2026-02-01', 'no schema information: no guessing from the string');
  });

  await check('the serialiser reads the parser\'s x-astroadmin-date marker, not format alone', async () => {
    // z.date()/z.coerce.date() carry 'x-astroadmin-date'; z.iso.date() and zod 3's
    // z.string().date() also emit format: 'date' but are STRINGS and must stay so.
    const schema = { type: 'object', properties: {
      a: DATE,
      b: { ...DATE, format: 'date-time' },
      c: { anyOf: [DATE, { type: 'null' }] },
      d: { type: 'string' },
      isoString: { type: 'string', format: 'date' },
      isoDateTime: { type: 'string', format: 'date-time' },
    } };
    const sent = Object.fromEntries(Object.keys(schema.properties).map((key) => [key, '2026-02-01']));
    const written = matter(await serializeMarkdown('Hi', sent, null, { schema }), {}).data;
    assert.deepEqual(Object.keys(written).filter((key) => written[key] instanceof Date), ['a', 'b', 'c']);
  });

  await check('the files store hands the parsed schema\'s date fields to the serialiser', async () => {
    // publishDate is z.date() in this collection's real content.config.ts; the
    // parser marks it, so a new value is written as a YAML date.
    const { loadSchemas } = await import('../server/utils/collections.js');
    const schemas = await loadSchemas();
    assert.equal(schemas.pages.schema.properties.publishDate['x-astroadmin-date'], true, 'positive control: the parser marks z.date()');
    await writeContent('pages', 'dated', { data: { title: 'Dated', draft: false, publishDate: '2026-05-01', tags: [] }, body: 'Hi', type: 'content' });
    const written = fsSync.readFileSync(path.join(tmpRoot, 'src/content/pages/dated.md'), 'utf-8');
    assert.match(written, /^publishDate: 2026-05-01$/m, written);
  });

  await check('an entry with broken frontmatter fails to read EVERY time, never as empty data with the YAML in its body', async () => {
    // gray-matter caches by input text when called without options: the first
    // parse throws, and a second read of the same text returned data {} and the
    // whole file as the body, which the next save would have written back.
    const broken = '---\ntitle: [unclosed\n---\nBody\n';
    fsSync.writeFileSync(path.join(tmpRoot, 'src/content/pages/broken.md'), broken);
    for (let attempt = 1; attempt <= 2; attempt++) {
      let entry = null;
      try {
        entry = await readContent('pages', 'broken');
      } catch {
        continue;
      }
      assert.fail(`read ${attempt} returned data ${JSON.stringify(entry.data)} and body ${JSON.stringify(entry.body)}`);
    }
    fsSync.rmSync(path.join(tmpRoot, 'src/content/pages/broken.md'));
  });

} finally {
  fsSync.rmSync(tmpRoot, { recursive: true, force: true });
}
finish();
