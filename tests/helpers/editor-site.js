/**
 * A throwaway site opened in the editor, for tests that ask "what does this
 * edit save?": the real createServer() app (so the site's own zod and the real
 * schema parser), and the real renderer, handlers, binding and save payload in
 * happy-dom. Everything is JSON, so a test can compare a file's bytes.
 *
 * One site per process: the server reads its project root once, as it loads.
 *
 * Not a test file: run-unit does not run it.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Window } from 'happy-dom';

const repoRoot = path.resolve(import.meta.dir, '../..');

/**
 * @param {string} contentConfig - src/content.config.ts. Each collection is a
 *   glob() of JSON files in src/content/<collection>.
 */
export async function openEditorSite(contentConfig) {
  const window = new Window({ url: 'http://localhost/' });
  globalThis.window = window;
  for (const name of ['document', 'FormData', 'CSS', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'MutationObserver']) globalThis[name] = window[name];
  globalThis.confirm = () => true;
  window.confirm = () => true;
  // The image picker asks for a file's details by a path; only the app is served here.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => (String(url).startsWith('/') ? Promise.resolve(new Response(null, { status: 404 })) : realFetch(url, options));
  const { document } = window;

  const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-editor-site-')));
  Object.assign(process.env, { ASTROADMIN_PROJECT_ROOT: projectRoot, GIT_ENABLED: 'false', ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'admin' });
  delete process.env.ADMIN_PASSWORD_HASH;
  delete process.env.ASTROADMIN_CONTENT_STORE;
  const write = (relativePath, text) => {
    fs.mkdirSync(path.dirname(path.join(projectRoot, relativePath)), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, relativePath), text);
  };
  fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(projectRoot, 'node_modules'), 'dir');
  write('package.json', JSON.stringify({ type: 'module' }));
  write('src/content.config.ts', contentConfig);

  const fg = await import('../../ui/form-generator.js');
  const { savePayload } = await import('../../ui/save-payload.js');
  const { createServer } = await import('../../server/index.js');
  const { app } = await createServer();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'admin' }),
  });
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0], 'Content-Type': 'application/json' };
  const api = async (url, options = {}) => (await fetch(`${base}/api${url}`, { headers, ...options })).json();

  const entryFile = (collection, slug) => `src/content/${collection}/${slug}.json`;
  const schemaOf = async (collection) => (await api(`/collections/${collection}`)).collection.schema;

  /**
   * happy-dom 20 mis-selects a <select> parsed from HTML (see extract-fields).
   * For markup just added only: it would undo a choice made since.
   */
  function settleSelects(root) {
    for (const select of root.querySelectorAll('select')) {
      const marked = [...select.options].findIndex((option) => option.hasAttribute('selected'));
      if (marked >= 0) select.selectedIndex = marked;
    }
  }

  function mount(schema, data, entryName = null) {
    document.body.innerHTML = '';
    const form = document.createElement('form');
    form.innerHTML = fg.generateForm(schema, data, entryName);
    document.body.appendChild(form);
    settleSelects(form);
    fg.setupFormHandlers(form, () => {});
    return form;
  }

  async function save(form, collection, slug, schema) {
    const payload = savePayload(form, fg.extractFormData(form, schema), 'data');
    const result = await api(`/content/${collection}/${slug}`, { method: 'POST', body: JSON.stringify(payload) });
    assert.equal(result.success, true, JSON.stringify(result));
    const text = fs.readFileSync(path.join(projectRoot, entryFile(collection, slug)), 'utf8');
    return { text, saved: JSON.parse(text), payload, validation: result.validation, form, schema };
  }

  return {
    fg, api, schemaOf, settleSelects,

    /**
     * Open a stored entry as the dashboard does (bound), edit it, save it.
     * @param {object} data - the entry as stored
     * @param {(form: HTMLFormElement) => unknown} edit
     */
    async editStored(collection, data, edit, { adjustSchema = () => {} } = {}) {
      write(entryFile(collection, 'stored'), `${JSON.stringify(data, null, 2)}\n`);
      const schema = await schemaOf(collection);
      adjustSchema(schema);
      const entry = await api(`/content/${collection}/stored`);
      const form = mount(schema, entry.data, 'stored');
      fg.bindOriginalValues(form, entry.data);
      await edit(form);
      return save(form, collection, 'stored', schema);
    },

    /** Create an entry as the dashboard does (never bound), fill it in, save it. */
    async createNew(collection, fill) {
      fs.rmSync(path.join(projectRoot, entryFile(collection, 'new')), { force: true });
      const schema = await schemaOf(collection);
      const form = mount(schema, {});
      await fill(form);
      return save(form, collection, 'new', schema);
    },

    /** The control of this name, which must be there. */
    control(root, name) {
      const found = root.querySelector(`[name="${CSS.escape(name)}"]`);
      assert.ok(found, `a control named ${name}; there are ${[...root.querySelectorAll('[name]')].map((element) => element.getAttribute('name')).join(', ')}`);
      return found;
    },

    /** Put a value in a control, as typing or choosing does. */
    type(root, name, value) {
      const control = this.control(root, name);
      if (control.tagName === 'SELECT') {
        // happy-dom's FormData reads the option selected by index, not by value.
        const index = [...control.options].findIndex((option) => option.value === value);
        assert.ok(index >= 0, `${name} has an option ${value}`);
        control.selectedIndex = index;
      } else if (control.type === 'checkbox') {
        control.checked = value;
      } else {
        control.value = value;
      }
      for (const event of ['input', 'change']) control.dispatchEvent(new Event(event, { bubbles: true }));
    },

    /** Add a block with the Add button. */
    addBlock(root, blockType) {
      root.querySelector('.add-block-type').value = blockType;
      root.querySelector('.add-block-btn').click();
      settleSelects([...root.querySelectorAll('.block-item')].at(-1));
    },

    /** Click a card's Edit, or a card list's Add, edit in the item modal, press Done. */
    async inItemModal(button, edit) {
      button.click();
      for (let attempt = 0; attempt < 200 && !document.querySelector('.array-item-edit-overlay'); attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
      const overlay = document.querySelector('.array-item-edit-overlay');
      assert.ok(overlay, 'the item modal opened');
      settleSelects(overlay);
      await edit(overlay);
      overlay.querySelector('[data-save]').click();
    },

    close() {
      server.close();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    },
  };
}
