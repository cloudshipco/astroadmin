/**
 * A number-like object key is a key, not a list index: only a bracketed
 * segment of a control's path (`rows[0]`) is an index. Editing `years.2024`
 * once saved a list of 2,024 nulls.
 *
 * Through the real renderer, handlers, binding and extractFormData in
 * happy-dom, with schemas from real zod 4. Pins, for an object with keys
 * '2024' and '2025', at the top level, in an object, a block, a list row, a
 * card and a new entry:
 *   - an edit saves an object with that key changed, its sibling as stored;
 *   - a control left alone, and a container moved to another index, keep what
 *     was stored; a cleared optional and a cleared number are left out;
 *   - a block "" is named by its key (`blocks[0].years.2024`);
 *   - a problem's place reads "Years › 2024", an item's "Rows › 1" counted
 *     from one.
 * Control: lists, and lists inside such an object, are still lists.
 *
 *   bun tests/field-paths.test.js     (<1 s)
 */

import assert from 'node:assert';
import { Window } from 'happy-dom';
import { z } from 'zod';
import { createChecker } from './helpers/check.js';

const window = new Window({ url: 'http://localhost/' });
globalThis.window = window;
for (const name of ['document', 'FormData', 'CSS', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'MutationObserver']) globalThis[name] = window[name];
globalThis.confirm = () => true;
window.confirm = () => true;

const fg = await import('../ui/form-generator.js');
const { adviseOn, describeIssuePath } = await import('../ui/content-problems.js');
const { enrichSchemaWithBlockTypes } = await import('../server/utils/block-types.js');
const { check, finish } = createChecker();

const toSchema = (zodSchema) => z.toJSONSchema(zodSchema, { reused: 'inline', unrepresentable: 'any', io: 'input' });
const years = z.object({ '2024': z.string(), '2025': z.string().optional(), '7': z.number().optional(), '8': z.array(z.string()).optional() });
const sizes = z.object({ type: z.literal('sizes'), years, label: z.string() });
const zodSchema = z.object({
  title: z.string(),
  years: years.optional(),
  outer: z.object({ years }).optional(),
  blocks: z.array(z.discriminatedUnion('type', [sizes])).optional(),
  rows: z.array(z.object({ years })).optional(),
  cards: z.array(z.object({ name: z.string(), years })).optional(),
});
const schema = enrichSchemaWithBlockTypes(toSchema(zodSchema), [
  { path: ['blocks', '[]'], options: [{ value: 'sizes', schema: toSchema(sizes) }] },
]);

function render(data, { bind = true } = {}) {
  document.body.innerHTML = '';
  const form = document.createElement('form');
  form.innerHTML = fg.generateForm(schema, data);
  document.body.appendChild(form);
  fg.setupFormHandlers(form, () => {});
  if (bind) fg.bindOriginalValues(form, data);
  return form;
}
function type(root, name, value) {
  const control = root.querySelector(`[name="${name}"]`);
  assert.ok(control, `a control named ${name}`);
  control.value = value;
  control.dispatchEvent(new Event('input', { bubbles: true }));
}
const stored = () => ({ '2024': 'a', '2025': 'b', 7: 3, 8: ['x', 'y'] });
const edited = { ...stored(), '2024': 'New' };

check('an edited number-like key saves an object: top level, object, block, row', () => {
  const data = { title: 'T', years: stored(), outer: { years: stored() }, blocks: [{ type: 'sizes', years: stored(), label: 'l' }], rows: [{ years: stored() }] };
  const form = render(data);
  for (const path of ['years', 'outer.years', 'blocks[0].years', 'rows[0].years']) type(form, `${path}.2024`, 'New');
  const saved = fg.extractFormData(form, schema);
  assert.deepStrictEqual(saved, { title: 'T', years: edited, outer: { years: edited }, blocks: [{ type: 'sizes', years: edited, label: 'l' }], rows: [{ years: edited }] });
  assert.equal(zodSchema.safeParse(saved).success, true);
});

await check('in a card, through the item modal', async () => {
  const form = render({ title: 'T', cards: [{ name: 'c', years: stored() }] });
  form.querySelector('.array-card-edit').click();
  for (let attempt = 0; attempt < 100 && !document.querySelector('.array-item-edit-overlay'); attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
  const overlay = document.querySelector('.array-item-edit-overlay');
  type(overlay, 'years.2024', 'New');
  overlay.querySelector('[data-save]').click();
  assert.deepStrictEqual(fg.extractFormData(form, schema).cards, [{ name: 'c', years: edited }]);
});

check('a cleared optional and a cleared number are left out; the list inside stays a list', () => {
  const form = render({ title: 'T', years: stored() });
  type(form, 'years.2025', '');
  type(form, 'years.7', '');
  type(form, 'years.8[1]', 'z');
  assert.deepStrictEqual(fg.extractFormData(form, schema).years, { '2024': 'a', 8: ['x', 'z'] });
});

check('a new entry', () => {
  const form = render({}, { bind: false });
  type(form, 'title', 'T');
  type(form, 'years.2024', 'New');
  assert.deepStrictEqual(fg.extractFormData(form, schema).years, { '2024': 'New' });
});

check('a row moved up by a delete keeps its stored keys; a block "" is named by its key', () => {
  const form = render({ title: 'T', rows: [{ years: { '2024': 'gone' } }, { years: stored() }], blocks: [{ type: 'sizes', years: stored(), label: 'l' }] });
  form.querySelector('.array-field[data-field="rows"] .remove-array-item').click();
  type(form, 'rows[0].years.2025', 'New');
  type(form, 'blocks[0].years.2025', '');
  const saved = fg.extractFormData(form, schema);
  assert.deepStrictEqual(saved.rows, [{ years: { ...stored(), '2025': 'New' } }]);
  assert.deepStrictEqual(saved.blocks[0].years, { ...stored(), '2025': '' });
  assert.deepStrictEqual(fg.blankOptionalPaths(saved), ['blocks[0].years.2025']);
});

check("a problem's place: a key as it is, an item counted from one", () => {
  assert.equal(describeIssuePath('years.2024'), 'Years › 2024');
  assert.equal(describeIssuePath('rows[0].years.2024'), 'Rows › 1 › Years › 2024');
  assert.equal(describeIssuePath('[1].title'), '2 › Title');
});

check('a too-short list under a number-like key is told how to be left out', () => {
  const issue = { path: 'years.8', message: 'Too small: expected array to have >=1 items' };
  assert.match(adviseOn(issue, schema), /leave it out/);
  assert.doesNotMatch(adviseOn({ ...issue, path: 'rows[0]' }, schema), /leave it out/);
});

finish();
