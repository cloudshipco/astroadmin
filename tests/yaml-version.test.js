/**
 * Frontmatter means the same to the editor as to the site (#110).
 *
 * gray-matter's own YAML engine is js-yaml 3 (YAML 1.1): an unquoted `12:30`
 * is the number 750 and `010` is 8, while Astro reads the text "12:30" and the
 * number 10. It also writes the text "08" without quotes, which Astro reads as
 * the number 8. AstroAdmin reads and writes with js-yaml 4 instead
 * (server/utils/content-format.js).
 *
 * Astro read with js-yaml 4 up to 7.3.5 and reads with the `yaml` package
 * since, so both are asked here: js-yaml 4, and the installed Astro's own
 * parser. Everything goes through the real createServer() app.
 *
 *   bun tests/yaml-version.test.js
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { load } from 'js-yaml';
import { parseYaml as astroLoad } from '@astrojs/internal-helpers/yaml';
import { createChecker } from './helpers/check.js';

const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-yaml-version-')));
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
const readProjectFile = (relativePath) => fs.readFileSync(path.join(projectRoot, relativePath), 'utf8');

fs.symlinkSync(path.resolve(import.meta.dir, '..', 'node_modules'), path.join(projectRoot, 'node_modules'), 'dir');
writeProjectFile('package.json', JSON.stringify({ type: 'module' }));
writeProjectFile('src/content.config.ts', `import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const markdown = (name) => glob({ pattern: '**/*.md', base: './src/content/' + name });
export const collections = {
  pages: defineCollection({ loader: markdown('pages'), schema: z.object({ title: z.string() }).passthrough() }),
  hours: defineCollection({
    loader: markdown('hours'),
    schema: z.object({ title: z.string(), opens: z.string(), count: z.number() }),
  }),
};
`);

/** Unquoted frontmatter values, with what Astro reads each as. */
const READINGS = [
  ['12:30', '12:30'], ['12:30:45', '12:30:45'], ['1:30', '1:30'], ['-12:30', '-12:30'], ['1:2:3.5', '1:2:3.5'],
  ['010', 10], ['0777', 777], ['0o10', 8], ['08', 8],
  ['1_000', '1_000'], ['1_000.5', '1_000.5'], ['0_1', '0_1'], ['0b1_0', '0b1_0'], ['0x_1', '0x_1'],
];
/** Values both versions read alike: controls. */
const SAME_READINGS = [
  ['yes', 'yes'], ['no', 'no'], ['on', 'on'], ['off', 'off'], ['y', 'y'], ['n', 'n'],
  ['true', true], ['null', null], ['~', null], ['0x1F', 31], ['1.5', 1.5], ['12', 12],
  ['2024-01-02', '2024-01-02T00:00:00.000Z'], ['2024-01-02T03:04:05Z', '2024-01-02T03:04:05.000Z'],
];
/** Texts that must come back as the same text from both of Astro's readers. */
const TEXTS = [
  '08', '0189', '0o10', '01603123489', '12:30', '1_000', '010', 'yes', 'null', '2024-01-02', '12', '1.5', 'true',
  // Read as a number or a date by the `yaml` package only.
  '2024-1-2', '2024-01-02 3:4:5', '+.5', '1e999', '.5e999',
];
const NUMBERS = [8, 10, 189, 750, 1000, -12, 1.5, 0];

const keyed = (values) => Object.fromEntries(values.map((value, index) => [`key${index}`, value]));
const frontmatterOf = (fileText) => fileText.match(/^---\n([\s\S]*?\n)---\n/)[1];
const overHttp = (value) => JSON.parse(JSON.stringify(value)); // a Date is its ISO string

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

  const request = async (collection, slug, options = {}) => {
    const response = await fetch(`${base}/api/content/${collection}/${slug}`, {
      ...options, headers: { cookie, 'Content-Type': 'application/json' },
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text);
  };
  const save = (collection, slug, data) => (
    request(collection, slug, { method: 'POST', body: JSON.stringify({ data, body: 'Body.\n', type: 'content' }) }));

  /** The saved file's data, which both of Astro's readers must agree on. */
  const readAsAstro = (slug) => {
    const yamlText = frontmatterOf(readProjectFile(`src/content/pages/${slug}.md`));
    return { jsYaml: load(yamlText), installed: astroLoad(yamlText), yamlText };
  };

  for (const [index, [written, expected]] of [...READINGS, ...SAME_READINGS].entries()) {
    await check(`read: an unquoted ${written} is ${JSON.stringify(expected)}`, async () => {
      const yamlText = `title: T\nvalue: ${written}\n`;
      writeProjectFile(`src/content/pages/read-${index}.md`, `---\n${yamlText}---\nBody.\n`);
      const { data } = await request('pages', `read-${index}`);
      assert.deepStrictEqual(data.value, expected);
      assert.deepStrictEqual(data, overHttp(load(yamlText)), 'as js-yaml 4 reads it');
      assert.deepStrictEqual(data, overHttp(astroLoad(yamlText)), 'as the installed Astro reads it');
    });
  }

  for (const [index, value] of [...TEXTS, ...NUMBERS].entries()) {
    const name = `${typeof value === 'string' ? 'the text' : 'the number'} ${JSON.stringify(value)}`;
    const wanted = { title: 'T', value, list: [value], group: { value } };
    const assertRead = (slug) => {
      const { jsYaml, installed, yamlText } = readAsAstro(slug);
      assert.deepStrictEqual(jsYaml, wanted, `js-yaml 4 reads\n${yamlText}`);
      assert.deepStrictEqual(installed, wanted, `the installed Astro reads\n${yamlText}`);
    };
    await check(`write: ${name}, in a new entry`, async () => {
      await save('pages', `new-${index}`, wanted);
      assertRead(`new-${index}`);
    });
    await check(`write: ${name}, edited into an existing entry`, async () => {
      writeProjectFile(`src/content/pages/edit-${index}.md`, '---\ntitle: T\nvalue: before\nlist:\n  - before\ngroup:\n  value: before\n---\nBody.\n');
      await save('pages', `edit-${index}`, wanted);
      assertRead(`edit-${index}`);
    });
  }

  await check('write: text that looks like a number or a date, as a key', async () => {
    const wanted = { title: 'T', group: Object.fromEntries(TEXTS.map((text) => [text, 'value'])) };
    await save('pages', 'keys', wanted);
    const { jsYaml, installed, yamlText } = readAsAstro('keys');
    assert.deepStrictEqual(jsYaml, wanted, `js-yaml 4 reads\n${yamlText}`);
    assert.deepStrictEqual(installed, wanted, `the installed Astro reads\n${yamlText}`);
  });

  const UNTOUCHED = `---
