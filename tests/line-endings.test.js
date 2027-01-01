/**
 * A save keeps a file's line endings (#112).
 *
 * A markdown entry with CRLF line endings came back from any save with LF
 * frontmatter, written out afresh without its quotes and comments, and, since a textarea submits LF whatever the file holds, an LF body too.
 * Now a line that did not change keeps its ending, and one the save writes gets
 * the file's: CRLF when at least half of its lines end so.
 *
 * Through the real createServer() app. Files are compared as bytes, and what
 * is saved is read back with the installed Astro's own frontmatter parser.
 * "control" checks passed before the fix as well.
 *
 *   bun tests/line-endings.test.js
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseFrontmatter as astroParse } from '@astrojs/internal-helpers/frontmatter';
import { createChecker } from './helpers/check.js';

const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-line-endings-')));
process.env.ASTROADMIN_PROJECT_ROOT = projectRoot;
process.env.GIT_ENABLED = 'false';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin';
delete process.env.ADMIN_PASSWORD_HASH;
delete process.env.ASTROADMIN_CONTENT_STORE;

function writeProjectFile(relativePath, content) {
  const fullPath = path.join(projectRoot, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
}
const readProjectFile = (relativePath) => fs.readFileSync(path.join(projectRoot, relativePath)).toString('utf8');

fs.symlinkSync(path.resolve(import.meta.dir, '..', 'node_modules'), path.join(projectRoot, 'node_modules'), 'dir');
writeProjectFile('package.json', JSON.stringify({ type: 'module' }));
writeProjectFile('src/content.config.ts', `import { defineCollection, z } from 'astro:content';
import { file, glob } from 'astro/loaders';
const schema = z.object({ title: z.string() }).passthrough();
export const collections = {
  pages: defineCollection({ loader: glob({ pattern: '**/*.md', base: './src/content/pages' }), schema }),
  cards: defineCollection({ loader: glob({ pattern: '**/*.json', base: './src/content/cards' }), schema }),
  team: defineCollection({ loader: file('src/content/team.json'), schema }),
};
`);

const crlf = (text) => text.replace(/\n/g, '\r\n');
const lf = (text) => text.replace(/\r\n/g, '\n');
/** Every line ends CRLF: no LF, and no CR, on its own (nor a doubled one). */
const assertAllCrlf = (text) => assert.ok(!/(?<!\r)\n|\r(?!\n)/.test(text), JSON.stringify(text));

const PAGE = `---
# About this page
title: "Before"
count: 1_000   # kept as written

summary: |
  One

  two
tags:
  - 'a'
  -   b
---

# Heading

