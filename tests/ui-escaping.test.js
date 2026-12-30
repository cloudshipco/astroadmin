/**
 * Server data rendered into the admin UI as markup must stay data.
 *
 * File names, slugs, commit messages, image names and stored values come from
 * the site's repository and its editors, so a name such as
 * `a"><img src=x onerror=alert(1)>.md` must render as that literal text (or
 * attribute value) and inject no element. Each module is driven through its real
 * entry point in happy-dom with `fetch` stubbed to return hostile names, then the
 * DOM is checked for the literal name AND for the absence of an injected <img>.
 *
 *   bun tests/ui-escaping.test.js
 */

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Window } from 'happy-dom';
import { readJson } from '../ui/api-response.js';
import { createChecker } from './helpers/check.js';

/** A real JSON Response: the dashboard reads bodies through readJson (ui/api-response.js). */
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const window = new Window({ url: 'http://localhost/' });
globalThis.window = window;
globalThis.document = window.document;
globalThis.FormData = window.FormData;
globalThis.CSS = window.CSS;
globalThis.HTMLElement = window.HTMLElement;
globalThis.Node = window.Node;
globalThis.Event = window.Event;
globalThis.CustomEvent = window.CustomEvent;
globalThis.confirm = () => false;
globalThis.alert = () => {};

const HOSTILE = 'a"><img src=x onerror=alert(1)>.md';
const HOSTILE_IMAGE = 'b"><img src=x onerror=alert(2)>.png';
const HOSTILE_MESSAGE = 'Fix </span><img src=x onerror=alert(3)> & "quotes"';

const routes = new Map();
globalThis.fetch = async (url) => {
  const key = String(url).split('?')[0];
  if (!routes.has(key)) throw new Error(`unstubbed fetch ${url}`);
  return jsonResponse(routes.get(key));
};

const { check, finish } = createChecker();

/** No element was injected: the only <img> elements are the ones we expect. */
function assertNoInjectedImg(root, label, allowedSrcs = []) {
  const injected = [...root.querySelectorAll('img')].filter((img) => !allowedSrcs.includes(img.getAttribute('src')));
  assert.equal(injected.length, 0, `${label}: injected <img> (${injected.map((i) => i.outerHTML).join(' ')})`);
  assert.equal(root.querySelectorAll('[onerror]').length, 0, `${label}: element with onerror`);
}

const changesPanel = await import('../ui/changes-panel.js');
const { generateForm, formHoldsEntry } = await import('../ui/form-generator.js');
const { textareaContent } = await import('../ui/escape-html.js');
const { openImageLibrary } = await import('../ui/image-library.js');
const { openReferencePicker } = await import('../ui/reference-picker.js');

console.log('\n🧪 server data stays data in the admin UI\n' + '='.repeat(40));

routes.set('/api/git/status', { success: true, status: { modified: [HOSTILE], created: [`dir/${HOSTILE}`], deleted: [] } });
routes.set('/api/git/log', { success: true, commits: [{ hashShort: 'abc1234', message: HOSTILE_MESSAGE, date: new Date().toISOString() }] });
routes.set('/api/git/diff', { success: true, diff: `+++ b/${HOSTILE}\n+line` });

await check('changes panel: a hostile file name is one change row, as text and attributes', async () => {
  await changesPanel.toggleChangesPanel();
  const panel = document.getElementById('changesPanel');
  const rows = panel.querySelectorAll('.change-item');
  assert.equal(rows.length, 2, `expected 2 change rows, got ${rows.length}`);
  assertNoInjectedImg(panel, 'changes list');
  const revert = rows[0].querySelector('[data-revert-file]');
  assert.equal(revert.dataset.revertFile, HOSTILE, 'revert button carries the literal name');
  assert.equal(rows[0].querySelector('[data-view-diff]').dataset.viewDiff, HOSTILE, 'diff button carries the literal name');
  assert.equal(rows[0].querySelector('.change-file').getAttribute('title'), HOSTILE);
  assert.equal(rows[0].querySelector('.change-file').textContent, HOSTILE);
  assert.equal(rows[1].querySelector('[data-revert-file]').dataset.revertFile, `dir/${HOSTILE}`);
});

await check('changes panel: a hostile commit message is text', async () => {
  const panel = document.getElementById('changesPanel');
  const message = panel.querySelector('.commit-message');
  assert.ok(message, 'commit row rendered');
  assert.equal(message.getAttribute('title'), HOSTILE_MESSAGE);
  assert.equal(message.textContent, HOSTILE_MESSAGE.slice(0, 40) + '...');
  assertNoInjectedImg(panel, 'commit list');
});

