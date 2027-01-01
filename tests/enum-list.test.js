/**
 * A list of choices, `z.array(z.enum(['news', 'event']))`, is a list of
 * selects (#112). Each row was a text box, so a typing slip failed the build.
 *
 * Through the real app, zod 4 and zod 3, renderer, handlers and binding
 * (tests/helpers/editor-site.js), asserting the saved file. Pins, for a list
 * that is required, optional, nullable, in a block, in a card (the item
 * modal), and a whole entry:
 *   - a row is the select a single z.enum field is: the choices in words, a
 *     stored value that is not a choice as its own option, kept until changed;
 *   - an untouched list keeps its bytes, and so does each untouched row when
 *     another is edited, added, deleted or dragged;
 *   - an added row starts on "Choose...". Left there it holds its place as "",
 *     as an empty text or number row does, and the save says which row needs
 *     a choice: leaving it out would renumber the rows after it. With a
 *     nullable choice it starts on "Not set" (null), with a default on that,
 *     with "" among the choices on that blank one.
 * Controls: a list of a union of literals is the typed select it was, a list
 * of strings is text boxes.
 *
 *   bun tests/enum-list.test.js     (~1 s)
 */

import assert from 'node:assert';
import { createChecker } from './helpers/check.js';
import { openEditorSite } from './helpers/editor-site.js';

const site = await openEditorSite(`import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';
import { z as z3 } from 'zod/v3';
const folder = (name, schema) => defineCollection({ loader: glob({ pattern: '**/*.json', base: './src/content/' + name }), schema });
const page = (zod) => {
  const kind = zod.enum(['news', 'bigEvent', 'offer']);
  return zod.object({
    title: zod.string(),
    kinds: zod.array(kind),
    maybeKinds: zod.array(kind).min(1).optional(),
    nullKinds: zod.array(kind).nullable().optional(),
    unset: zod.array(kind.nullable()).optional(),
    preset: zod.array(kind.default('offer')).optional(),
    blank: zod.array(zod.enum(['', 'wide'])).optional(),
    sizes: zod.array(zod.union([zod.literal(1), zod.literal(2)])).optional(),
    words: zod.array(zod.string()).optional(),
    blocks: zod.array(zod.discriminatedUnion('type', [
      zod.object({ type: zod.literal('filter'), label: zod.string(), kinds: zod.array(kind).optional() }),
      zod.object({ type: zod.literal('rule') }),
    ])).optional(),
    cards: zod.array(zod.object({ name: zod.string(), kinds: zod.array(kind).optional() })).optional(),
  });
};
export const collections = {
  pages: folder('pages', page(z)),
  pages3: folder('pages3', page(z3)),
  lists: folder('lists', z.array(z.enum(['news', 'bigEvent']))),
};
`);
const { check, finish } = createChecker();

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const listAt = (root, path) => {
  const list = root.querySelector(`.array-field[data-field="${path}"]`);
  assert.ok(list, `a list at ${path}`);
  return list;
};
const addRow = (root, path) => {
  const button = listAt(root, path).querySelector(':scope > .add-array-item');
  button.click();
  site.settleSelects(button.previousElementSibling);
};
const deleteRow = (root, path, index) => listAt(root, path).children[index].querySelector('.remove-array-item').click();
/** What a row's select offers and shows. Fails unless the row IS a select. */
function row(root, name) {
  const select = site.control(root, name);
  assert.equal(select.tagName, 'SELECT', `${name} is ${select.outerHTML}`);
  return { values: [...select.options].map((option) => option.value), labels: [...select.options].map((option) => option.textContent), shown: select.options[select.selectedIndex].value };
}
/** Drag a row by its handle onto the top half of another. */
function dragRowBefore(list, fromIndex, toIndex) {
  const [dragged, target] = [list.children[fromIndex], list.children[toIndex]];
  target.getBoundingClientRect = () => ({ top: 0, height: 20 });
  const send = (element, name) => {
    const event = new Event(name, { bubbles: true, cancelable: true });
    Object.assign(event, { dataTransfer: {}, clientY: 1 });
    element.dispatchEvent(event);
  };
  send(dragged.querySelector('.array-item-handle'), 'mousedown');
  send(dragged, 'dragstart');
  send(target, 'dragover');
  send(target, 'drop');
}

const CHOICES = ['news', 'bigEvent', 'offer'];
const entry = () => ({
  title: 'T',
  kinds: ['offer', 'news', 'bigEvent'],
  maybeKinds: ['news'],
  nullKinds: ['news'],
  unset: [null, 'news'],
  preset: ['news'],
  blank: ['', 'wide'],
  sizes: [2],
  words: ['free'],
  blocks: [{ type: 'rule' }, { type: 'filter', label: 'l', kinds: ['bigEvent', 'offer'] }],
  cards: [{ name: 'c', kinds: ['offer', 'news'] }],
});

