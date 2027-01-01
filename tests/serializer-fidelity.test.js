/**
 * The serialisers write exactly the data and body they are given.
 *
 * Run: bun tests/serializer-fidelity.test.js
 *
 * Every output of serializeMarkdown and serializeJson, the preserving
 * candidate and every fallback alike, must parse back to the data and body it
 * was asked to write. Three ways it did not:
 *
 * - gray-matter's `matter.stringify(body, data)` PARSES the body first, so a
 *   body that itself starts with a `---` block was split: its keys moved into
 *   the frontmatter (a CRLF file always took that path), or invalid YAML in it
 *   made the save throw.
 * - a keep-chomp scalar (`text: |+`) as the last key lost its trailing blank
 *   lines: the preserving candidate trimmed them, and gray-matter's own output
 *   `.trim()`s the dumped YAML, so the fallback lost them too, unchecked.
 * - an own `__proto__` key (valid JSON and YAML data) was assigned into `{}`,
 *   which calls the prototype setter, so the key vanished from the save.
 *
 * And a JSON file keeps the bytes of everything an edit did not change, at any
 * depth: in the derived site's page and in files of varied layout, editing each
 * string in turn changes that string's bytes only (numbers JavaScript cannot
 * hold, `1.0`, `-0`, escapes, repeated and number-like keys, CRLF, tabs, one
 * line).
 */

import fs from 'node:fs';
import assert from 'node:assert';
import matter from 'gray-matter';
import { serializeMarkdown, serializeJson, orderLike, sameValue } from '../server/utils/content-format.js';
import { datesAsStored } from '../server/utils/content-dates.js';
import { createChecker } from './helpers/check.js';

const { check, finish } = createChecker();

/** What the store reads back from a markdown file (a fresh options object skips gray-matter's cache). */
const readBack = (text) => {
  const parsed = matter(text, {});
  return { data: parsed.data, body: parsed.content };
};

await check('control: an ordinary save reads back as written', async () => {
  const out = await serializeMarkdown('Body\n', { title: 'B' }, '---\ntitle: A\n---\nBody\n');
  assert.equal(out, '---\ntitle: B\n---\nBody\n');
});

// --- A body that looks like frontmatter ------------------------------------------

const FRONTMATTER_LIKE_BODY = '---\nfoo: bar\n---\nEnd\n';
const ORIGINALS = {
  'a new entry': null,
  'an LF file': '---\ntitle: A\n---\nold\n',
  'a CRLF file': '---\r\ntitle: A\r\n---\r\nold\r\n',
  'a file whose frontmatter the candidate cannot follow': '---\ntitle: A\nlist: {a: 1}\n---\nold\n',
};

for (const [label, original] of Object.entries(ORIGINALS)) {
  // A CRLF file stays CRLF, its body included (#112).
  const asStored = (body) => (original?.includes('\r\n') ? body.replace(/\n/g, '\r\n') : body);
  await check(`a body starting with a --- block is written verbatim: ${label}`, async () => {
    const data = original && original.includes('list') ? { title: 'B', list: { a: 1 } } : { title: 'B' };
    const out = await serializeMarkdown(FRONTMATTER_LIKE_BODY, data, original);
    const back = readBack(out);
    assert.deepEqual(back.data, data, out);
    assert.equal(back.body, asStored(FRONTMATTER_LIKE_BODY), out);
  });

  await check(`a body starting with invalid YAML in a --- block saves: ${label}`, async () => {
    const body = '---\nIntro: [not YAML\n';
    const out = await serializeMarkdown(body, { title: 'B' }, original && original.includes('list') ? '---\ntitle: A\n---\nold\n' : original);
    const back = readBack(out);
    assert.deepEqual(back.data, { title: 'B' }, out);
    assert.equal(back.body, asStored(body), out);
  });
}

await check('an entry with no data keeps a frontmatter-like body as body', async () => {
  const out = await serializeMarkdown(FRONTMATTER_LIKE_BODY, {}, null);
  const back = readBack(out);
  assert.deepEqual(back.data, {});
  assert.equal(back.body, FRONTMATTER_LIKE_BODY, out);
});

// --- An empty body ----------------------------------------------------------------

// A frontmatter-only file ends at its closing fence. Its stored body is '',
// which used to be written as a newline, so every save added a blank line
// after the `---` (#71).

await check('a bodyless file stays bodyless when a key changes', async () => {
  const original = '---\ntitle: A\n---\n';
  assert.equal(readBack(original).body, '', 'control: the stored body is empty');
  const out = await serializeMarkdown(readBack(original).body, { title: 'B' }, original);
  assert.equal(out, '---\ntitle: B\n---\n');
});

