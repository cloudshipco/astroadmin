/**
 * An optional object nobody filled in is not saved (#112). A new entry whose
 * schema has `thing: z.object({ name: z.string() }).optional()` was saved with
 * `"thing": {"name": ""}`, which the site then treated as set, and a
 * `.min(1)` name failed the publish check over an object nobody wanted.
 *
 * Through the real app, zod 4 and zod 3, renderer, handlers and binding
 * (tests/helpers/editor-site.js), asserting the saved file and what the
 * site's own zod says of it. Pins, in a new entry, block, card and list row:
 *   - an optional object left as it was drawn is absent, whatever it shows (a
 *     default, a ticked box, a z.literal); so is one filled in and emptied
 *     again, a nullable optional one, and one with a default of its own;
 *   - once any field in it is filled, or a row added, it is saved, its empty
 *     required text as "" still;
 *   - an optional object inside it goes by the same rule on its own.
 * Controls: a REQUIRED object is saved as it always was; in a stored entry an
 * absent object stays absent, a stored one keeps its bytes, and filling one in
 * saves it.
 *
 *   bun tests/new-optional-object.test.js     (~1 s)
 */

import assert from 'node:assert';
import { createChecker } from './helpers/check.js';
import { openEditorSite } from './helpers/editor-site.js';

const site = await openEditorSite(`import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';
import { z as z3 } from 'zod/v3';
const folder = (name, schema) => defineCollection({ loader: glob({ pattern: '**/*.json', base: './src/content/' + name }), schema });
const thingOf = (zod) => zod.object({
  name: zod.string().min(1),
  note: zod.string().optional(),
  size: zod.enum(['s', 'm']).default('m'),
  count: zod.number().optional(),
  on: zod.boolean().default(true),
  image: zod.string().optional(),
  tags: zod.array(zod.string()),
  kind: zod.literal('k'),
  inner: zod.object({ word: zod.string().min(1) }).optional(),
});
const blockThingOf = (zod) => thingOf(zod).omit({ size: true });
const page = (zod) => zod.object({
  title: zod.string(),
  thing: thingOf(zod).optional(),
  maybe: thingOf(zod).nullable().optional(),
  preset: zod.object({ name: zod.string() }).default({ name: 'site' }),
  blocks: zod.array(zod.discriminatedUnion('type', [
    zod.object({ type: zod.literal('note'), label: zod.string(), thing: blockThingOf(zod).optional() }),
    zod.object({ type: zod.literal('rule') }),
  ])).optional(),
  cards: zod.array(zod.object({ name: zod.string(), thing: thingOf(zod).optional() })).optional(),
  rows: zod.array(zod.object({ thing: zod.object({ name: zod.string().min(1) }).optional() })).optional(),
});
export const collections = {
  pages: folder('pages', page(z)),
  pages3: folder('pages3', page(z3)),
  required: folder('required', z.object({ title: z.string(), thing: thingOf(z).omit({ inner: true }) })),
  required3: folder('required3', z3.object({ title: z3.string(), thing: thingOf(z3).omit({ inner: true }) })),
};
`);
const { check, finish } = createChecker();

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const valid = (validation) => assert.equal(validation.status, 'valid', JSON.stringify(validation));
/** What an object of these fields holds once something in it is filled in. */
const drawn = { name: '', size: 'm', on: true, tags: [], kind: 'k' };
const { size: _size, ...drawnInBlock } = drawn;