await check('diff modal: the heading and Revert File button carry the literal name', async () => {
  const panel = document.getElementById('changesPanel');
  panel.querySelector('[data-view-diff]').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const modal = document.getElementById('diffModal');
  assert.ok(modal, 'diff modal opened');
  assertNoInjectedImg(modal, 'diff modal');
  assert.equal(modal.querySelector('h3').textContent, `Changes: ${HOSTILE}`);
  assert.equal(modal.querySelector('[data-revert-file]').dataset.revertFile, HOSTILE);
  assert.ok(modal.querySelector('.diff-content').textContent.includes(HOSTILE), 'diff text shown verbatim');
  modal.remove();
});

routes.set('/api/images', {
  success: true,
  images: [{ url: `/images/${HOSTILE_IMAGE}`, filename: HOSTILE_IMAGE, source: 'uploads' }],
});

await check('image library: a hostile image file name stays in its attributes', async () => {
  await openImageLibrary(() => {});
  const grid = document.querySelector('#imageLibraryModal [data-grid]');
  const items = grid.querySelectorAll('.image-library-item');
  assert.equal(items.length, 1, `expected 1 item, got ${items.length}`);
  assertNoInjectedImg(grid, 'image grid', [`/images/${HOSTILE_IMAGE}`]);
  assert.equal(items[0].dataset.url, `/images/${HOSTILE_IMAGE}`);
  const img = items[0].querySelector('img');
  assert.equal(img.getAttribute('src'), `/images/${HOSTILE_IMAGE}`);
  assert.equal(img.getAttribute('alt'), HOSTILE_IMAGE);
  assert.equal(items[0].querySelector('[data-delete]').dataset.delete, HOSTILE_IMAGE);
});

routes.set('/api/collections/people/entries', {
  success: true,
  entries: [{ slug: HOSTILE, title: 'Person', data: { name: HOSTILE } }],
});

await check('reference picker: a hostile slug stays in data-id', async () => {
  await openReferencePicker('people', () => {});
  const modal = document.getElementById('referencePickerModal');
  const cards = modal.querySelectorAll('.reference-list-item');
  assert.equal(cards.length, 1, `expected 1 card, got ${cards.length}`);
  assertNoInjectedImg(modal, 'reference picker');
  assert.equal(cards[0].dataset.id, HOSTILE);
});

await check('number field: a non-numeric stored value cannot leave the value attribute', () => {
  const html = generateForm(
    { type: 'object', properties: { rating: { type: 'number' } } },
    { rating: HOSTILE },
  );
  const host = document.createElement('div');
  host.innerHTML = html;
  assertNoInjectedImg(host, 'number field');
  const input = host.querySelector('input[name="rating"]');
  assert.ok(input, 'number input rendered');
  assert.equal(input.getAttribute('value'), HOSTILE);
});

// The dashboard builds these from loaded entries and pages but has no DOM
// harness (it boots on import), so its render code is run directly, extracted
// from the source like tests/focus-editor-field.test.js does.
const dashboardSrc = readFileSync(path.join(import.meta.dir, '../ui/dashboard.js'), 'utf8');
const escapeSrc = readFileSync(path.join(import.meta.dir, '../ui/escape-html.js'), 'utf8').replace(/export function/g, 'function');

