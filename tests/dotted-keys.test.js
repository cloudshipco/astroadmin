/**
 * A schema key that holds a dot or a bracket is one key, not a path (#112):
 * `meta.title` was read as `title` inside `meta`, so an edit to it was saved
 * as `{"meta": {"title": ...}}`, over a real `meta` object beside it.
 *
 * Through the real app, zod 4 and zod 3, renderer, handlers and binding
 * (tests/helpers/editor-site.js), asserting the saved file. The keys:
 * `meta.title` beside a real `meta: { title }`, `v1.2` (a number), `2024.5`,
 * `list[0]`, `tags]` (a list; a name ending in a bracket was read as a list
 * row), `a%2Eb` (holds what a dot is written as) and `seo.data` (an object).
 * Pins, at the top level and in an object, a block, a card and a list row:
 *   - a title edit changes the title only (an absent `list[0]` used to be
 *     added to every save as `"list": [""]`);
 *   - an edit is saved under that one key, and nothing else in the file moves;
 *   - `meta: { title }` beside it is edited on its own (the reverse);
 *   - a new entry, block and card save those keys;
 *   - a cleared optional is left out, in a block by the site's zod (the blank
 *     is named to the server by its key);
 *   - a hidden, a read-only and an old-alt-text key of that kind;
 *   - a schema problem is shown at the key's own control, in its own words;
 *   - no id repeats, and every label points at its control.
 *   - a path splits back into the keys it was made from, whatever they hold.
 *
 *   bun tests/dotted-keys.test.js     (~1 s)
 */

import assert from 'node:assert';
import { createChecker } from './helpers/check.js';
import { openEditorSite } from './helpers/editor-site.js';

const site = await openEditorSite(`import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';
import { z as z3 } from 'zod/v3';
const page = (name, zod) => {
  const keys = {
    'meta.title': zod.string().min(1).optional(),
    meta: zod.object({ title: zod.string() }).optional(),
    'v1.2': zod.number().optional(),
    '2024.5': zod.string().optional(),
    'list[0]': zod.string().optional(),
    'tags]': zod.array(zod.string()).optional(),
    'a%2Eb': zod.string().optional(),
    'seo.data': zod.object({ 'og.name': zod.string() }).optional(),
  };
  return defineCollection({
    loader: glob({ pattern: '**/*.json', base: './src/content/' + name }),
    schema: zod.object({
      title: zod.string(),
      ...keys,
      'banner.image': zod.string().optional(),
      'banner.Alt': zod.string().optional(),
      outer: zod.object(keys).optional(),
      'my.blocks': zod.array(zod.discriminatedUnion('type', [
        zod.object({ type: zod.literal('note'), label: zod.string(), ...keys }),
        zod.object({ type: zod.literal('rule') }),
      ])).optional(),
      'my.cards': zod.array(zod.object({ name: zod.string(), ...keys })).optional(),
      'my.rows': zod.array(zod.object({ 'row.text': zod.string() })).optional(),
    }),
  });
};
export const collections = { pages: page('pages', z), pages3: page('pages3', z3) };
`);
const { check, finish } = createChecker();

const keys = () => ({
  'meta.title': 'dotted', meta: { title: 'nested' }, 'v1.2': 3, '2024.5': 'half', 'list[0]': 'first', 'tags]': ['x', 'y'], 'a%2Eb': 'encoded', 'seo.data': { 'og.name': 'name' },
});
const entry = () => ({
  title: 'T',
  ...keys(),
  outer: keys(),
  'my.blocks': [{ type: 'rule' }, { type: 'note', label: 'l', ...keys() }],
  'my.cards': [{ name: 'c', ...keys() }, { name: 'd', 'meta.title': 'second' }],
  'my.rows': [{ 'row.text': 'one' }, { 'row.text': 'two' }, { 'row.text': 'three' }],
});
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
/** The control of a key of the object at `path`, written as the editor names it. */
const named = (path, ...segments) => segments.reduce((name, key) => `${name}${name ? '.' : ''}${key.replace(/%2E/g, '%252E').replace(/\./g, '%2E').replace(/\[/g, '%5B').replace(/\]/g, '%5D')}`, path);

/** An edit of every kind of key in one object. */
function editKeys(root, path) {
  site.type(root, named(path, 'meta.title'), 'New');
  site.type(root, named(path, 'v1.2'), '4');
  site.type(root, named(path, '2024.5'), 'New half');
  site.type(root, named(path, 'list[0]'), 'New first');
  site.type(root, `${named(path, 'tags]')}[1]`, 'z');
  site.type(root, named(path, 'a%2Eb'), 'New encoded');
  site.type(root, named(path, 'seo.data', 'og.name'), 'New name');
}
const editedKeys = () => ({
  'meta.title': 'New', meta: { title: 'nested' }, 'v1.2': 4, '2024.5': 'New half', 'list[0]': 'New first', 'tags]': ['x', 'z'], 'a%2Eb': 'New encoded', 'seo.data': { 'og.name': 'New name' },
});