await check('a bodyless file whose frontmatter the candidate cannot follow stays bodyless', async () => {
  const original = '---\ntitle: A\nlist: {a: 1}\n---\n';
  const out = await serializeMarkdown('', { title: 'B', list: { a: 1 } }, original);
  assert.deepEqual(readBack(out), { data: { title: 'B', list: { a: 1 } }, body: '' }, out);
  assert.ok(out.endsWith('---\n'), `no blank line after the fence:\n${JSON.stringify(out)}`);
});

await check('a bodyless CRLF file and a new bodyless entry end at the fence', async () => {
  assert.equal(await serializeMarkdown('', { title: 'B' }, '---\r\ntitle: A\r\n---\r\n'), '---\r\ntitle: B\r\n---\r\n');
  assert.equal(await serializeMarkdown('', { title: 'B' }, null), '---\ntitle: B\n---\n');
});

await check('a file with one blank line after the fence keeps it', async () => {
  const original = '---\ntitle: A\n---\n\n';
  assert.equal(readBack(original).body, '\n', 'control: the stored body is one newline');
  const out = await serializeMarkdown(readBack(original).body, { title: 'B' }, original);
  assert.equal(out, '---\ntitle: B\n---\n\n');
  assert.equal(readBack(out).body, '\n');
});

// --- Keep-chomp scalars --------------------------------------------------------

// gray-matter ends the frontmatter at "\n---", so this value is 'line\n\n'. The
// quoted, commented author line is what only the preserving candidate keeps.
const KEEP_FILE = '---\ntitle: A\nauthor: "Ann"   # kept as written\ntext: |+\n  line\n\n\n---\nbody\n';

check('control: the keep-chomp fixture holds two trailing newlines', () => {
  assert.equal(readBack(KEEP_FILE).data.text, 'line\n\n');
});

await check('a final keep-chomp scalar keeps its trailing newlines when only the title changes', async () => {
  const out = await serializeMarkdown('body\n', { title: 'B', author: 'Ann', text: 'line\n\n' }, KEEP_FILE);
  assert.deepEqual(readBack(out).data, { title: 'B', author: 'Ann', text: 'line\n\n' }, out);
  assert.equal(out, KEEP_FILE.replace('title: A', 'title: B'), 'unchanged keys keep their text');
});

await check('an edited final keep-chomp scalar keeps its trailing newlines', async () => {
  const out = await serializeMarkdown('body\n', { title: 'A', author: 'Ann', text: 'other\n\n\n' }, KEEP_FILE);
  assert.deepEqual(readBack(out).data, { title: 'A', author: 'Ann', text: 'other\n\n\n' }, out);
});

await check('a new entry with a value ending in blank lines keeps them', async () => {
  const out = await serializeMarkdown('body\n', { title: 'A', text: 'line\n\n' }, null);
  assert.deepEqual(readBack(out).data, { title: 'A', text: 'line\n\n' }, out);
});

await check('a CRLF file with a final keep-chomp scalar keeps it', async () => {
  const crlf = KEEP_FILE.replace(/\n/g, '\r\n');
  const original = readBack(crlf).data.text;
  const out = await serializeMarkdown('body\n', { title: 'B', author: 'Ann', text: original }, crlf);
  assert.deepEqual(readBack(out).data, { title: 'B', author: 'Ann', text: original }, out);
});

// --- __proto__ keys -------------------------------------------------------------

const PROTO_JSON = '{"title": "A", "__proto__": {"x": 1}}';

check('control: JSON.parse makes __proto__ an own key', () => {
  assert.deepEqual(Object.keys(JSON.parse(PROTO_JSON)), ['title', '__proto__']);
});

check('orderLike keeps an own __proto__ key, as an own key', () => {
  const ordered = orderLike(JSON.parse(PROTO_JSON), JSON.parse('{"__proto__": {"x": 2}, "title": "B"}'));
  assert.deepEqual(Object.keys(ordered), ['title', '__proto__']);
  assert.equal(Object.getPrototypeOf(ordered), Object.prototype, 'still a plain object');
  assert.equal(JSON.stringify(ordered), '{"title":"B","__proto__":{"x":2}}');
});

check('orderLike keeps a NEW own __proto__ key', () => {
  const ordered = orderLike({ title: 'A' }, JSON.parse(PROTO_JSON));
  assert.deepEqual(Object.keys(ordered), ['title', '__proto__']);
});

await check('datesAsStored keeps an own __proto__ key', async () => {
  const restored = await datesAsStored(JSON.parse(PROTO_JSON), JSON.parse(PROTO_JSON));
  assert.deepEqual(Object.keys(restored), ['title', '__proto__']);
  assert.ok(sameValue(restored, JSON.parse(PROTO_JSON)));
});

