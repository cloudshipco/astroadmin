/**
 * A NEW date inside a nested object, list or block is written as an unquoted
 * YAML date, which z.date() needs (#66). Only top-level new dates were; a
 * nested one was saved quoted, and the site's build refused the entry.
 *
 * Through the real parser and the real createServer() app, for a site on zod 4
 * and one on zod 3 (a child process each): the saved text, and the save
 * response's validation by the site's own schema. The rules it pins: the
 * parser's date marker decides, through objects, lists, lists of dates, unions
 * and the block's OWN branch; a z.string() beside it holding date-like text
 * stays a string; a stored value keeps its type and text when it is moved,
 * and a quoted date stored under z.coerce.date(), or any schema that takes date
 * text, stays quoted. One an older release wrote into a real z.date(), which
 * the build refuses, is written as a date once the editor changes it. The
 * site's own zod is asked which form it reads (z.preprocess()), and a list row
 * that cannot be told from another never takes that row's date.
 *
 *   bun tests/nested-dates.test.js
 */

import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChecker } from './helpers/check.js';

const repoRoot = path.resolve(import.meta.dir, '..');
const childZod = process.argv[2] === '--zod' ? Number(process.argv[3]) : null;
const checker = createChecker();

if (childZod === null) {
  // At once: each waits out the time limit on a schema that never answers.
  await Promise.all([4, 3].map((zodVersion) => checker.check(`zod ${zodVersion}: its checks, above, all passed`, async () => {
    const child = spawn(process.execPath, [import.meta.path, '--zod', String(zodVersion)], { stdio: 'inherit' });
    const ending = await new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    assert.deepEqual(ending, { code: 0, signal: null });
  })));
  checker.finish();
  process.exit(process.exitCode ?? 0);
}

const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `aa-nested-dates-zod${childZod}-`)));
process.on('exit', () => fs.rmSync(projectRoot, { recursive: true, force: true }));
process.env.ASTROADMIN_PROJECT_ROOT = projectRoot;
process.env.GIT_ENABLED = 'false';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin';
delete process.env.ADMIN_PASSWORD_HASH;
delete process.env.ASTROADMIN_CONTENT_STORE;

fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(projectRoot, 'node_modules'), 'dir');
fs.mkdirSync(path.join(projectRoot, 'src/content/pages'), { recursive: true });
fs.writeFileSync(path.join(projectRoot, 'package.json'), '{"type":"module"}');
fs.writeFileSync(path.join(projectRoot, 'src/content.config.ts'), `import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'zod/v${childZod}';
const event = z.object({ type: z.literal('event'), when: z.date(), label: z.string() });
// The same key as a plain string: only the block's own branch can tell.
const note = z.object({ type: z.literal('note'), when: z.string(), label: z.string() });
export const collections = {
  pages: defineCollection({
    loader: glob({ pattern: '**/*.md', base: './src/content/pages' }),
    schema: z.object({
      title: z.string(),
      meta: z.object({ reviewed: z.date(), code: z.string(), until: z.date().nullable().optional() }).optional(),
      rows: z.array(z.object({ at: z.date().optional(), text: z.string() })).optional(),
      days: z.array(z.date()).optional(),
      blocks: z.array(z.discriminatedUnion('type', [event, note])).optional(),
      loose: z.array(z.object({ on: z.coerce.date(), text: z.string() })).optional(),
      either: z.union([z.object({ on: z.date() }), z.object({ on: z.string(), text: z.string() })]).optional(),
      closed: z.date().nullable().optional(),
      status: z.enum(['open', 'shut']).optional(),
      tagged: z.object({ kind: z.literal('own'), when: z.date() }).nullable().optional(),
      coerced: z.coerce.date().optional(),
      prepared: z.preprocess((value) => (typeof value === 'string' ? new Date(value) : value), z.date()).optional(),
      dateOrText: z.union([z.date(), z.string()]).optional(),
      textOnly: z.preprocess((value) => (typeof value === 'string' ? new Date(value) : null), z.date().nullable()).optional(),
      trimmed: z.preprocess((value) => new Date(value.trim()), z.date()).optional(),
      blankable: z.preprocess((value) => (value === '' ? undefined : value), z.date().optional()).optional(),
      wrapped: z.preprocess((value) => (typeof value?.on === 'string' ? { on: new Date(value.on) } : null), z.object({ on: z.date() }).nullable()).optional(),
      checked: z.date().refine(async (value) => value.getUTCFullYear() === 2026, 'Must be in 2026').optional(),
      broken: z.date().refine(async () => { throw new Error('the lookup failed'); }).optional(),
      stuck: z.date().refine(() => new Promise(() => {})).optional(),
      stamp: z.date().transform((date) => date.getTime()).catch(0).optional(),
      cards: z.array(z.object({ label: z.string(), note: z.string().optional(), time: z.union([z.string(), z.date()]) })).optional(),
      decks: z.array(z.object({ name: z.string(), items: z.array(z.object({ label: z.string(), note: z.string().optional(), time: z.coerce.date() })) })).optional(),
    }),
  }),
};
`);
const pagePath = path.join(projectRoot, 'src/content/pages/home.md');