title: Before
opens: 12:30
octal: 010
code: 08
count: 1_000
day: 2024-01-02
---
Body.
`;
  await check('untouched: unquoted values keep their bytes, whether or not the title is edited', async () => {
    writeProjectFile('src/content/pages/untouched.md', UNTOUCHED);
    const { data } = await request('pages', 'untouched');
    assert.strictEqual(data.opens, '12:30', 'the values were read as Astro reads them');
    await save('pages', 'untouched', data);
    assert.strictEqual(readProjectFile('src/content/pages/untouched.md'), UNTOUCHED, 'nothing edited');
    await save('pages', 'untouched', { ...data, title: 'After' });
    assert.strictEqual(readProjectFile('src/content/pages/untouched.md'), UNTOUCHED.replace('Before', 'After'));
  });

  await check('an edit inside a list leaves the quoting of its other rows alone', async () => {
    const rows = `---
title: T
rows:
  - text: before
  - text: 'Hello, world'
  - text: 'https://example.com/?a=b&c=d'
  - text: 'a [b] {c}'
---
Body.
`;
    writeProjectFile('src/content/pages/rows.md', rows);
    const { data } = await request('pages', 'rows');
    data.rows[0].text = 'after';
    await save('pages', 'rows', data);
    assert.strictEqual(readProjectFile('src/content/pages/rows.md'), rows.replace('before', 'after'));
  });

  await check('warnings: an unquoted 12:30 is valid text and not a number', async () => {
    writeProjectFile('src/content/hours/text.md', '---\ntitle: T\nopens: 12:30\ncount: 1\n---\n');
    assert.deepStrictEqual((await request('hours', 'text')).validation, { status: 'valid', issues: [] });
    writeProjectFile('src/content/hours/number.md', '---\ntitle: T\nopens: soon\ncount: 12:30\n---\n');
    const { validation } = await request('hours', 'number');
    assert.strictEqual(validation.status, 'invalid');
    assert.deepStrictEqual(validation.issues.map((issue) => issue.path), ['count']);
  });
} finally {
  server.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
}

finish();