for (const collection of ['pages', 'pages3']) {
  await check(`${collection}: a new entry without its untouched optional objects`, async () => {
    const { saved, validation } = await site.createNew(collection, (form) => {
      site.control(form, 'thing.name');
      site.type(form, 'title', 'N');
    });
    assert.deepStrictEqual(saved, { title: 'N' });
    valid(validation);
  });

  await check(`${collection}: a new block, card and row without theirs`, async () => {
    const fill = async (form) => {
      site.type(form, 'title', 'N');
      site.addBlock(form, 'note');
      site.type(form, 'blocks[0].label', 'b');
      form.querySelector('.array-field[data-field="rows"] > .add-array-item').click();
      site.control(form, 'rows[0].thing.name');
      await site.inItemModal(form.querySelector('[data-add-array-card]'), (modal) => {
        site.control(modal, 'thing.name');
        site.type(modal, 'name', 'c');
      });
    };
    const expected = { title: 'N', blocks: [{ type: 'note', label: 'b' }], cards: [{ name: 'c' }], rows: [{}] };
    const fresh = await site.createNew(collection, fill);
    assert.deepStrictEqual(fresh.saved, expected);
    valid(fresh.validation);
    const added = await site.editStored(collection, { title: 'T' }, fill);
    assert.deepStrictEqual(added.saved, expected, 'added to a stored entry');
    valid(added.validation);
  });

  await check(`${collection}: one filled field saves the object, its empty required text as ""`, async () => {
    const { saved, validation } = await site.createNew(collection, (form) => {
      site.type(form, 'title', 'N');
      site.type(form, 'thing.note', 'x');
    });
    assert.deepStrictEqual(saved, { title: 'N', thing: { ...drawn, note: 'x' } });
    assert.deepStrictEqual(validation.issues.map((issue) => issue.path), ['thing.name'], 'and the save says what it still needs');
  });

  await check(`${collection}: filled in a new entry, block, card and row, each parsed by the site's zod`, async () => {
    const { saved, validation } = await site.createNew(collection, async (form) => {
      site.type(form, 'title', 'N');
      site.type(form, 'thing.name', 'x');
      site.addBlock(form, 'note');
      site.type(form, 'blocks[0].label', 'b');
      site.type(form, 'blocks[0].thing.name', 'x');
      form.querySelector('.array-field[data-field="rows"] > .add-array-item').click();
      site.type(form, 'rows[0].thing.name', 'x');
      await site.inItemModal(form.querySelector('[data-add-array-card]'), (modal) => {
        site.type(modal, 'name', 'c');
        site.type(modal, 'thing.name', 'x');
      });
    });
    const { note: _note, ...blockThing } = saved.blocks[0].thing;
    assert.deepStrictEqual(saved.thing, { ...drawn, name: 'x' });
    assert.deepStrictEqual(blockThing, { ...drawnInBlock, name: 'x', image: '', imageAlt: '' });
    assert.deepStrictEqual([saved.cards[0].thing, saved.rows], [{ ...drawn, name: 'x' }, [{ thing: { name: 'x' } }]]);
    valid(validation);
  });

  const TOUCHES = {
    'a box unticked': [(form) => site.type(form, 'thing.on', false), { ...drawn, on: false }],
    'another choice': [(form) => site.type(form, 'thing.size', 's'), { ...drawn, size: 's' }],
    'a number': [(form) => site.type(form, 'thing.count', '0'), { ...drawn, count: 0 }],
    'a picked image': [(form) => { site.control(form, 'thing.image').value = '/images/a.jpg'; }, { ...drawn, image: '/images/a.jpg' }],
    'an added row, left empty': [(form) => form.querySelector('.array-field[data-field="thing.tags"] > .add-array-item').click(), { ...drawn, tags: [''] }],
    'the object inside it': [(form) => site.type(form, 'thing.inner.word', 'w'), { ...drawn, inner: { word: 'w' } }],
  };
  await check(`${collection}: what counts as filling it in`, async () => {
    for (const [what, [touch, thing]] of Object.entries(TOUCHES)) {
      const { saved } = await site.createNew(collection, (form) => { site.type(form, 'title', 'N'); touch(form); });
      assert.deepEqual(saved, { title: 'N', thing }, what);
    }
  });

  await check(`${collection}: filled in and emptied again, it is absent`, async () => {
    const { saved, validation } = await site.createNew(collection, (form) => {
      site.type(form, 'title', 'N');
      for (const value of ['x', '']) site.type(form, 'thing.name', value);
      form.querySelector('.array-field[data-field="thing.tags"] > .add-array-item').click();
      form.querySelector('.array-field[data-field="thing.tags"] .remove-array-item').click();
    });
    assert.deepStrictEqual(saved, { title: 'N' });
    valid(validation);
  });

  await check(`${collection}: a stored entry: absent stays absent, stored keeps its bytes, filled in is saved (control)`, async () => {
    const bare = { title: 'T', blocks: [{ type: 'note', label: 'b' }], cards: [{ name: 'c' }] };
    assert.equal((await site.editStored(collection, bare, (form) => site.type(form, 'title', 'T2'))).text, json({ ...bare, title: 'T2' }));
    const placeholders = { title: 'T', thing: { name: '', on: true, tags: [], kind: 'k' }, maybe: null, blocks: [{ type: 'note', label: 'b', thing: { name: '' } }] };
    assert.equal((await site.editStored(collection, placeholders, (form) => site.type(form, 'title', 'T2'))).text, json({ ...placeholders, title: 'T2' }));
    const { saved } = await site.editStored(collection, bare, (form) => site.type(form, 'blocks[0].thing.name', 'x'));
    assert.equal(saved.blocks[0].thing.name, 'x');
  });
}

for (const collection of ['required', 'required3']) {
  await check(`${collection}: a required object is saved as it always was (control)`, async () => {
    const { saved } = await site.createNew(collection, (form) => site.type(form, 'title', 'N'));
    assert.deepStrictEqual(saved, { title: 'N', thing: drawn });
  });
}

site.close();
finish();