const check = (name, run) => checker.check(`[zod ${childZod}] ${name}`, run);

const { createServer } = await import('../server/index.js');
const { app } = await createServer();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const loginResponse = await fetch(`${base}/api/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'admin', password: 'admin' }),
});
const cookie = loginResponse.headers.get('set-cookie').split(';')[0];
const request = async (method, payload, signal) => {
  const response = await fetch(`${base}/api/content/pages/home`, {
    method, signal, headers: { cookie, 'Content-Type': 'application/json' }, ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
};
/** Save over `original` what `edit` makes of the loaded data; the text and the validation. */
async function save(original, edit) {
  if (original === null) fs.rmSync(pagePath, { force: true });
  else fs.writeFileSync(pagePath, original);
  const loaded = original === null ? {} : (await request('GET')).data;
  const { validation } = await request('POST', { data: edit(loaded), body: '', type: 'content' });
  return { text: fs.readFileSync(pagePath, 'utf8'), validation };
}
const valid = { status: 'valid', issues: [] };

await check('a new entry: dates in an object, list, list of dates and block are unquoted, strings beside them quoted', async () => {
  const { text, validation } = await save(null, () => ({
    title: 'T',
    meta: { reviewed: '2026-02-01', code: '2026-02-01', until: '2026-02-02T09:30' },
    rows: [{ at: '2026-02-03', text: '2026-02-03' }],
    days: ['2026-02-04'],
    blocks: [{ type: 'event', when: '2026-02-05', label: '2026-02-05' }, { type: 'note', when: '2026-02-06', label: 'x' }],
  }));
  assert.equal(text, `---
title: T
meta:
  reviewed: 2026-02-01
  code: '2026-02-01'
  until: 2026-02-02T09:30:00.000Z
rows:
  - at: 2026-02-03
    text: '2026-02-03'
days:
  - 2026-02-04
blocks:
  - type: event
    when: 2026-02-05
    label: '2026-02-05'
  - type: note
    when: '2026-02-06'
    label: x
---
`);
  assert.deepEqual(validation, valid);
});

const STORED = `---
title: T
blocks:
  - type: event
    when: 2026-01-15
    label: One
  - type: note
    when: '2026-01-16'
    label: Two
---
`;

await check('a block added before stored ones: its date is unquoted, the moved ones keep theirs', async () => {
  const { text, validation } = await save(STORED, (data) => ({
    ...data, blocks: [{ type: 'event', when: '2026-03-01', label: 'New' }, ...data.blocks],
  }));
  assert.equal(text, STORED.replace('blocks:\n', 'blocks:\n  - type: event\n    when: 2026-03-01\n    label: New\n'));
  assert.deepEqual(validation, valid);
});

await check('blocks swapped: a note does not take the date type of the event that stood there', async () => {
  const { text, validation } = await save(STORED, (data) => ({ ...data, blocks: [data.blocks[1], data.blocks[0]] }));
  assert.match(text, /type: note\n    when: '2026-01-16'/);
  assert.match(text, /type: event\n    when: 2026-01-15\n/);
  assert.deepEqual(validation, valid);
});

await check('an event replaced by a note in a list of the same length: the note is not the event', async () => {
  const { text, validation } = await save(STORED, (data) => ({ ...data, blocks: [{ type: 'note', when: '2026-04-01', label: 'N' }, data.blocks[1]] }));
  assert.match(text, /type: note\n    when: '2026-04-01'/);
  assert.deepEqual(validation, valid);
});

await check('an event replaced by a note at the same place keeps the note\'s text a string', async () => {
  const { text, validation } = await save(STORED, (data) => ({ ...data, blocks: [{ type: 'note', when: '2026-04-01', label: 'N' }] }));
  assert.match(text, /when: '2026-04-01'/);
  assert.deepEqual(validation, valid);
});

const LOOSE = `---
title: T
loose:
  - 'on': '2026-01-15'
    text: One
  - 'on': 2026-01-16
    text: Two
---
`;

await check('a quoted date stored under z.coerce.date() stays quoted: beside an edit, edited itself, and moved', async () => {
  const beside = await save(LOOSE, (data) => ({ ...data, loose: [{ ...data.loose[0], text: 'Uno' }, data.loose[1]] }));
  assert.equal(beside.text, LOOSE.replace('One', 'Uno'));
  const edited = await save(LOOSE, (data) => ({ ...data, loose: [{ ...data.loose[0], on: '2026-05-01' }, data.loose[1]] }));
  assert.equal(edited.text, LOOSE.replace("'2026-01-15'", "'2026-05-01'"));
  const moved = await save(LOOSE, (data) => ({ ...data, loose: [{ on: '2026-06-01', text: 'New' }, ...data.loose] }));
  assert.equal(moved.text, LOOSE.replace('loose:\n', "loose:\n  - 'on': 2026-06-01\n    text: New\n"));
});

const QUOTED = `---
title: T
closed: '2026-01-15'
meta:
  reviewed: '2026-01-15'
  code: '2026-01-15'
rows:
  - at: '2026-01-15'
    text: One
days:
  - '2026-01-15'
  - '2026-01-16'
blocks:
  - type: event
    when: '2026-01-15'
    label: One
coerced: '2026-01-15'
prepared: '2026-01-15'
dateOrText: '2026-01-15'
---
`;

await check('a quoted date in a z.date(): a new value is a date, one left alone stays as it is', async () => {
  const repaired = await save(QUOTED, (data) => ({
    ...data,
    closed: '2026-02-01',
    meta: { ...data.meta, reviewed: '2026-02-02' },
    rows: [{ ...data.rows[0], at: '2026-02-03T09:30:00.000Z' }],
    days: ['2026-02-04', '2026-02-05'],
    blocks: [{ ...data.blocks[0], when: '2026-02-06' }],
  }));
  assert.equal(repaired.text, `---
title: T
closed: 2026-02-01
meta:
  reviewed: 2026-02-02
  code: '2026-01-15'
rows:
  - at: 2026-02-03T09:30:00.000Z
    text: One
days:
  - 2026-02-04
  - 2026-02-05
blocks:
  - type: event
    when: 2026-02-06
    label: One
coerced: '2026-01-15'
prepared: '2026-01-15'
dateOrText: '2026-01-15'
---
`);
  assert.deepEqual(repaired.validation, valid);
  const beside = await save(QUOTED, (data) => ({ ...data, title: 'New', meta: { ...data.meta, code: 'x' } }));
  assert.equal(beside.text, QUOTED.replace('title: T', 'title: New').replace("code: '2026-01-15'", 'code: x'));
});

await check('a quoted date the schema takes as text stays quoted when changed', async () => {
  const { text } = await save(QUOTED, (data) => ({ ...data, coerced: '2026-02-01', prepared: '2026-02-02', dateOrText: '2026-02-03' }));
  assert.equal(text, QUOTED.replace("coerced: '2026-01-15'", "coerced: '2026-02-01'")
    .replace("prepared: '2026-01-15'", "prepared: '2026-02-02'").replace("dateOrText: '2026-01-15'", "dateOrText: '2026-02-03'"));
});

await check('a date set where the stored value was null is a date, at the top and nested', async () => {
  const { text, validation } = await save(`---
title: T
closed: null
meta:
  reviewed: 2026-01-01
  code: a
  until: null
---
`, (data) => ({ ...data, closed: '2026-02-01', meta: { ...data.meta, until: '2026-02-02' } }));
  assert.match(text, /^closed: 2026-02-01$/m);
  assert.match(text, /^  until: 2026-02-02$/m);
  assert.match(text, /^  reviewed: 2026-01-01$/m);
  assert.deepEqual(validation, valid);
});

await check('a field the schema refuses beside it does not stop a date being one', async () => {
  const { text } = await save(null, () => ({ title: 'T', status: 'gone', closed: '2026-02-01', tagged: { kind: 'other', when: '2026-02-02' } }));
  assert.match(text, /^closed: 2026-02-01$/m);
  assert.match(text, /^  when: 2026-02-02$/m);
});

await check('a plain union whose fitting branches disagree is left as sent, not guessed', async () => {
  const { text, validation } = await save(null, () => ({ title: 'T', either: { on: '2026-02-01', text: 'x' } }));
  assert.match(text, /'on': '2026-02-01'/);
  assert.deepEqual(validation, valid);
});

// The site's schema as a whole reads the saved entry; what does it make of one key?
const readBySite = async (key) => {
  const { loadSchemas } = await import('../server/utils/collections.js');
  const { parseFrontmatter } = await import('../server/utils/content-format.js');
  return (await loadSchemas()).pages._zodSchema.parse(parseFrontmatter(fs.readFileSync(pagePath, 'utf8')).data)[key];
};

await check('a preprocessor that turns only text into a date keeps text: changed, new, and in the object it wraps', async () => {
  const stored = "---\ntitle: T\ntextOnly: '2026-05-01'\nwrapped:\n  'on': '2026-05-01'\n---\n";
  const changed = await save(stored, (data) => ({ ...data, textOnly: '2026-05-02', wrapped: { on: '2026-05-03' } }));
  assert.equal(changed.text, stored.replace("textOnly: '2026-05-01'", "textOnly: '2026-05-02'").replace("'on': '2026-05-01'", "'on': '2026-05-03'"));
  assert.equal((await readBySite('textOnly')).toISOString(), '2026-05-02T00:00:00.000Z');
  assert.equal((await readBySite('wrapped')).on.toISOString(), '2026-05-03T00:00:00.000Z');
  const fresh = await save(null, () => ({ title: 'T', textOnly: '2026-05-02' }));
  assert.match(fresh.text, /textOnly: '2026-05-02'/);
  assert.equal((await readBySite('textOnly')).toISOString(), '2026-05-02T00:00:00.000Z');
  await save(null, () => ({ title: 'T', wrapped: { on: '2026-05-03' } }));
  assert.equal((await readBySite('wrapped'))?.on.toISOString(), '2026-05-03T00:00:00.000Z', 'new in the object it wraps');
  // Stored unquoted, the site reads null: an edit writes the form it reads.
  await save('---\ntitle: T\ntextOnly: 2026-05-01\n---\n', (data) => ({ ...data, textOnly: '2026-05-02' }));
  assert.equal((await readBySite('textOnly')).toISOString(), '2026-05-02T00:00:00.000Z');
});

await check('a preprocessor that refuses date text still gets a date: new, and changed from a quoted one', async () => {
  const fresh = await save(null, () => ({ title: 'T', blankable: '2026-05-02' }));
  assert.match(fresh.text, /^blankable: 2026-05-02$/m);
  assert.deepEqual(fresh.validation, valid);
  const changed = await save("---\ntitle: T\nblankable: '2026-05-01'\n---\n", (data) => ({ ...data, blankable: '2026-05-02' }));
  assert.match(changed.text, /^blankable: 2026-05-02$/m);
  assert.deepEqual(changed.validation, valid);
});

await check('a preprocessor that throws on a Date keeps text: new, and changed', async () => {
  const fresh = await save(null, () => ({ title: 'T', trimmed: '2026-05-02' }));
  assert.match(fresh.text, /^trimmed: '2026-05-02'$/m);
  assert.deepEqual(fresh.validation, valid);
  const changed = await save("---\ntitle: T\ntrimmed: '2026-05-01'\n---\n", (data) => ({ ...data, trimmed: '2026-05-02' }));
  assert.match(changed.text, /^trimmed: '2026-05-02'$/m);
  assert.deepEqual(changed.validation, valid);
});

await check('a .catch() value is not a reading of the date', async () => {
  await save("---\ntitle: T\nstamp: '2026-05-01'\n---\n", (data) => ({ ...data, stamp: '2026-05-02' }));
  assert.equal(await readBySite('stamp'), Date.UTC(2026, 4, 2));
});

for (const [key, wrap, indent] of [
  ['cards', (rows) => rows, ''],
  ['decks', (rows) => [{ name: 'D', items: rows }], '    '],
]) {
  const lead = key === 'decks' ? 'decks:\n  - name: D\n    items:\n' : 'cards:\n';
  const row = (label, time, note = 'x') => `${indent}  - label: ${label}\n${indent}    note: ${note}\n${indent}    time: ${time}\n`;
  const page = (...rows) => `---\ntitle: T\n${lead}${rows.join('')}---\n`;
  const rowsOf = (data) => (key === 'decks' ? data.decks[0].items : data.cards);

  await check(`${key}: a row edited to look like a deleted one does not take its time`, async () => {
    const { text } = await save(page(row('Draft', "'2026-04-02'", 'old'), row('Live', '2026-04-02T14:30:00Z', 'new')),
      (data) => ({ ...data, [key]: wrap([{ ...rowsOf(data)[0], label: 'Live', note: 'new' }]) }));
    assert.equal(text, page(row('Live', "'2026-04-02'", 'new')));
  });

  await check(`${key}: a card added where one was deleted keeps the day typed into it, with no time`, async () => {
    const { text } = await save(page(row('Old', '2026-04-02T14:30:00Z')), (data) => ({ ...data, [key]: wrap([{ label: 'New', note: 'x', time: '2026-04-02' }]) }));
    assert.doesNotMatch(text, /14:30/);
    assert.match(text, /time: '?2026-04-02'?\n/);
  });

  await check(`${key}: untouched dates keep their type, day and time when rows are deleted, moved and edited at once`, async () => {
    const { text } = await save(page(row('A', '2026-04-01'), row('B', '2026-04-02T14:30:00.000Z'), row('C', "'2026-04-03'"), row('D', '2026-04-04')),
      (data) => {
        const [first, second, third] = rowsOf(data);
        return { ...data, [key]: wrap([{ ...third, label: 'C2' }, { ...second, label: 'B2' }, { ...first, label: 'A2' }]) };
      });
    assert.equal(text, page(row('C2', "'2026-04-03'"), row('B2', '2026-04-02T14:30:00.000Z'), row('A2', '2026-04-01')));
  });
}

await check('an untouched save is byte-identical', async () => {
  for (const original of [STORED, LOOSE]) assert.equal((await save(original, (data) => data)).text, original);
});

// An unhandled rejection ends the process, and the admin's server with it.
const unhandled = [];
process.on('unhandledRejection', (reason) => { unhandled.push(String(reason)); });

await check('an async refinement that resolves or rejects: the date is saved, and the server goes on', async () => {
  for (const [key, status] of [['checked', 'valid'], ['broken', 'unchecked']]) {
    const original = `---\ntitle: T\n${key}: 2026-01-01\n---\n`;
    const edited = await save(original, (data) => ({ ...data, [key]: '2026-02-01' }));
    assert.equal(edited.text, original.replace('2026-01-01', '2026-02-01'));
    assert.equal(edited.validation.status, status);
    const repaired = await save(original.replace('2026-01-01', "'2026-01-01'"), (data) => ({ ...data, [key]: '2026-02-01' }));
    assert.equal(repaired.text, edited.text);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await request('GET')).data[key], '2026-02-01T00:00:00.000Z', 'the server still answers');
  }
  assert.deepEqual(unhandled, []);
  assert.equal((await save(null, () => ({ title: 'T', checked: '2025-02-01' }))).validation.issues[0].message, 'Must be in 2026');
});

await check('a refinement that never settles: the save is written and answered all the same', async () => {
  fs.writeFileSync(pagePath, '---\ntitle: T\nstuck: 2026-01-01\n---\n');
  const { validation } = await request('POST', {
    data: { title: 'New', stuck: '2026-02-01', blocks: [{ type: 'note', when: 'x', label: '' }] },
    body: '', type: 'content', blankOptionals: ['blocks[0].label'],
  }, AbortSignal.timeout(20_000));
  assert.equal(validation.status, 'unchecked');
  assert.match(fs.readFileSync(pagePath, 'utf8'), /^title: New\nstuck: 2026-02-01$/m);
});

server.close();
checker.finish();
