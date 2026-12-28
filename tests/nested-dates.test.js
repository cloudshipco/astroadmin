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
 * the build refuses, is written as a date once the editor changes it.
 *
 *   bun tests/nested-dates.test.js
 */

import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChecker } from './helpers/check.js';

const repoRoot = path.resolve(import.meta.dir, '..');
const childZod = process.argv[2] === '--zod' ? Number(process.argv[3]) : null;
const checker = createChecker();

if (childZod === null) {
  for (const zodVersion of [4, 3]) {
    checker.check(`zod ${zodVersion}: its checks, above, all passed`, () => {
      const result = spawnSync(process.execPath, [import.meta.path, '--zod', String(zodVersion)], { stdio: 'inherit' });
      assert.equal(result.status, 0, `exit ${result.status} ${result.signal ?? ''}`);
    });
  }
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
      coerced: z.coerce.date().optional(),
      prepared: z.preprocess((value) => (typeof value === 'string' ? new Date(value) : value), z.date()).optional(),
      dateOrText: z.union([z.date(), z.string()]).optional(),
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
const request = async (method, payload) => {
  const response = await fetch(`${base}/api/content/pages/home`, {
    method, headers: { cookie, 'Content-Type': 'application/json' }, ...(payload ? { body: JSON.stringify(payload) } : {}),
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

await check('a plain union whose fitting branches disagree is left as sent, not guessed', async () => {
  const { text, validation } = await save(null, () => ({ title: 'T', either: { on: '2026-02-01', text: 'x' } }));
  assert.match(text, /'on': '2026-02-01'/);
  assert.deepEqual(validation, valid);
});

await check('an untouched save is byte-identical', async () => {
  for (const original of [STORED, LOOSE]) assert.equal((await save(original, (data) => data)).text, original);
});

server.close();
checker.finish();