check('serializeJson writes an own __proto__ key', () => {
  const out = serializeJson(orderLike(JSON.parse(PROTO_JSON), JSON.parse(PROTO_JSON)), `${PROTO_JSON}\n`);
  assert.deepEqual(Object.keys(JSON.parse(out)), ['title', '__proto__'], out);
});

await check('serializeMarkdown writes an own __proto__ key, edited or not', async () => {
  const original = '---\ntitle: A\n__proto__:\n  x: 1\n---\nbody\n';
  assert.deepEqual(Object.keys(readBack(original).data), ['title', '__proto__'], 'control: js-yaml reads an own key');
  for (const data of [JSON.parse('{"title":"B","__proto__":{"x":1}}'), JSON.parse('{"title":"B","__proto__":{"x":2}}')]) {
    const out = await serializeMarkdown('body\n', data, original);
    const back = readBack(out).data;
    assert.deepEqual(Object.keys(back), ['title', '__proto__'], out);
    assert.deepEqual(back.__proto__, data.__proto__, out);
  }
  const fresh = await serializeMarkdown('body\n', JSON.parse('{"title":"B","__proto__":{"x":1}}'), null);
  assert.deepEqual(Object.keys(readBack(fresh).data), ['title', '__proto__'], fresh);
});

// --- JSON: only the edited bytes change ------------------------------------------

const fixtureText = fs.readFileSync(new URL('./fixtures/derived-blocks-site/src/content/pages/sample.json', import.meta.url), 'utf8');
const pretty = (indent) => JSON.stringify(JSON.parse(fixtureText), null, indent);
// What JavaScript cannot hold, or would write another way, at every depth.
const ODD = '{"id":9007199254740993,"price":1.200,"minus":-0,"exp":3e3,"code":"\\u0041\\/b","10":1,"2":[1.0, 2.50],"dup":1,"dup":2,"title":"Old"}';
const LAYOUTS = {
  'the derived site\'s page': fixtureText,
  'four spaces, CRLF, no final newline': pretty(4).replace(/\n/g, '\r\n'),
  'tabs, two final newlines': `${pretty('\t')}\n\n`,
  'one line, no spaces': JSON.stringify(JSON.parse(fixtureText)),
  'odd tokens on one line': ODD,
  'odd tokens nested, uneven spacing': `{ "title" : "Old" ,\n\n   "deep":{"list":[ ${ODD},${ODD.replace('Old', 'Two')} ,\t"x\\u00e9"],"empty":{ } },\r\n"last" :[ ]}\n`,
  'a list at the root': ` [\n  ${ODD},\n\n  { "id": "b",   "title": "Two", "rows": [ {"n": 1.0, "title": "Row"} ] }\n]`,
};

/** Every string value's place: how to reach it in the data, and its token in the text. */
function stringTokens(text) {
  const tokens = [];
  let position = 0;
  const skip = () => { while (/[\s,:]/.test(text[position])) position++; };
  const string = () => {
    const start = position++;
    while (text[position] !== '"') position += text[position] === '\\' ? 2 : 1;
    position++;
    return text.slice(start, position);
  };
  const walk = (keys) => {
    skip();
    const opener = text[position];
    if (opener === '"') {
      const start = position;
      const token = string();
      tokens.push({ keys, start, token });
    } else if (opener === '{' || opener === '[') {
      position++;
      for (let index = 0; ; index++) {
        skip();
        if (text[position] === '}' || text[position] === ']') break;
        walk([...keys, opener === '{' ? JSON.parse(string()) : index]);
      }
      position++;
    } else while (/[^\s,\]}]/.test(text[position] ?? ',')) position++;
  };
  walk([]);
  return tokens;
}

for (const [label, original] of Object.entries(LAYOUTS)) {
  check(`JSON, ${label}: editing any one string changes only its bytes`, () => {
    const tokens = stringTokens(original);
    assert.ok(tokens.length > 1, 'control: the text holds strings');
    for (const { keys, start, token } of tokens) {
      const data = JSON.parse(original);
      const parent = keys.slice(0, -1).reduce((node, key) => node[key], data);
      parent[keys[keys.length - 1]] = 'Edited "now"';
      const expected = `${original.slice(0, start)}"Edited \\"now\\""${original.slice(start + token.length)}`;
      assert.equal(serializeJson(orderLike(JSON.parse(original), data), original), expected, keys.join('.'));
    }
  });
  check(`JSON, ${label}: the same data is the same bytes`, () => {
    assert.equal(serializeJson(JSON.parse(original), original), original);
  });
}