await check('dashboard: a virtual page with a hostile file name renders it as text', () => {
  const fnSrc = dashboardSrc.match(/function renderVirtualPagePanel\(page\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(fnSrc, 'renderVirtualPagePanel not found');
  document.body.innerHTML = '<div id="editorForm"></div>';
  const render = new Function('document', 'allCollections', 'navigateToCollection',
    `${escapeSrc}\n${fnSrc}\nreturn renderVirtualPagePanel;`)(document, [], () => {});
  render({ path: `src/pages/${HOSTILE.replace('.md', '.astro')}`, url: `/${HOSTILE}`, collections: [] });
  const form = document.getElementById('editorForm');
  assertNoInjectedImg(form, 'virtual page panel');
  const codes = [...form.querySelectorAll('code')].map((c) => c.textContent);
  assert.deepEqual(codes, [`src/pages/${HOSTILE.replace('.md', '.astro')}`, `/${HOSTILE}`]);
});

await check('dashboard: a virtual page says why a collection cannot be edited, escaped, and links only the others', () => {
  const fnSrc = dashboardSrc.match(/function renderVirtualPagePanel\(page\) \{[\s\S]*?\n\}/)?.[0];
  document.body.innerHTML = '<div id="editorForm"></div>';
  const collections = [{ name: 'team', entries: [], uneditable: HOSTILE }, { name: 'posts', entries: ['a'] }];
  const render = new Function('document', 'allCollections', 'navigateToCollection', 'collectionLabel',
    `${escapeSrc}\n${fnSrc}\nreturn renderVirtualPagePanel;`)(document, collections, () => {}, (name) => name);
  render({ path: 'src/pages/x.astro', url: '/x', collections: ['team', 'posts'] });
  const form = document.getElementById('editorForm');
  assertNoInjectedImg(form, 'virtual page panel');
  assert.ok(form.textContent.includes(`team: ${HOSTILE}`), form.textContent);
  assert.deepEqual([...form.querySelectorAll('.collection-link')].map((link) => link.dataset.collection), ['posts']);
});

await check('dashboard: the markdown body textarea holds the file body byte for byte', async () => {
  // The real renderEditor, run with the loaders it calls stubbed: what the
  // editor shows (textarea.value) is what the next save writes back.
  const fnSrc = dashboardSrc.match(/async function renderEditor\(entryData, ctx\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(fnSrc, 'renderEditor not found');
  const schemaResponse = () => jsonResponse({ collection: { schema: { type: 'object', properties: { title: { type: 'string' } } } } });
  const render = new Function('document', 'fetch', 'collectionApiPath', 'generateForm', 'installSaver', 'showEntryProblems',
    'collapseAllBlocks', 'setupBlockFocus', 'loadSeq', 'bindOriginalValues', 'readJson', 'formHoldsEntry', 'textareaContent',
    `${escapeSrc}\n${fnSrc}\nreturn renderEditor;`)(
    document, async () => schemaResponse(), (name) => `/api/collections/${name}`, () => '<input name="title">',
    () => {}, () => {}, () => {}, () => {}, 1, () => {}, readJson, formHoldsEntry, textareaContent,
  );
  const bodies = [
    'Literal &lt;b&gt; in prose, and &amp; an ampersand entity.\n\n</textarea><script>alert(1)</script>\n\nAfter the close tag.\n',
    'Plain markdown with **bold** & a bare ampersand.\n',
    '\nA body that starts with a blank line, as after frontmatter.\n',
  ];
  for (const body of bodies) {
    document.body.innerHTML = '<div id="editorForm"></div>';
    await render({ type: 'content', data: { title: 'T' }, body }, { collection: 'posts', slug: 'p', locale: null, myLoad: 1 });
    const textarea = document.getElementById('markdown-body');
    assert.ok(textarea, 'markdown body textarea rendered');
    assert.equal(textarea.value, body, 'textarea value differs from the file body');
    // Set as a value, never parsed from markup: a browser's parser drops a
    // newline straight after <textarea> (happy-dom does not, so it cannot show
    // that loss; checked in real Chrome), so the markup must hold no body.
    assert.equal(textarea.textContent, '', 'the body was rendered into the textarea markup');
    assert.equal(document.querySelectorAll('#editorForm script').length, 0, 'a <script> escaped the textarea');
  }
});

await check('dashboard: an entry no form can hold is shown as text, with no form', async () => {
  const fnSrc = dashboardSrc.match(/async function renderEditor\(entryData, ctx\) \{[\s\S]*?\n\}/)?.[0];
  const render = new Function('document', 'fetch', 'collectionApiPath', 'loadSeq', 'readJson', 'formHoldsEntry', 'textareaContent',
    `${fnSrc}\nreturn renderEditor;`)(
    document, async () => jsonResponse({ collection: { schema: { type: 'object', properties: {} } } }), (name) => name, 1, readJson, formHoldsEntry, textareaContent,
  );
  const stored = `</textarea>${HOSTILE}`;
  document.body.innerHTML = '<div id="editorForm"></div>';
  await render({ type: 'data', data: stored }, { collection: 'labels', slug: 'p', locale: null, myLoad: 1 });
  const editor = document.getElementById('editorForm');
  assertNoInjectedImg(editor, 'stored entry');
  assert.equal(JSON.parse(editor.querySelector('textarea[readonly]').value), stored);
  assert.equal(editor.querySelector('form, [name]'), null);
});

await check('dashboard: no error message or markdown body is interpolated unescaped', () => {
  // Source-level: these sit inside the big async loaders. An error message can
  // echo a slug or a server path; the body is the editor's own markdown, which in
  // an RCDATA <textarea> would also lose `&lt;` (decoded to `<`) on the next save.
  const offenders = [...dashboardSrc.matchAll(/\$\{(error\.message|bodyContent)\}/g)].map((m) => m[0]);
  assert.deepEqual(offenders, [], `unescaped: ${offenders.join(', ')}`);
});

finish();