for (const collection of ['pages', 'pages3']) {
  await check(`${collection}: each row is the select a z.enum field is`, async () => {
    const { text, form } = await site.editStored(collection, entry(), () => {});
    for (const name of ['kinds[1]', 'maybeKinds[0]', 'nullKinds[0]', 'preset[0]']) {
      assert.deepStrictEqual(row(form, name), { values: CHOICES, labels: ['News', 'Big Event', 'Offer'], shown: 'news' }, name);
    }
    assert.deepStrictEqual(row(form, 'blocks[1].kinds[0]'), { values: CHOICES, labels: ['News', 'Big Event', 'Offer'], shown: 'bigEvent' });
    assert.equal(row(form, 'unset[0]').labels.at(0), 'Not set');
    assert.deepStrictEqual([row(form, 'blank[0]').values, row(form, 'blank[0]').shown], [['', 'wide'], '']);
    assert.deepStrictEqual(row(form, 'sizes[0]').values, ['1', '2'], 'control: literals keep their types');
    assert.equal(site.control(form, 'words[0]').tagName, 'INPUT', 'control: a list of strings');
    assert.equal(text, json(entry()));
  });

  await check(`${collection}: a chosen row is saved, in the form, a block and a card; the rest keep their bytes`, async () => {
    const expected = entry();
    expected.kinds[1] = 'offer';
    expected.blocks[1].kinds[0] = 'news';
    expected.cards[0].kinds[1] = 'bigEvent';
    const { text, validation } = await site.editStored(collection, entry(), async (form) => {
      site.type(form, 'kinds[1]', 'offer');
      site.type(form, 'blocks[1].kinds[0]', 'news');
      await site.inItemModal(form.querySelector('.array-card-edit'), (modal) => {
        assert.deepStrictEqual(row(modal, 'kinds[0]').shown, 'offer');
        site.type(modal, 'kinds[1]', 'bigEvent');
      });
    });
    assert.equal(text, json(expected));
    assert.equal(validation.status, 'valid', JSON.stringify(validation));
  });

  await check(`${collection}: a stored value that is not a choice is shown, and kept until changed`, async () => {
    const odd = { ...entry(), kinds: ['old', 'news', 7, null] };
    const { text, form } = await site.editStored(collection, odd, (root) => site.type(root, 'title', 'T2'));
    assert.equal(text, json({ ...odd, title: 'T2' }));
    assert.deepStrictEqual(row(form, 'kinds[0]'), { values: ['old', ...CHOICES], labels: ['old', 'News', 'Big Event', 'Offer'], shown: 'old' });
    assert.equal(row(form, 'kinds[3]').labels[0], 'Choose...');
    const changed = await site.editStored(collection, odd, (root) => site.type(root, 'kinds[0]', 'offer'));
    assert.deepStrictEqual(changed.saved.kinds, ['offer', 'news', 7, null]);
  });

  await check(`${collection}: a deleted and a dragged row leave the others as stored`, async () => {
    const { saved, form } = await site.editStored(collection, { ...entry(), kinds: ['old', 'news', 'offer'] }, (root) => {
      deleteRow(root, 'kinds', 1);
      dragRowBefore(listAt(root, 'kinds'), 1, 0);
    });
    assert.deepStrictEqual(saved.kinds, ['offer', 'old']);
    assert.equal(row(form, 'kinds[0]').shown, 'offer');
    const emptied = await site.editStored(collection, entry(), (root) => deleteRow(root, 'maybeKinds', 0));
    assert.ok(!('maybeKinds' in emptied.saved), 'an emptied optional list is left out');
  });

  await check(`${collection}: an added row starts on "Choose...", holds its place, and is named until chosen`, async () => {
    const waiting = await site.editStored(collection, entry(), (form) => {
      addRow(form, 'kinds');
      assert.deepStrictEqual(row(form, 'kinds[3]'), { values: ['', ...CHOICES], labels: ['Choose...', 'News', 'Big Event', 'Offer'], shown: '' });
    });
    assert.equal(waiting.text, json({ ...entry(), kinds: [...entry().kinds, ''] }));
    assert.deepStrictEqual(waiting.validation.issues.map((issue) => issue.path), ['kinds[3]']);
    assert.match(waiting.validation.issues[0].plain, /must be one of/);
    const chosen = await site.editStored(collection, entry(), async (form) => {
      addRow(form, 'kinds');
      site.type(form, 'kinds[3]', 'news');
      addRow(form, 'blocks[1].kinds');
      site.type(form, 'blocks[1].kinds[2]', 'news');
      await site.inItemModal(form.querySelector('.array-card-edit'), (modal) => {
        addRow(modal, 'kinds');
        site.type(modal, 'kinds[2]', 'news');
      });
    });
    assert.equal(chosen.validation.status, 'valid', JSON.stringify(chosen.validation));
    assert.deepStrictEqual([chosen.saved.kinds[3], chosen.saved.blocks[1].kinds, chosen.saved.cards[0].kinds], ['news', ['bigEvent', 'offer', 'news'], ['offer', 'news', 'news']]);
  });

  await check(`${collection}: an added row starts on "Not set", the default or the blank choice where there is one`, async () => {
    const { saved, validation } = await site.createNew(collection, (form) => {
      site.type(form, 'title', 'N');
      for (const path of ['unset', 'preset', 'blank']) addRow(form, path);
      row(form, 'unset[0]');
      assert.equal(row(form, 'preset[0]').shown, 'offer');
      assert.deepStrictEqual(row(form, 'blank[0]').values, ['', 'wide']);
    });
    assert.deepStrictEqual([saved.unset, saved.preset, saved.blank, saved.kinds], [[null], ['offer'], [''], []]);
    assert.equal(validation.status, 'valid', JSON.stringify(validation));
  });
}

await check('an entry that is itself a list of choices', async () => {
  const { saved, form, validation } = await site.editStored('lists', ['news', 'bigEvent'], (root) => site.type(root, 'items[0]', 'bigEvent'));
  assert.deepStrictEqual(row(form, 'items[1]').values, ['news', 'bigEvent']);
  assert.deepStrictEqual(saved, ['bigEvent', 'bigEvent']);
  assert.equal(validation.status, 'valid');
});

site.close();
finish();