/** `original` saved with `edit` made to its data; the text holds exactly that data. */
function editedJson(original, edit) {
  const data = JSON.parse(original);
  const next = edit(data) ?? data;
  const text = serializeJson(next, original);
  assert.deepEqual(JSON.parse(text), JSON.parse(JSON.stringify(next)));
  return text;
}

check('JSON: a key added, removed and changed inside an entry leaves its other bytes', () => {
  const original = `[\n  {"a": 1.0, "drop": [1],\n   "big": 9007199254740993, "drop": 2, "in": {"x": 1e2}}\n]\n`;
  assert.equal(editedJson(original, (data) => { delete data[0].drop; }), `[\n  {"a": 1.0, "big": 9007199254740993, "in": {"x": 1e2}}\n]\n`);
  assert.equal(editedJson(original, (data) => { data[0].in.y = 'n'; }), original.replace('1e2}', '1e2, "y": "n"}'));
  assert.equal(editedJson(original, (data) => { data[0].a = null; }), original.replace('1.0', 'null'));
  assert.equal(editedJson(original, (data) => { data[0].drop = 3; }), original.replace('"drop": 2', '"drop": 3'));
});

check('JSON: rows of a nested list added, deleted, moved and edited keep the other rows\' bytes', () => {
  const original = '{\n  "rows": [\n    {"n": 1.0, "t": "a"},\n    {"n": 9007199254740993, "t": "b"},\n    {"n": 3.0, "t": "c"}\n  ]\n}\n';
  assert.equal(editedJson(original, (data) => { data.rows.splice(0, 1); }), original.replace('    {"n": 1.0, "t": "a"},\n', ''));
  assert.equal(editedJson(original, (data) => { data.rows.splice(2, 1); }), original.replace(',\n    {"n": 3.0, "t": "c"}', ''));
  assert.equal(editedJson(original, (data) => { data.rows.reverse(); }),
    '{\n  "rows": [\n    {"n": 3.0, "t": "c"},\n    {"n": 9007199254740993, "t": "b"},\n    {"n": 1.0, "t": "a"}\n  ]\n}\n');
  // Which row was edited cannot be told once another is gone; its number is kept.
  const both = editedJson(original, (data) => { data.rows.splice(0, 1); data.rows[0].t = 'edited'; });
  assert.match(both, /"n": 9007199254740993,\s+"t": "edited"/);
  assert.ok(both.includes('\n    {"n": 3.0, "t": "c"}\n'), both);
  const added = editedJson(original, (data) => { data.rows.push({ n: 4, t: 'd' }); });
  assert.ok(added.startsWith(original.slice(0, original.lastIndexOf('\n  ]'))), added);
  assert.equal(editedJson(original, (data) => { data.rows = []; }), '{\n  "rows": []\n}\n');
});

check('JSON: rows JavaScript reads as the same keep their own text when one is edited', () => {
  const original = '[{"n":9007199254740992},{"n":9007199254740993}]';
  assert.equal(editedJson(original, (data) => { data[0].n = 1; }), original.replace('9007199254740992', '1'));
});

check('JSON: a save of a file with many entries costs in proportion to their number', () => {
  // The best of three, against a smaller file, so a busy machine does not matter.
  const costOf = (count, shape) => {
    const entries = Array.from({ length: count }, (_, index) => ({ title: `T ${index}`, when: 'x', tags: ['a', 'b'], text: 'word '.repeat(20) }));
    const original = JSON.stringify(shape(entries), null, 2);
    const data = JSON.parse(original);
    Object.values(data)[count >> 1].title = 'Edited';
    const times = [1, 2, 3].map(() => {
      const started = performance.now();
      const text = serializeJson(data, original);
      const time = performance.now() - started;
      assert.equal(text, original.replace(`"T ${count >> 1}"`, '"Edited"'));
      return time;
    });
    return Math.min(...times);
  };
  for (const [label, shape] of [['an object', (entries) => Object.fromEntries(entries.map((entry, index) => [`k${index}`, entry]))], ['a list', (entries) => entries]]) {
    costOf(500, shape); // warm
    const [small, large] = [costOf(500, shape), costOf(8000, shape)];
    assert.ok(large < small * 32, `${label}: 500 entries ${small.toFixed(1)} ms, 8000 entries ${large.toFixed(1)} ms`);
  }
});

check('JSON: a new row or key in a one-line file is written on that line', () => {
  assert.equal(editedJson('[{"id":"a","n":1.0}]', (data) => { data.push({ id: 'b', tags: ['x', 'y'] }); }), '[{"id":"a","n":1.0},{"id":"b","tags":["x","y"]}]');
  assert.equal(editedJson('{"a": 1.0}', (data) => { data.b = { c: [] }; }), '{"a": 1.0, "b": {"c": []}}');
});

finish();
