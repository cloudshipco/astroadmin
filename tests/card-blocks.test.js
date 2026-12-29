/**
 * Block lists inside a card (an item of a list of objects), edited in the item
 * modal (#100): the real parser (zod 4), the real enrichment, the real
 * renderer, handlers and item modal in happy-dom, and the real save route.
 *
 * Pins:
 *   - the API's schema marks a block list inside a card, inside a nullable
 *     list and inside an entry that is itself a list of cards; unmarked, its
 *     blocks were drawn as JSON in text boxes;
 *   - in the item modal: blocks open closed, a header click opens one, Add adds
 *     exactly one, Delete asks once and removes one, a drag reorders them, and
 *     Done saves what is shown, with untouched blocks as stored;
 *   - the "" a card's block keeps at an optional key is named in the save
 *     (`cards[1].blocks[0].note`), so the site's zod can refuse it (#70): after
 *     a card before it is deleted or it is moved, after the card is opened
 *     and saved again, for a card inside a card, and for an entry that is a
 *     list of cards (`[0].blocks[0].note`). A stored "" is never named;
 *   - after a reorder, a card's Edit and Delete act on that card;
 *   - a block, card or reference moves only within the list it came from, on
 *     the form and in the item modal: dropped on a sibling list it stays put
 *     (it used to lose a heading and take the other row's undeclared keys),
 *     as it does when its row or the drop target has gone since; a card
 *     dragged inside a block does not move the block.
 *
 *   bun tests/card-blocks.test.js     (<1 s)
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Window } from 'happy-dom';
import { createChecker } from './helpers/check.js';

const window = new Window({ url: 'http://localhost/' });
for (const name of ['document', 'FormData', 'CSS', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'MutationObserver']) globalThis[name] = window[name];
globalThis.window = window;
let confirms = 0;
globalThis.confirm = window.confirm = () => { confirms++; return true; };

const repoRoot = path.resolve(import.meta.dir, '..');
const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-card-blocks-')));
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
fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(projectRoot, 'node_modules'), 'dir');
writeProjectFile('package.json', JSON.stringify({ type: 'module' }));
writeProjectFile('src/content.config.ts', `import { defineCollection, reference, z } from 'astro:content';
import { glob } from 'astro/loaders';
const blocks = z.array(z.discriminatedUnion('type', [
  z.object({ type: z.literal('note'), heading: z.string(), note: z.string().min(1).optional() }),
  z.object({ type: z.literal('quote'), quote: z.string() }),
]));
const card = z.object({ name: z.string(), blocks });
const strips = z.array(z.discriminatedUnion('type', [
  z.object({ type: z.literal('note'), heading: z.string() }),
  z.object({ type: z.literal('deck'), slides: z.array(z.object({ name: z.string(), detail: z.object({ tone: z.string() }) })) }),
]));
const tones = z.array(z.object({ name: z.string(), detail: z.object({ tone: z.string() }) }));
const pairs = { left: strips, right: strips, leftCards: tones, rightCards: tones, leftPages: z.array(reference('pages')), rightPages: z.array(reference('pages')) };
const folder = (name) => glob({ pattern: '**/*.json', base: './src/content/' + name });
export const collections = {
  pages: defineCollection({ loader: folder('pages'), schema: z.object({
    title: z.string(),
    cards: z.array(card),
    groups: z.array(z.object({ label: z.string(), cards: z.array(card) })).nullable().optional(),
  }) }),
  lists: defineCollection({ loader: folder('lists'), schema: z.array(card) }),
  sides: defineCollection({ loader: folder('sides'), schema: z.object({ ...pairs, sections: z.array(z.object({ name: z.string(), ...pairs })) }) }),
};
`);

const { check, finish } = createChecker();

const fg = await import('../ui/form-generator.js');
const { savePayload } = await import('../ui/save-payload.js');
const { createServer } = await import('../server/index.js');
const { app } = await createServer();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const note = (heading, extra = {}) => ({ type: 'note', heading, ...extra });
const quote = (text) => ({ type: 'quote', quote: text });
const page = () => ({ title: 'T', cards: [{ name: 'A', blocks: [note('one', { note: '' }), quote('two'), note('three')] }, { name: 'B', blocks: [quote('b')] }] });

function type(root, name, value) {
  const control = root.querySelector(`[name="${name}"]`);
  assert.ok(control, `a control named ${name}`);
  control.value = value;
  control.dispatchEvent(new Event('input', { bubbles: true }));
}

const overlays = () => [...document.querySelectorAll('.array-item-edit-overlay')];
async function openEditor(button) {
  assert.ok(button, 'the button to click');
  const before = overlays().length;
  button.click();
  for (let i = 0; i < 200 && overlays().length === before; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(overlays().length, before + 1, 'one editor opened');
  return overlays()[before];
}
const cardEdit = (root, index) => root.querySelectorAll('.array-card')[index].querySelector('.array-card-edit');
const done = (overlay) => overlay.querySelector('[data-save]').click();
const headings = (overlay) => [...overlay.querySelectorAll('.block-item')].map((block) => block.querySelector('.block-preview-text').textContent);

function addBlock(root, blockType) {
  const select = root.querySelector('.add-block-type');
  select.selectedIndex = [...select.options].findIndex((option) => option.value === blockType);
  root.querySelector('.add-block-btn').click();
}

function drag(source, target) {
  const fire = (element, eventName, extra = {}) => {
    const event = new Event(eventName, { bubbles: true, cancelable: true });
    Object.assign(event, { dataTransfer: {}, clientY: 0, ...extra });
    element.dispatchEvent(event);
  };
  // happy-dom has no layout: every box is 0 high, so clientY -1 is above.
  fire(source, 'dragstart');
  fire(target, 'dragover', { clientY: -1 });
  fire(target, 'drop');
  if (source.isConnected) fire(source, 'dragend');
}

try {
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'admin' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const schemaOf = async (name) => (await (await fetch(`${base}/api/collections/${name}`, { headers: { cookie } })).json()).collection.schema;
  const schema = await schemaOf('pages');
  const listSchema = await schemaOf('lists');

  function render(entrySchema, data) {
    const form = document.createElement('form');
    form.innerHTML = fg.generateForm(entrySchema, data);
    document.body.appendChild(form);
    fg.setupFormHandlers(form, () => {});
    fg.bindOriginalValues(form, data);
    return form;
  }
  const payloadOf = (form, entrySchema) => savePayload(form, fg.extractFormData(form, entrySchema), 'data');
  /** Save through the route; returns the file as written. */
  async function save(collection, payload) {
    const response = await fetch(`${base}/api/content/${collection}/entry`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return { saved: JSON.parse(fs.readFileSync(path.join(projectRoot, `src/content/${collection}/entry.json`), 'utf8')), validation: body.validation };
  }

  await check('the API marks block lists inside cards, nested and nullable lists, and a list entry', () => {
    const types = ['note', 'quote'];
    assert.deepEqual(Object.keys(schema.properties.cards.items.properties.blocks.blockTypes || {}), types);
    const groups = schema.properties.groups.anyOf.find((member) => member.type === 'array');
    assert.deepEqual(Object.keys(groups.items.properties.cards.items.properties.blocks.blockTypes || {}), types);
    assert.deepEqual(Object.keys(listSchema.items.properties.blocks.blockTypes || {}), types);
  });

  await check('blocks in the modal open, close, are added and deleted once per click, and are saved', async () => {
    const data = page();
    const form = render(schema, data);
    const overlay = await openEditor(cardEdit(form, 0));
    const blocks = () => [...overlay.querySelectorAll('.block-item')];
    assert.deepEqual(blocks().map((block) => block.classList.contains('collapsed')), [true, true, true], 'closed at first');
    blocks()[0].querySelector('.toggle-block-header').click();
    assert.deepEqual(blocks().map((block) => block.classList.contains('collapsed')), [false, true, true], 'the clicked one opens');
    addBlock(overlay, 'quote');
    assert.equal(blocks().length, 4, 'one block added');
    type(overlay, 'blocks[3].quote', 'new');
    confirms = 0;
    blocks()[1].querySelector('.remove-block').click();
    assert.equal(confirms, 1, 'asked once');
    assert.equal(blocks().length, 3, 'one block deleted');
    done(overlay);
    const payload = payloadOf(form, schema);
    assert.deepStrictEqual(payload.data.cards, [{ name: 'A', blocks: [note('one', { note: '' }), note('three'), quote('new')] }, data.cards[1]]);
    assert.equal(payload.blankOptionals, undefined, 'the stored "" is not named');
    assert.equal(Object.keys(payload.data).join(), 'title,cards');
  });

  await check('a drag reorders the blocks in the modal', async () => {
    const form = render(schema, page());
    const overlay = await openEditor(cardEdit(form, 0));
    const blocks = [...overlay.querySelectorAll('.block-item')];
    drag(blocks[2], blocks[0]);
    assert.equal(headings(overlay)[0], 'three');
    done(overlay);
    assert.deepStrictEqual(fg.extractFormData(form, schema).cards[0].blocks, [note('three'), note('one', { note: '' }), quote('two')]);
  });

  await check('a new block\'s "" is named by where its card is now, and dropped where zod refuses it', async () => {
    const form = render(schema, page());
    let overlay = await openEditor(cardEdit(form, 1));
    addBlock(overlay, 'note');
    type(overlay, 'blocks[1].heading', 'H');
    done(overlay);
    assert.deepEqual(payloadOf(form, schema).blankOptionals, ['cards[1].blocks[1].note']);
    // Opened and saved again, with its blocks swapped: still named, moved.
    overlay = await openEditor(cardEdit(form, 1));
    const blocks = [...overlay.querySelectorAll('.block-item')];
    drag(blocks[1], blocks[0]);
    done(overlay);
    assert.deepEqual(payloadOf(form, schema).blankOptionals, ['cards[1].blocks[0].note']);
    // The card is moved first, then the other one is deleted.
    const cards = [...form.querySelectorAll('.array-card')];
    drag(cards[1], cards[0]);
    assert.deepEqual(payloadOf(form, schema).blankOptionals, ['cards[0].blocks[0].note']);
    form.querySelectorAll('.array-card')[1].querySelector('.array-card-delete').click();
    const payload = payloadOf(form, schema);
    assert.deepEqual(payload.blankOptionals, ['cards[0].blocks[0].note']);
    assert.equal(payload.data.cards[0].blocks[0].note, '', 'control: the save itself still carries the ""');
    const { saved, validation } = await save('pages', payload);
    assert.deepStrictEqual(saved.cards, [{ name: 'B', blocks: [note('H'), quote('b')] }]);
    assert.equal(validation.status, 'valid', JSON.stringify(validation));
  });

  await check('a card inside a card: its block "" is named from the entry', async () => {
    const form = render(schema, { ...page(), groups: [{ label: 'G', cards: [{ name: 'in', blocks: [] }, { name: 'other', blocks: [] }] }] });
    const addNote = async (outer, index) => {
      const inner = await openEditor(cardEdit(outer, index));
      addBlock(inner, 'note');
      type(inner, 'blocks[0].heading', 'H');
      done(inner);
    };
    const groups = form.querySelector('[data-array-cards][data-field="groups"]');
    let outer = await openEditor(cardEdit(groups, 0));
    await addNote(outer, 0);
    done(outer);
    assert.deepEqual(payloadOf(form, schema).blankOptionals, ['groups[0].cards[0].blocks[0].note']);
    outer = await openEditor(cardEdit(groups, 0));
    await addNote(outer, 1);
    done(outer);
    assert.deepEqual(payloadOf(form, schema).blankOptionals, ['groups[0].cards[0].blocks[0].note', 'groups[0].cards[1].blocks[0].note']);
    outer = await openEditor(cardEdit(groups, 0));
    type(outer, 'label', 'G2');
    done(outer);
    assert.equal(payloadOf(form, schema).blankOptionals.length, 2, 'an edit beside the inner list keeps both');
  });

  await check('an entry that is a list of cards names its "" from the list, and the server drops it', async () => {
    const form = render(listSchema, [{ name: 'A', blocks: [] }]);
    const overlay = await openEditor(cardEdit(form, 0));
    addBlock(overlay, 'note');
    type(overlay, 'blocks[0].heading', 'H');
    done(overlay);
    const payload = payloadOf(form, listSchema);
    assert.deepEqual(payload.blankOptionals, ['[0].blocks[0].note']);
    assert.deepStrictEqual((await save('lists', payload)).saved, [{ name: 'A', blocks: [note('H')] }]);
  });

  await check('after a reorder, Edit and Delete act on the card they are on', async () => {
    const form = render(schema, page());
    const cards = [...form.querySelectorAll('.array-card')];
    drag(cards[1], cards[0]);
    const overlay = await openEditor(cardEdit(form, 0));
    assert.equal(overlay.querySelector('[name="name"]').value, 'B', 'the first card is B now');
    overlay.querySelector('[data-cancel]').click();
    form.querySelectorAll('.array-card')[0].querySelector('.array-card-delete').click();
    assert.deepEqual(fg.extractFormData(form, schema).cards.map((card) => card.name), ['A']);
  });

  const sidesSchema = await schemaOf('sides');
  const toned = (name) => ({ name, detail: { tone: name } });
  const sides = () => ({
    left: [note('one', { owner: 1 }), note('two', { owner: 2 })],
    right: [note('three', { owner: 3 }), { type: 'deck', owner: 4, slides: [toned('s1'), toned('s2')] }],
    leftCards: [{ ...toned('a'), owner: 1 }, { ...toned('b'), owner: 2 }],
    rightCards: [{ ...toned('c'), owner: 3 }],
    leftPages: ['p1', 'p2'],
    rightPages: ['p3'],
  });
  const rowsIn = (root, field, rowClass) => [...root.querySelectorAll(`[data-field="${field}"] .${rowClass}`)];
  const KINDS = [['left', 'right', 'block-item'], ['leftCards', 'rightCards', 'array-card'], ['leftPages', 'rightPages', 'reference-card']];

  /** The same drags on the form and in a modal; `read` gives what is saved. */
  const PLACES = {
    'on the form': async () => {
      const form = render(sidesSchema, { ...sides(), sections: [] });
      return { root: form, read: () => fg.extractFormData(form, sidesSchema) };
    },
    'in the item modal': async () => {
      const form = render(sidesSchema, { left: [], right: [], leftCards: [], rightCards: [], leftPages: [], rightPages: [], sections: [{ name: 'S', ...sides() }] });
      const overlay = await openEditor(form.querySelector('[data-field="sections"] .array-card-edit'));
      return { root: overlay, read: () => { done(overlay); return fg.extractFormData(form, sidesSchema).sections[0]; } };
    },
  };
  const pairsOf = (data) => Object.fromEntries(Object.keys(sides()).map((key) => [key, data[key]]));
  for (const [place, open] of Object.entries(PLACES)) {
    await check(`${place}, a row dropped on a sibling list stays where it was, with its own keys`, async () => {
      const { root, read } = await open();
      for (const [left, right, rowClass] of KINDS) {
        assert.ok(rowsIn(root, left, rowClass).length === 2 && rowsIn(root, right, rowClass).length > 0, `control: rows in ${left} and ${right}`);
        drag(rowsIn(root, left, rowClass)[0], rowsIn(root, right, rowClass)[0]);
        // Over its own list on the way, then dropped on the other one.
        const fire = (element, name) => element.dispatchEvent(Object.assign(new Event(name, { bubbles: true, cancelable: true }), { dataTransfer: {}, clientY: 1 }));
        const [first, second] = rowsIn(root, left, rowClass);
        fire(first, 'dragstart');
        fire(second, 'dragover');
        fire(rowsIn(root, right, rowClass)[0], 'dragover');
        fire(rowsIn(root, right, rowClass)[0], 'drop');
        fire(first, 'dragend');
      }
      type(root, 'left[0].heading', 'ONE');
      const expected = sides();
      expected.left[0].heading = 'ONE';
      assert.deepStrictEqual(pairsOf(read()), expected);
    });

    await check(`${place}, control: a row dropped in its own list moves, with its own keys`, async () => {
      const { root, read } = await open();
      for (const [left, , rowClass] of KINDS) {
        const [first, second] = rowsIn(root, left, rowClass);
        drag(second, first);
      }
      type(root, 'left[0].heading', 'TWO');
      const expected = sides();
      for (const [left] of KINDS) expected[left].reverse();
      expected.left[0].heading = 'TWO';
      assert.deepStrictEqual(pairsOf(read()), expected);
    });

    await check(`${place}, a block dropped on the line that shows its place moves there`, async () => {
      const { root, read } = await open();
      const fire = (element, name, clientY) => element.dispatchEvent(Object.assign(new Event(name, { bubbles: true, cancelable: true }), { dataTransfer: {}, clientY }));
      const [first, second] = rowsIn(root, 'left', 'block-item');
      fire(second, 'dragstart');
      fire(first, 'dragover', -1);
      fire(root.querySelector('.block-drop-indicator'), 'dragover', 0);
      fire(root.querySelector('.block-drop-indicator'), 'drop', 0);
      assert.deepStrictEqual(pairsOf(read()), { ...sides(), left: sides().left.reverse() });
    });

    await check(`${place}, a drop does nothing once the dragged row or the target has gone`, async () => {
      const { root, read } = await open();
      const fire = (element, name) => element.dispatchEvent(Object.assign(new Event(name, { bubbles: true, cancelable: true }), { dataTransfer: {}, clientY: 1 }));
      const expected = sides();
      // The dragged block is deleted before the drop.
      let [first, second] = rowsIn(root, 'left', 'block-item');
      fire(first, 'dragstart');
      fire(second, 'dragover');
      first.querySelector('.remove-block').click();
      fire(second, 'drop');
      expected.left.shift();
      // The card under the pointer is.
      [first, second] = rowsIn(root, 'leftCards', 'array-card');
      fire(first, 'dragstart');
      fire(second, 'dragover');
      second.querySelector('.array-card-delete').click();
      fire(rowsIn(root, 'leftCards', 'array-card')[0], 'drop');
      expected.leftCards.pop();
      assert.equal(root.querySelector('.block-drop-indicator, .drop-before, .drop-after'), null, 'a drop mark is left behind');
      assert.deepStrictEqual(pairsOf(read()), expected);
    });

    await check(`${place}, a card dragged inside a block moves the card, never the block`, async () => {
      const { root, read } = await open();
      const [threeBlock] = rowsIn(root, 'right', 'block-item');
      const slides = rowsIn(root, 'right[1].slides', 'array-card');
      assert.equal(slides.length, 2, 'control: the slides are cards');
      drag(slides[0], threeBlock);
      const expected = sides();
      drag(slides[1], slides[0]);
      expected.right[1].slides.reverse();
      assert.deepStrictEqual(pairsOf(read()), expected);
    });
  }

  await check('a card holding no object opens no editor: Done would write an object over it', async () => {
    const data = { ...page(), cards: ['stray', page().cards[0]] };
    const form = render(schema, data);
    cardEdit(form, 0).click();
    await openEditor(cardEdit(form, 1)); // control: asserts exactly one more editor
    assert.deepEqual(overlays().at(-1).querySelector('[name="name"]').value, 'A');
    overlays().at(-1).querySelector('[data-cancel]').click();
    type(form, 'title', 'T2');
    assert.deepStrictEqual(fg.extractFormData(form, schema).cards, data.cards);
  });
} finally {
  server.close();
  fs.rmSync(projectRoot, { recursive: true, force: true });
}
finish();