for (const collection of ['pages', 'pages3']) {
  await check(`${collection}: an untouched entry keeps its bytes when the title is edited`, async () => {
    const { text, validation } = await site.editStored(collection, entry(), (form) => site.type(form, 'title', 'T2'));
    assert.equal(text, json({ ...entry(), title: 'T2' }));
    assert.equal(validation.status, 'valid', JSON.stringify(validation));
    const bare = { title: 'T', meta: { title: 'nested' }, 'my.blocks': [{ type: 'note', label: 'l' }] };
    assert.equal((await site.editStored(collection, bare, (form) => site.type(form, 'title', 'T2'))).text, json({ ...bare, title: 'T2' }), 'nor is an absent key added');
  });

  await check(`${collection}: an edited key is saved under itself: top level, object, block`, async () => {
    for (const [path, place] of [['', (data) => data], ['outer', (data) => data.outer], [`${named('', 'my.blocks')}[1]`, (data) => data['my.blocks'][1]]]) {
      const expected = entry();
      Object.assign(place(expected), editedKeys());
      const { text, validation } = await site.editStored(collection, entry(), (form) => editKeys(form, path));
      assert.equal(text, json(expected), path);
      assert.equal(validation.status, 'valid');
    }
  });

  await check(`${collection}: in a card, through the item modal`, async () => {
    const expected = entry();
    Object.assign(expected['my.cards'][0], editedKeys());
    const { text } = await site.editStored(collection, entry(), (form) => site.inItemModal(form.querySelector('.array-card-edit'), (modal) => editKeys(modal, '')));
    assert.equal(text, json(expected));
  });

  await check(`${collection}: the nested meta.title is edited on its own`, async () => {
    const expected = entry();
    expected.meta.title = 'New';
    expected['my.blocks'][1].meta.title = 'New';
    const { text } = await site.editStored(collection, entry(), (form) => {
      site.type(form, 'meta.title', 'New');
      site.type(form, `${named('', 'my.blocks')}[1].meta.title`, 'New');
    });
    assert.equal(text, json(expected));
  });

  await check(`${collection}: rows and blocks keep their keys through a delete, and an added row saves its own`, async () => {
    const expected = entry();
    expected['my.rows'] = [{ 'row.text': 'two' }, { 'row.text': 'New' }, { 'row.text': 'added' }];
    expected['my.blocks'] = [{ ...entry()['my.blocks'][1], 'meta.title': 'New' }];
    const { text } = await site.editStored(collection, entry(), (form) => {
      const rows = form.querySelector(`[data-array-items][data-field="${named('', 'my.rows')}"]`);
      rows.querySelector('.remove-array-item').click();
      site.type(form, `${named('', 'my.rows')}[1].${named('', 'row.text')}`, 'New');
      rows.querySelector('.add-array-item').click();
      site.type(form, `${named('', 'my.rows')}[2].${named('', 'row.text')}`, 'added');
      form.querySelector('.block-item .remove-block').click();
      site.type(form, `${named('', 'my.blocks')}[0].${named('', 'meta.title')}`, 'New');
    });
    assert.equal(text, json(expected));
  });

  await check(`${collection}: a new entry, block and card`, async () => {
    const { saved, validation } = await site.createNew(collection, async (form) => {
      site.type(form, 'title', 'N');
      site.type(form, 'meta.title', 'nested');
      site.type(form, named('', 'meta.title'), 'dotted');
      site.type(form, named('', 'v1.2'), '5');
      site.addBlock(form, 'note');
      site.type(form, `${named('', 'my.blocks')}[0].label`, 'b');
      site.type(form, `${named('', 'my.blocks')}[0].${named('', 'meta.title')}`, 'in a block');
      await site.inItemModal(form.querySelector('[data-add-array-card]'), (modal) => {
        site.type(modal, 'name', 'k');
        site.type(modal, named('', 'meta.title'), 'in a card');
      });
    });
    assert.deepStrictEqual([saved['meta.title'], saved.meta, saved['v1.2']], ['dotted', { title: 'nested' }, 5]);
    assert.equal(saved['my.blocks'][0]['meta.title'], 'in a block');
    assert.equal(saved['my.cards'][0]['meta.title'], 'in a card');
    assert.equal(validation.status, 'valid', JSON.stringify(validation));
  });

  await check(`${collection}: a cleared optional is left out, in a block too, and the nested one stays`, async () => {
    const expected = entry();
    delete expected['meta.title'];
    delete expected['my.blocks'][1]['meta.title'];
    const { text, payload } = await site.editStored(collection, entry(), (form) => {
      site.type(form, named('', 'meta.title'), '');
      site.type(form, `${named('', 'my.blocks')}[1].${named('', 'meta.title')}`, '');
    });
    assert.deepStrictEqual(payload.blankOptionals, [`${named('', 'my.blocks')}[1].${named('', 'meta.title')}`]);
    assert.equal(text, json(expected));
  });
}