First.
Second.
`;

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

  const request = async (entry, options = {}) => {
    const response = await fetch(`${base}/api/content/${entry}`, {
      ...options, headers: { cookie, 'Content-Type': 'application/json' },
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text);
  };
  const post = (entry, payload) => request(entry, { method: 'POST', body: JSON.stringify(payload) });

  let fileCount = 0;
  /**
   * Store `original` as a page, save it with `edit` applied to what the editor
   * was sent, and return the file. The body goes back as the dashboard's
   * textarea gives it: with LF, whatever it was filled with.
   */
  const saved = async (original, edit = () => {}) => {
    const slug = `page-${fileCount++}`;
    writeProjectFile(`src/content/pages/${slug}.md`, original);
    const { data, body } = await request(`pages/${slug}`);
    const payload = { data, body: lf(body), type: 'content' };
    edit(payload);
    await post(`pages/${slug}`, payload);
    return readProjectFile(`src/content/pages/${slug}.md`);
  };

  const EDITS = {
    'nothing edited': [() => {}, PAGE],
    'nothing edited, no body sent': [(payload) => { delete payload.body; }, PAGE],
    'the title edited': [({ data }) => { data.title = 'After'; }, PAGE.replace('"Before"', 'After')],
    'the title edited, no body sent': [
      (payload) => { payload.data.title = 'After'; delete payload.body; }, PAGE.replace('"Before"', 'After')],
    'a key added': [({ data }) => { data.extra = ['x', 'y']; }, PAGE.replace('  -   b\n', '  -   b\nextra:\n  - x\n  - \'y\'\n')],
    'a multi-line value edited': [({ data }) => { data.summary = 'One\n\nthree\n'; }, PAGE.replace('  two\n', '  three\n')],
    'a list written again': [({ data }) => { data.tags = ['c', 'd']; }, PAGE.replace("  - 'a'\n  -   b\n", '  - c\n  - d\n')],
    'a key removed': [({ data }) => { delete data.summary; }, PAGE.replace('summary: |\n  One\n\n  two\n', '')],
    'the body edited': [(payload) => { payload.body = payload.body.replace('First.\n', 'Changed.\n\nMore.\n'); },
      PAGE.replace('First.\n', 'Changed.\n\nMore.\n')],
    'the body edited, its last newline deleted': [(payload) => { payload.body = `${payload.body}Third.`; }, `${PAGE}Third.\n`],
    'the body sent with CRLF': [(payload) => { payload.body = crlf(payload.body.replace('First.', 'Changed.')); }, null],
    'the body emptied': [(payload) => { payload.body = ''; }, PAGE.slice(0, PAGE.indexOf('\n# Heading'))],
  };
  for (const [label, [edit, expected]] of Object.entries(EDITS)) {
    await check(`CRLF file: ${label}`, async () => {
      const text = await saved(crlf(PAGE), edit);
      assertAllCrlf(text);
      assert.strictEqual(text, crlf(expected ?? PAGE.replace('First.', 'Changed.')));
    });
    if (expected !== null) {
      await check(`control, LF file: ${label}`, async () => assert.strictEqual(await saved(PAGE, edit), expected));
    }
  }

  await check('CRLF file: Astro reads the saved file as it reads the same LF one', async () => {
    const edit = (payload) => {
      Object.assign(payload.data, { title: 'After', summary: 'x\n\ny\n', extra: 'p\nq' });
      payload.body = payload.body.replace('First.', 'Changed.');
    };
    const [windows, unix] = [astroParse(await saved(crlf(PAGE), edit)), astroParse(await saved(PAGE, edit))];
    assert.deepStrictEqual(windows.frontmatter, unix.frontmatter);
    assert.deepStrictEqual(windows.frontmatter, {
      title: 'After', count: '1_000', summary: 'x\n\ny\n', tags: ['a', 'b'], extra: 'p\nq',
    });
    assert.strictEqual(windows.content, crlf(unix.content));
  });

  await check('CRLF file: a second save of the same edit changes nothing', async () => {
    const edit = (payload) => { payload.data.title = 'After'; payload.body += 'Third.\n'; };
    const first = await saved(crlf(PAGE), edit);
    assertAllCrlf(first);
    assert.strictEqual(await saved(first), first);
  });

  await check('CRLF file: frontmatter that has to be written out afresh is CRLF too', async () => {
    // A flow mapping over the whole frontmatter: its keys cannot be edited in place.
    assert.strictEqual(
      await saved('---\r\n{ title: Before, count: 1 }\r\n---\r\nBody.\r\n', ({ data }) => { data.title = 'After'; }),
      '---\r\ntitle: After\r\ncount: 1\r\n---\r\nBody.\r\n');
  });

  await check('CRLF file without frontmatter: a key added', async () => {
    assert.strictEqual(await saved('Only\r\nbody.\r\n', ({ data }) => { data.title = 'New'; }),
      '---\r\ntitle: New\r\n---\r\nOnly\r\nbody.\r\n');
  });

  await check('a CRLF body that starts like frontmatter stays body', async () => {
    const body = '---\r\nfoo: bar\r\n---\r\nEnd\r\n';
    assert.strictEqual(await saved(`---\r\ntitle: Before\r\n---\r\n${body}`, ({ data }) => { data.title = 'After'; }),
      `---\r\ntitle: After\r\n---\r\n${body}`);
  });

  await check('CRLF file: a last value that ends in blank lines keeps them', async () => {
    // Written afresh (a flow mapping) and edited in place.
    for (const original of ['---\r\n{ title: Before }\r\n---\r\nBody.\r\n', '---\r\ntitle: Before\r\n---\r\nBody.\r\n']) {
      const text = await saved(original, ({ data }) => { data.text = 'line\n\n\n'; });
      assertAllCrlf(text);
      assert.strictEqual(astroParse(text).frontmatter.text, 'line\n\n\n', JSON.stringify(text));
    }
  });

  await check('CRLF file whose frontmatter is never closed: a key added', async () => {
    assertAllCrlf(await saved('---\r\ntitle: Before', ({ data }) => { data.added = 'x'; }));
  });

  // --- Both endings in one file ---------------------------------------------------

  const MOSTLY_CRLF = '---\r\ntitle: Before\r\nkept: "a"\nother: b\r\n---\n\r\nOne\nTwo\r\nThree\nFour\r\nFive\r\n';
  await check('mixed file: nothing edited', async () => {
    assert.strictEqual(await saved(MOSTLY_CRLF), MOSTLY_CRLF);
  });
  await check('mixed file, mostly CRLF: what is written is CRLF, the rest keeps its endings', async () => {
    assert.strictEqual(await saved(MOSTLY_CRLF, (payload) => {
      Object.assign(payload.data, { kept: 'z', added: 1 });
      payload.body = payload.body.replace('Three\n', 'Changed\nNew\n');
    }), '---\r\ntitle: Before\r\nkept: z\r\nother: b\r\nadded: 1\r\n---\n\r\nOne\nTwo\r\nChanged\r\nNew\r\nFour\r\nFive\r\n');
  });
  const MOSTLY_LF = '---\ntitle: Before\r\nkept: "a"\n---\nOne\r\nTwo\nThree\n';
  await check('mixed file, mostly LF: what is written is LF, the rest keeps its endings', async () => {
    assert.strictEqual(await saved(MOSTLY_LF, (payload) => {
      payload.data.kept = 'z';
      payload.body = payload.body.replace('Two\n', 'Changed\n');
    }), '---\ntitle: Before\r\nkept: z\n---\nOne\r\nChanged\nThree\n');
  });
  await check('mixed file: repeated lines are added and deleted without losing one', async () => {
    const original = '---\r\ntitle: T\r\n---\r\nSame\r\nSame\nSame\r\n';
    assert.strictEqual(await saved(original, (payload) => { payload.body = 'Same\n'.repeat(5); }),
      '---\r\ntitle: T\r\n---\r\nSame\r\nSame\nSame\r\nSame\r\nSame\r\n');
    assert.strictEqual(await saved(original, (payload) => { payload.body = 'Same\n'; }), '---\r\ntitle: T\r\n---\r\nSame\r\n');
  });

  // --- Controls ---------------------------------------------------------------------

  await check('control: a new entry is LF', async () => {
    await post('pages/new', { data: { title: 'New', text: 'a\nb\n' }, body: 'One\nTwo\n', type: 'content' });
    assert.strictEqual(readProjectFile('src/content/pages/new.md'), '---\ntitle: New\ntext: |\n  a\n  b\n---\nOne\nTwo\n');
  });

  const CARD = '{\n    "title": "Before",\n    "tags": [\n        "x"\n    ]\n}\n';
  const TEAM = '[\n  { "id": "ada", "title": "Before" },\n  { "id": "bo", "title": "Bo" }\n]\n';
  for (const [entry, file, text] of [['cards/one', 'src/content/cards/one.json', CARD], ['team/ada', 'src/content/team.json', TEAM]]) {
    await check(`control: ${file} with CRLF keeps it`, async () => {
      writeProjectFile(file, crlf(text));
      const { data } = await request(entry);
      await post(entry, { data, type: 'data' });
      assert.strictEqual(readProjectFile(file), crlf(text), 'nothing edited');
      await post(entry, { data: { ...data, title: 'After', added: { list: ['y'] } }, type: 'data' });
      const after = readProjectFile(file);
      assertAllCrlf(after);
      const parsed = JSON.parse(after);
      assert.deepStrictEqual((Array.isArray(parsed) ? parsed[0] : parsed).added, { list: ['y'] });
    });
  }
} finally {
  server.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
}

finish();