await check('a hidden key with a dot in it stays out of the way of the nested one', async () => {
  const expected = entry();
  expected.meta.title = 'New';
  const { text } = await site.editStored('pages', entry(), (form) => site.type(form, 'meta.title', 'New'), {
    adjustSchema: (schema) => { schema.properties['meta.title'].hidden = true; },
  });
  assert.equal(text, json(expected));
});

await check('a key with a dot in it that is fixed for the entry is kept, and is annotated by its name', async () => {
  const { text, form } = await site.editStored('pages', entry(), (root) => site.type(root, 'title', 'T2'), {
    adjustSchema: (schema) => { schema.properties['meta.title'].readOnlyFor = ['stored']; },
  });
  assert.equal(form.querySelectorAll(`[name="${named('', 'meta.title')}"]`).length, 0);
  assert.equal(form.querySelector('[data-readonly-field]').dataset.readonlyField, named('', 'meta.title'));
  assert.equal(text, json({ ...entry(), title: 'T2' }));
});

await check("an image's own alt box, and alt text moved to a declared alt, under keys with a dot", async () => {
  const schema = { type: 'object', properties: { title: { type: 'string' }, 'hero.image': { type: 'string' }, 'side.image': { type: 'string' }, 'side.Alt': { type: 'string' } }, required: ['title'] };
  const stored = { title: 'T', 'hero.image': '/images/a.jpg', 'hero.imageAlt': 'Dusk', 'side.image': '/images/b.jpg', 'side.imageAlt': 'Dawn' };
  document.body.innerHTML = '<form></form>';
  const form = document.querySelector('form');
  form.innerHTML = site.fg.generateForm(schema, stored);
  site.fg.setupFormHandlers(form, () => {});
  site.fg.bindOriginalValues(form, stored);
  site.type(form, named('', 'hero.imageAlt'), 'Night');
  assert.deepStrictEqual(site.fg.extractFormData(form, schema), {
    title: 'T', 'hero.image': '/images/a.jpg', 'hero.imageAlt': 'Night', 'side.image': '/images/b.jpg', 'side.Alt': 'Dawn',
  });
});

await check('a schema problem is shown at the key itself, named as the site wrote it', async () => {
  const { showEntryProblems, findFieldForPath } = await import('../ui/content-problems.js');
  const bad = { ...entry(), 'v1.2': 'three' };
  const { form, validation, schema } = await site.editStored('pages', bad, (root) => site.type(root, 'title', 'T2'));
  assert.equal(validation.issues.length, 1, JSON.stringify(validation));
  const control = site.control(form, named('', 'v1.2'));
  assert.equal(findFieldForPath(form, validation.issues[0].path), control);
  showEntryProblems(form, validation, schema);
  assert.equal(form.querySelector('.entry-problem-link').textContent, 'V1.2 needs a number.');
  assert.equal(control.closest('.form-group').querySelector('.field-problem').textContent, 'V1.2 needs a number.');
  assert.match(form.querySelector('.entry-problems details li').textContent, /^v1\.2: /, 'the technical line has the key, not its encoding');
});

await check('no id repeats, and every label points at a control', async () => {
  const { form } = await site.editStored('pages', entry(), () => {});
  const ids = [...form.querySelectorAll('[id]')].map((element) => element.id);
  assert.deepStrictEqual(ids.filter((id, index) => ids.indexOf(id) !== index), []);
  for (const label of form.querySelectorAll('label[for]')) assert.ok(ids.includes(label.htmlFor), label.htmlFor);
});

await check('a path splits back into the keys it was made from; an ordinary key is written as it is', async () => {
  const { joinPath, pathSegments } = await import('../ui/field-path.js');
  const { formatIssuePath } = await import('../server/utils/content-validation.js');
  const pieces = ['.', '[', ']', '%', '2E', '25', '5B', '5D', '0', 'a'];
  const all = pieces.flatMap((first) => pieces.flatMap((second) => pieces.map((third) => first + second + third)));
  const paths = new Set();
  for (const key of all) {
    const path = `${joinPath('blocks[1]', key)}.b`;
    assert.deepStrictEqual(pathSegments(path), ['blocks', 1, key, 'b'], path);
    assert.equal(formatIssuePath(['blocks', 1, key, 'b']), path, 'the server names it the same');
    paths.add(path);
  }
  assert.equal(paths.size, new Set(all).size, 'two keys never share a path');
  for (const key of ['title', '2024', 'og:image', '100%', 'a-b_c', '$schema', 'naïve key']) assert.equal(joinPath('', key), key);
});

site.close();
finish();
