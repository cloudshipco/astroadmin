/**
 * Dashboard functionality - Shopify-style layout
 */

import { withCacheBuster } from './cache-bust.js';
import {
  generateForm,
  extractFormData,
  setupFormHandlers,
  bindOriginalValues,
  referenceCardHtml,
  setReferenceInputValue,
  REFERENCE_EMPTY_HTML,
  formatBlockType,
  newEntryValues,
  reindexItems,
  collapseBlocks,
  formHoldsEntry,
} from './form-generator.js';
import { resolvePreviewTarget, previewPathToSitePath, componentPreviewPath } from './preview-routes.js';
import {
  collectionApiPath,
  entryApiPath,
  entryDashboardPath,
  entryFromDashboardPath,
  entryValue,
  splitEntryValue,
  virtualPageDashboardPath,
  virtualPageFromDashboardPath,
} from './entry-urls.js';
import { registerReferenceFieldHandlers, registerEntryContext } from './field-widgets.js';
import { openReferencePicker } from './reference-picker.js';
import { toggleChangesPanel, getChangesCount, showPublishDialog } from './changes-panel.js';
import { initEntryPicker, syncEntryPickerLabel } from './entry-picker.js';

import { escapeHtml, textareaContent } from './escape-html.js';
import { savePayload } from './save-payload.js';
import { liveSiteHref } from './live-url.js';
import { showEntryProblems, renderPublishProblems, localeToOpen, goToField } from './content-problems.js';
import { readJson, failureText, ApiResponseError } from './api-response.js';
import { loadAdminConfig } from './admin-config.js';
import { showMediaWarnings } from './media-warnings.js';
import { collectionLabel, singularCollectionLabel } from './collection-label.js';

// Reference fields can appear anywhere a field can — including inside the array item
// modal — so hand their wiring to the shared field layer rather than binding it to
// the main form here. setupFieldWidgets applies it to every container it sets up.
registerReferenceFieldHandlers(setupReferencePickers);
// An image() field stores a path relative to the open entry's file.
registerEntryContext(() => (currentCollection && currentSlug
  ? { collection: currentCollection, slug: currentSlug }
  : null));

let currentCollection = null;
let currentSlug = null;
let currentData = null;
let previewUrl = '';
let publicUrl = ''; // Production site origin (optional); enables the live-status check + View live site link
// Site path of what the editor is showing, for the "View live site" link: the
// open entry's route, overridden by wherever the preview iframe reports it has
// navigated. Null when unknown (the link then opens the site root).
let livePagePath = null;
let allPages = []; // Store all pages for dropdown
let allCollections = []; // Store collection info for new entries
let allStaticPages = []; // Store discovered static pages (virtual pages)
let isNewEntry = false; // Track if current entry is new (unsaved)
let isVirtualPage = false; // Track if current view is a virtual page
let selectedPreviewBlock = null; // For component preview: which block to render with
let gitEnabled = true; // Whether git integration is enabled (from /api/config)
// Collection group order for the entry picker (from /api/config). Empty until
// loadConfig() resolves, which init() awaits before loadPages() builds the list.
let collectionOrder = [];

// Monotonic id for the in-flight entry load. A slower earlier load must not
// overwrite a newer selection when its response arrives out of order.
let loadSeq = 0;
// The save function and its debounced wrapper for the form currently on screen.
// Each is bound to ITS form + immutable target, so a navigation can flush the
// pending edit (it saves that entry, not the next one), and saves for a target
// are serialized so an older POST can't overwrite a newer one.
let activeSaver = null;
let activeDebouncedSave = null;
// Guards the delete handler against a double-click firing two DELETEs.
let deleteInProgress = false;

// i18n state
let i18nConfig = {
  enabled: false,
  defaultLocale: 'en',
  locales: ['en'],
};
let currentLocale = null; // The language being edited (null if i18n disabled); see localeOf
let entryLocales = []; // Which locales exist for current entry

// Check authentication
async function checkAuth() {
  try {
    const response = await fetch('/api/session');
    const data = await readJson(response);

    if (!data.authenticated) {
      window.location.href = '/login';
    }
  } catch (error) {
    console.error('Auth check failed:', error);
    // A rate limit is not a logged-out session: say so, and stay.
    if (error instanceof ApiResponseError && error.rateLimited) {
      showNotification(error.message, 'error');
      return;
    }
    window.location.href = '/login';
  }
}

// Load config (read once per page load, shared with the image library)
async function loadConfig() {
  try {
    const data = await loadAdminConfig();
    previewUrl = data.previewUrl;
    publicUrl = data.publicUrl || '';
    gitEnabled = data.gitEnabled !== false;
    setLivePagePath(livePagePath);
    if (Array.isArray(data.collectionOrder)) collectionOrder = data.collectionOrder;

    // Content lives in the database, so the git-history "Changes" panel only
    // makes sense when git is enabled. Hide it otherwise (publish still works
    // via /api/publish).
    if (!gitEnabled) {
      const changesBtn = document.getElementById('changesBtn');
      if (changesBtn) changesBtn.style.display = 'none';
    }

    // Load i18n config
    if (data.i18n) {
      i18nConfig = data.i18n;
      if (i18nConfig.enabled) {
        currentLocale = i18nConfig.defaultLocale;
      }
    }
  } catch (error) {
    console.error('Failed to load config:', error);
  }
}

// Load all pages for dropdown
async function loadPages() {
  try {
    const response = await fetch('/api/collections');
    const data = await readJson(response);

    if (data.success) {
      allCollections = data.collections; // Store for new entry creation
      allStaticPages = data.pages || []; // Store discovered static pages

      // Update i18n config from collections response (authoritative source)
      if (data.i18n) {
        i18nConfig = data.i18n;
        if (i18nConfig.enabled && !currentLocale) {
          currentLocale = i18nConfig.defaultLocale;
        }
      }

      populatePageSelector(data.collections, data.i18n, allStaticPages);
    }
  } catch (error) {
    console.error('Failed to load collections:', error);
  }
}

// Populate page selector dropdown
function populatePageSelector(collections, i18nInfo = null, staticPages = []) {
  const selector = document.getElementById('pageSelector');
  const previousValue = selector.value; // Preserve selection if reloading
  selector.innerHTML = '<option value="">Select page...</option>';
  allPages = []; // Reset

  // Read-only "virtual page" routes are deliberately NOT surfaced in the picker.
  // A page a user can reach should be editable; the fix for a route with a
  // hardcoded heading is to back it with a content entry, not to offer a
  // read-only dead-end. (`allStaticPages` is still kept for preview-URL
  // resolution and any legacy /dashboard/__page__/ deep link.)

  // Group order comes from config (`collectionOrder`). Anything unlisted sorts
  // after the listed names, keeping its natural order — Array.sort is stable, so
  // equal ranks are left alone.
  const rank = (name) => {
    const i = collectionOrder.indexOf(name);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  const sortedCollections = [...collections].sort((a, b) => rank(a.name) - rank(b.name));

  sortedCollections.forEach(collection => {
    // Create optgroup for each collection
    const optgroup = document.createElement('optgroup');
    optgroup.label = collectionLabel(collection.name);

    // A collection that cannot be edited here says why, in place of entries.
    if (collection.uneditable) {
      const note = document.createElement('option');
      note.value = '';
      note.disabled = true;
      note.dataset.note = '';
      note.textContent = collection.uneditable;
      optgroup.appendChild(note);
    }

    // Add "+ New" option at top of each collection
    const { singleton } = collection;
    if (canAddEntry(collection)) {
      const newOption = document.createElement('option');
      newOption.value = `new:${collection.name}`;
      // One entry is not one of several: "Site settings", not "Site setting".
      const label = singleton ? collectionLabel(collection.name) : singularCollectionLabel(collection.name);
      newOption.textContent = `+ New ${label}...`;
      newOption.className = 'new-item-option';
      optgroup.appendChild(newOption);
    }

    collection.entries.forEach(slug => {
      const option = document.createElement('option');
      option.value = entryValue(collection.name, slug);
      // Show the entry's title (e.g. "Journal") rather than its slug ("blog").
      // The slug is kept as the option value and in `allPages` for URL matching.
      option.textContent = collection.entryTitles?.[slug] || slug;
      optgroup.appendChild(option);

      // Store for reference
      allPages.push({ collection: collection.name, slug });
    });

    selector.appendChild(optgroup);
  });

  // Restore previous selection if it still exists
  if (previousValue && !previousValue.startsWith('new:') && !previousValue.startsWith('__page__:')) {
    selector.value = previousValue;
    syncEntryPickerLabel(document.getElementById('pageSelector'));
  }
}

/**
 * Display title for an entry, matching what the page selector shows (e.g.
 * "Journal" for the entry whose slug is "blog"). Falls back to the slug when no
 * title is known, so the editor header and the selector never disagree.
 */
function entryDisplayTitle(collection, slug) {
  const entryTitles = allCollections.find(c => c.name === collection)?.entryTitles;
  return entryTitles?.[slug] || slug;
}

/**
 * After a save, keep the cached display title in step with the saved data, so an
 * edited title shows in the picker/header immediately rather than after a reload.
 * Mirrors the server's title extraction (title/name/heading).
 */
function updateEntryTitleCache(collection, slug, data) {
  const coll = allCollections.find(c => c.name === collection);
  if (!coll || !coll.entryTitles) return;
  // Mirror the server's fallback (title/name/heading, else a humanised slug) so
  // clearing every title field doesn't leave the old label until a reload.
  const title = data?.title || data?.name || data?.heading || humaniseSlug(slug);
  coll.entryTitles[slug] = title;
  const selector = document.getElementById('pageSelector');
  const option = [...selector.options].find(o => o.value === entryValue(collection, slug));
  if (option) option.textContent = title;
}

/** Humanise a slug for display, matching the server's title fallback. */
function humaniseSlug(slug) {
  const s = String(slug).replace(/[-_]+/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ============================================
// Locale Tab Functions (i18n)
// ============================================

/**
 * The language a collection's entries are read, saved and deleted in now, or
 * null where they have none: i18n is off, or the server says the collection
 * has no translations (a file() collection keeps every entry in one file, so
 * its "French" save overwrote the entry). Never read currentLocale for an
 * entry directly: it stays the editor's choice while such a collection is open.
 */
function localeOf(collectionName) {
  if (!i18nConfig.enabled) return null;
  const collection = allCollections.find(c => c.name === collectionName);
  return collection?.translatable === false ? null : currentLocale;
}

/** ` (FR)` after an entry's name, or nothing where it has no translations. */
function localeLabelOf(locale) {
  return locale ? ` (${locale.toUpperCase()})` : '';
}

/** The start of a page's path in a language: `/fr`, or nothing for the default. */
function localePrefixOf(locale) {
  return locale === null || locale === i18nConfig.defaultLocale ? '' : `/${locale}`;
}

/**
 * Render locale tabs in the editor header
 */
function renderLocaleTabs() {
  const container = document.getElementById('localeTabs');

  // Hide tabs where there are no translations, or only one locale
  if (localeOf(currentCollection) === null || i18nConfig.locales.length <= 1) {
    container.style.display = 'none';
    return;
  }

  container.style.display = 'flex';

  container.innerHTML = i18nConfig.locales.map(locale => {
    const isActive = locale === currentLocale;
    const exists = entryLocales.includes(locale);
    const statusIcon = exists ? '' : ' <span class="locale-missing" title="Translation not yet created">+</span>';

    return `
      <button
        type="button"
        class="locale-tab ${isActive ? 'active' : ''} ${exists ? '' : 'locale-tab-missing'}"
        data-locale="${escapeHtml(locale)}"
      >
        ${escapeHtml(locale.toUpperCase())}${statusIcon}
      </button>
    `;
  }).join('');
}

/**
 * Load which locales exist for an entry
 */
async function loadEntryLocales(collection, slug) {
  if (localeOf(collection) === null) return [];

  try {
    const response = await fetch(collectionApiPath(collection, '/entries-with-locales'));
    const data = await readJson(response);
    if (data.success) {
      const entry = data.entries.find(e => e.slug === slug);
      return entry?.locales || [];
    }
    return [];
  } catch (error) {
    console.error('Failed to load entry locales:', error);
    return [];
  }
}

/**
 * Create a new translation for an existing entry
 */
async function createTranslation({ collection, slug, locale, myLoad }) {
  document.getElementById('editorTitle').textContent = `New Translation: ${slug}${localeLabelOf(locale)}`;
  updateSaveStatus('New translation - unsaved');

  try {
    const schemaResponse = await fetch(collectionApiPath(collection));
    const schemaData = await readJson(schemaResponse);
    if (myLoad !== loadSeq) return; // superseded during the schema fetch

    if (!schemaData.success) {
      throw new Error('Failed to load collection schema');
    }

    const contentType = schemaData.collection.type === 'data' ? 'data' : 'content';

    currentData = {
      data: {},
      body: '',
      type: contentType,
      schema: schemaData.collection.schema,
      locale,
    };

    renderEditorForNewEntry(schemaData.collection.schema, contentType, { collection, slug, locale });

  } catch (error) {
    console.error('Failed to create translation:', error);
    if (myLoad !== loadSeq) return;
    document.getElementById('editorForm').innerHTML = `
      <p class="text-red-500">Failed to initialize: ${escapeHtml(error.message)}</p>
    `;
  }
}

// ============================================
// Preview Block Selector (for component preview)
// ============================================

/**
 * Render the block selector dropdown for component preview.
 * Only shown when a non-page collection has multiple blocks that use it.
 */
function renderBlockSelector() {
  const container = document.getElementById('previewBlockSelector');
  if (!container) return;

  // Only show for non-page collections
  if (currentCollection === 'pages') {
    container.style.display = 'none';
    return;
  }

  const collection = allCollections.find(c => c.name === currentCollection);
  const usedByBlocks = collection?.usedByBlocks || [];

  // Hide if no blocks use this collection or only one block
  if (usedByBlocks.length <= 1) {
    container.style.display = 'none';
    return;
  }

  // Show selector with block options
  container.style.display = 'flex';

  const select = document.getElementById('blockSelectorDropdown');
  if (!select) return;

  select.innerHTML = usedByBlocks.map(block => {
    const label = formatBlockType(block.type);
    return `<option value="${escapeHtml(block.type)}">${escapeHtml(label)}</option>`;
  }).join('');

  // Set current selection
  if (selectedPreviewBlock) {
    select.value = selectedPreviewBlock;
  }
}

// Block selector change handler
document.getElementById('blockSelectorDropdown')?.addEventListener('change', (e) => {
  selectedPreviewBlock = e.target.value;
  updatePreview();
});

// Locale tab click handler
document.getElementById('localeTabs').addEventListener('click', async (e) => {
  const tab = e.target.closest('.locale-tab');
  if (!tab) return;

  const newLocale = tab.dataset.locale;
  if (newLocale === currentLocale) return;

  currentLocale = newLocale;
  renderLocaleTabs();

  // Reload entry for new locale
  if (currentCollection && currentSlug) {
    await loadEntry(currentCollection, currentSlug, false);
  }
});

// Handle page selector change
document.getElementById('pageSelector').addEventListener('change', (e) => {
  const value = e.target.value;
  if (!value) return;

  if (value.startsWith('__page__:')) {
    // Virtual page selected
    const pageSlug = value.slice('__page__:'.length);
    loadVirtualPage(pageSlug);
  } else if (value.startsWith('new:')) {
    // Reset dropdown to previous value (don't keep "New..." selected)
    e.target.value = currentCollection && currentSlug ? entryValue(currentCollection, currentSlug) : '';
    const collectionName = value.slice('new:'.length);
    startNewEntry(collectionName);
  } else {
    const entry = splitEntryValue(value);
    if (entry) loadEntry(entry.collection, entry.slug);
  }
});

// Replace the long native selector with a searchable modal picker. The <select>
// stays as the hidden source of truth; the picker drives it. Registered after
// the change handler above so a picked row's dispatched `change` is handled.
initEntryPicker(document.getElementById('pageSelector'));

// ============================================
// New Item Modal
// ============================================

let pendingNewCollection = null;

/**
 * Whether an entry can be added to a collection here: not where its file
 * cannot be edited (#85), nor where it holds one entry only and has it (#106).
 */
function canAddEntry(collection) {
  return !collection.uneditable && (!collection.singleton || collection.singleton.canCreate);
}

/**
 * Start a new entry of a collection: ask for its name, or, where the schema
 * fixes the name of the one entry the collection holds, open that entry's form.
 */
function startNewEntry(collectionName) {
  const entryId = allCollections.find(c => c.name === collectionName)?.singleton?.entryId;
  if (typeof entryId === 'string') {
    createNewEntry(collectionName, entryId);
  } else {
    openNewItemModal(collectionName);
  }
}

/**
 * Show Delete for a saved entry, unless its collection may not lose it, or the
 * translation open here (#106; the server decides, and refuses the request too).
 */
function showDeleteButton(collection, slug) {
  const singleton = allCollections.find(c => c.name === collection)?.singleton;
  const kept = singleton?.keep.includes(slug) === true
    && (singleton.keepLocale === undefined || singleton.keepLocale === localeOf(collection));
  document.getElementById('deleteEntryBtn').style.display = kept ? 'none' : 'inline-block';
}

function openNewItemModal(collectionName) {
  pendingNewCollection = collectionName;
  const modal = document.getElementById('newItemModal');
  const collectionNameSpan = document.getElementById('newItemCollectionName');
  const slugInput = document.getElementById('newItemSlug');
  const createBtn = document.getElementById('newItemCreateBtn');
  const errorEl = document.getElementById('newItemSlugError');
  const hintEl = document.getElementById('newItemSlugHint');

  // Set collection name in modal title
  collectionNameSpan.textContent = singularCollectionLabel(collectionName);

  // Reset form
  slugInput.value = '';
  createBtn.disabled = true;
  errorEl.classList.add('hidden');
  errorEl.textContent = '';
  hintEl.classList.remove('hidden');

  // Show modal
  modal.classList.remove('hidden');
  slugInput.focus();
}

function closeNewItemModal() {
  const modal = document.getElementById('newItemModal');
  modal.classList.add('hidden');
  pendingNewCollection = null;
}

// Validate slug format and uniqueness
function validateSlug(slug, collectionName) {
  if (!slug) {
    return { valid: false, error: '' };
  }

  // Check format: lowercase, hyphens, underscores, numbers only
  const slugRegex = /^[a-z0-9]([a-z0-9-_]*[a-z0-9])?$/;
  if (!slugRegex.test(slug)) {
    return { valid: false, error: 'Use lowercase letters, numbers, hyphens, and underscores only' };
  }

  // Check for duplicates
  const exists = allPages.some(p => p.collection === collectionName && p.slug === slug);
  if (exists) {
    return { valid: false, error: `"${slug}" already exists in ${collectionName}` };
  }

  return { valid: true, error: '' };
}

// Modal event handlers
document.getElementById('newItemModal').addEventListener('click', (e) => {
  // Close on overlay click
  if (e.target.id === 'newItemModal') {
    closeNewItemModal();
  }
  // Close button
  if (e.target.matches('[data-close]')) {
    closeNewItemModal();
  }
  // Cancel button
  if (e.target.matches('[data-cancel]')) {
    closeNewItemModal();
  }
  // Create button
  if (e.target.matches('[data-create]') && !e.target.disabled) {
    const slug = document.getElementById('newItemSlug').value.trim();
    const collection = pendingNewCollection; // Capture before close clears it
    if (collection && slug) {
      closeNewItemModal();
      createNewEntry(collection, slug);
    }
  }
});

// Slug input validation
document.getElementById('newItemSlug').addEventListener('input', (e) => {
  const slug = e.target.value.trim().toLowerCase();
  const createBtn = document.getElementById('newItemCreateBtn');
  const errorEl = document.getElementById('newItemSlugError');
  const hintEl = document.getElementById('newItemSlugHint');

  const { valid, error } = validateSlug(slug, pendingNewCollection);

  if (error) {
    errorEl.textContent = error;
    errorEl.classList.remove('hidden');
    hintEl.classList.add('hidden');
  } else {
    errorEl.classList.add('hidden');
    hintEl.classList.remove('hidden');
  }

  createBtn.disabled = !valid;
});

// Enter key to create
document.getElementById('newItemSlug').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const createBtn = document.getElementById('newItemCreateBtn');
    if (!createBtn.disabled) {
      createBtn.click();
    }
  }
  if (e.key === 'Escape') {
    e.preventDefault(); // handled: the modal stack (ui/modal-stack.js) leaves it alone
    closeNewItemModal();
  }
});

// ============================================
// Create New Entry
// ============================================

async function createNewEntry(collection, slug) {
  flushPendingSave();
  const myLoad = ++loadSeq; // claim, so a pending entry load can't overwrite this form
  currentCollection = collection;
  currentSlug = slug;
  isNewEntry = true;
  setLivePagePath(getCurrentPagePath());
  renderLocaleTabs(); // the entry just left may be of a collection that has them

  // Update URL
  const newUrl = entryDashboardPath(collection, slug);
  history.pushState({ collection, slug }, '', newUrl);

  // Update dropdown (won't find the new item yet, that's OK)
  const selector = document.getElementById('pageSelector');
  selector.value = '';
  syncEntryPickerLabel(document.getElementById('pageSelector'));

  document.getElementById('editorTitle').textContent = `New: ${slug}`;
  document.getElementById('editorForm').innerHTML = '<p class="placeholder-text">Loading...</p>';
  document.getElementById('deleteEntryBtn').style.display = 'none'; // Can't delete unsaved entry
  updateSaveStatus('New - unsaved');

  try {
    // Get schema for this collection
    const schemaResponse = await fetch(collectionApiPath(collection));
    const schemaData = await readJson(schemaResponse);

    if (!schemaData.success) {
      throw new Error('Failed to load collection schema');
    }

    if (myLoad !== loadSeq) return; // superseded by a newer selection

    // Determine content type based on collection
    const contentType = schemaData.collection.type === 'data' ? 'data' : 'content';

    // Initialize currentData with empty content
    currentData = {
      data: {},
      body: '',
      type: contentType,
      schema: schemaData.collection.schema
    };

    // Render empty editor, bound to this new entry.
    renderEditorForNewEntry(schemaData.collection.schema, contentType, {
      collection, slug, locale: localeOf(collection),
    });

  } catch (error) {
    console.error('Failed to create new entry:', error);
    if (myLoad !== loadSeq) return;
    document.getElementById('editorForm').innerHTML = `
      <p class="text-red-500">Failed to initialize: ${escapeHtml(error.message)}</p>
    `;
  }
}

// Render editor for a new entry (with empty data)
function renderEditorForNewEntry(schema, contentType, ctx) {
  const editorForm = document.getElementById('editorForm');

  // Generate form from schema with empty data (but for the entry id, which
  // is the name chosen for the new entry)
  const formHtml = generateForm(schema, newEntryValues(schema, ctx.slug));

  // Every markdown entry gets a body editor, blocks or not: a page can have
  // both, and a body the editor does not show must never be saved as ''.
  // Compact when the schema has blocks (they usually carry the content).
  // Markup matches the edit view (wrapper + data-markdown) so the formatting
  // toolbar (setupFieldWidgets → enhanceMarkdownEditor) attaches here too.
  const hasBlocks = schema?.properties?.blocks;
  const bodyEditor = contentType === 'content' ? `
    <div class="form-group">
      <label for="markdown-body" class="form-label">Content (Markdown)</label>
      <div class="textarea-wrapper">
        <textarea
          id="markdown-body"
          data-content-field="body"
          rows="${hasBlocks ? 3 : 8}"
          class="form-input textarea-autogrow"
          placeholder="Enter markdown content..."
          data-markdown="true"
        ></textarea>
        <button type="button" class="textarea-expand-btn" data-expand-textarea title="Expand editor">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="15 3 21 3 21 9"></polyline>
            <polyline points="9 21 3 21 3 15"></polyline>
            <line x1="21" y1="3" x2="14" y2="10"></line>
            <line x1="3" y1="21" x2="10" y2="14"></line>
          </svg>
        </button>
      </div>
    </div>
  ` : '';

  editorForm.innerHTML = `
    <form id="contentForm">
      ${formHtml}
      ${bodyEditor}
    </form>
  `;

  // Setup form handlers, bound to a saver for this NEW entry.
  const form = document.getElementById('contentForm');
  installSaver(form, {
    form,
    collection: ctx.collection,
    slug: ctx.slug,
    locale: ctx.locale,
    type: contentType,
    schema,
    isNew: true,
  });
  collapseAllBlocks();
}

// Load an entry for editing
async function loadEntry(collection, slug, updateUrl = true) {
  // A queued autosave belongs to the form we're leaving — flush it before its
  // form is replaced, so it saves that entry rather than firing against this one.
  flushPendingSave();

  // Claim this load. A response that arrives after a newer load must not render.
  const myLoad = ++loadSeq;

  // Reset preview block selection when switching collections
  if (collection !== currentCollection) {
    selectedPreviewBlock = null;
  }

  currentCollection = collection;
  currentSlug = slug;
  isNewEntry = false; // Loading existing entry
  isVirtualPage = false; // Not a virtual page
  setLivePagePath(getCurrentPagePath());

  // Update URL without page reload
  if (updateUrl) {
    const newUrl = entryDashboardPath(collection, slug);
    history.pushState({ collection, slug }, '', newUrl);
  }

  // Update dropdown to match
  const selector = document.getElementById('pageSelector');
  selector.value = entryValue(collection, slug);
  syncEntryPickerLabel(document.getElementById('pageSelector'));

  // Fetch available locales for this entry (if i18n enabled)
  if (i18nConfig.enabled) {
    const locales = await loadEntryLocales(collection, slug);
    if (myLoad !== loadSeq) return; // superseded by a newer load
    entryLocales = locales;
    renderLocaleTabs();
  }

  // The load context threaded through the async render so a stale response bails.
  const ctx = { collection, slug, locale: localeOf(collection), myLoad };

  document.getElementById('editorTitle').textContent = `Editing: ${entryDisplayTitle(collection, slug)}${localeLabelOf(ctx.locale)}`;
  document.getElementById('editorForm').innerHTML = '<p class="placeholder-text">Loading...</p>';
  showDeleteButton(collection, slug);

  try {
    const response = await fetch(entryApiPath(collection, slug, ctx.locale));
    const data = await readJson(response);

    // A newer load started while this request was in flight — drop this result
    // rather than render entry A's data under entry B's identity.
    if (myLoad !== loadSeq) return;

    if (data.success) {
      currentData = data;
      await renderEditor(data, ctx);
      if (myLoad !== loadSeq) return; // renderEditor awaited a schema; recheck
      renderBlockSelector(); // Show block selector for component preview
      updatePreview();
    } else if (response.status === 404 && ctx.locale !== null) {
      // Entry doesn't exist for this locale - show empty form for new translation
      isNewEntry = true;
      await createTranslation(ctx);
    } else {
      // Anything else (e.g. a 404 for a non-existent entry) must not leave the
      // panel stuck on "Loading…" — say what happened.
      document.getElementById('editorTitle').textContent = 'Not found';
      document.getElementById('deleteEntryBtn').style.display = 'none';
      document.getElementById('editorForm').innerHTML =
        `<p class="placeholder-text">No entry found for <code>${escapeHtml(collection)}/${escapeHtml(slug)}</code>.</p>`;
    }
  } catch (error) {
    console.error('Failed to load entry:', error);
    if (myLoad !== loadSeq) return; // a newer load owns the panel now
    document.getElementById('editorForm').innerHTML = `
      <p class="text-red-500">Failed to load entry: ${escapeHtml(error.message)}</p>
    `;
  }
}

// ============================================
// Virtual Page Functions
// ============================================

/**
 * Load a virtual page (static .astro/.md/.mdx page from src/pages)
 * Shows a navigation hub instead of an editor form
 */
function loadVirtualPage(pageSlug) {
  // Leaving an entry: flush its pending save and invalidate any in-flight load,
  // so a late content/schema response can't repopulate this virtual-page view.
  flushPendingSave();
  ++loadSeq;

  const page = allStaticPages.find(p => p.slug === pageSlug);
  if (!page) {
    console.error('Virtual page not found:', pageSlug);
    return;
  }

  // Reset state
  currentCollection = null;
  currentSlug = null;
  currentData = null;
  isNewEntry = false;
  isVirtualPage = true;
  setLivePagePath(page.url);

  // Update URL
  const newUrl = virtualPageDashboardPath(pageSlug);
  history.pushState({ virtualPage: pageSlug }, '', newUrl);

  // Update UI
  document.getElementById('editorTitle').textContent = page.name;
  document.getElementById('deleteEntryBtn').style.display = 'none';
  document.getElementById('localeTabs').style.display = 'none';

  // Hide block selector
  const blockSelector = document.getElementById('previewBlockSelector');
  if (blockSelector) {
    blockSelector.style.display = 'none';
  }

  // Render virtual page panel
  renderVirtualPagePanel(page);

  // Update preview to show the page
  updateVirtualPagePreview(page);
}

/**
 * Render the virtual page info panel
 */
function renderVirtualPagePanel(page) {
  const editorForm = document.getElementById('editorForm');

  // Build collection links if any
  let collectionsHtml = '';
  if (page.collections && page.collections.length > 0) {
    const collectionLinks = page.collections.map(collectionName => {
      const collection = allCollections.find(c => c.name === collectionName);
      const label = collectionLabel(collectionName);
      if (collection?.uneditable) {
        return `<p class="virtual-page-no-collections">${escapeHtml(label)}: ${escapeHtml(collection.uneditable)}</p>`;
      }
      const entryCount = collection?.entries?.length || 0;

      return `
        <button type="button" class="collection-link" data-collection="${escapeHtml(collectionName)}">
          ${escapeHtml(label)}
          <span class="collection-link-count">${entryCount}</span>
        </button>
      `;
    }).join('');

    collectionsHtml = `
      <div class="virtual-page-collections">
        <h4>Uses Collections</h4>
        <div class="collection-links">
          ${collectionLinks}
        </div>
      </div>
    `;
  } else {
    collectionsHtml = `
      <div class="virtual-page-collections">
        <p class="virtual-page-no-collections">This page doesn't reference any content collections.</p>
      </div>
    `;
  }

  editorForm.innerHTML = `
    <div class="virtual-page-info">
      <p class="virtual-page-notice">
        This is a template page. For inline editing, see the <a href="https://github.com/cloudshipco/astroadmin/blob/main/docs/inline-editing.md" target="_blank" rel="noopener">conversion guide</a>.
      </p>
      <div class="virtual-page-details">
        <div class="virtual-page-detail">
          <span class="virtual-page-detail-label">File</span>
          <code>${escapeHtml(page.path)}</code>
        </div>
        <div class="virtual-page-detail">
          <span class="virtual-page-detail-label">URL</span>
          <code>${escapeHtml(page.url)}</code>
        </div>
      </div>
      ${collectionsHtml}
    </div>
  `;

  // Setup collection link click handlers
  editorForm.querySelectorAll('.collection-link').forEach(btn => {
    btn.addEventListener('click', () => {
      const collectionName = btn.dataset.collection;
      navigateToCollection(collectionName);
    });
  });
}

/**
 * Navigate to a collection (load first entry or show new entry form)
 */
function navigateToCollection(collectionName) {
  const collection = allCollections.find(c => c.name === collectionName);
  if (!collection || collection.uneditable) return;

  isVirtualPage = false;

  if (collection.entries && collection.entries.length > 0) {
    // Load first entry
    const firstEntry = collection.entries[0];
    document.getElementById('pageSelector').value = entryValue(collectionName, firstEntry);
    syncEntryPickerLabel(document.getElementById('pageSelector'));
    loadEntry(collectionName, firstEntry);
  } else {
    // No entries - start a new one
    startNewEntry(collectionName);
  }
}

/**
 * Update preview iframe for virtual page
 */
function updateVirtualPagePreview(page) {
  const iframe = document.getElementById('previewFrame');
  const placeholder = document.getElementById('previewPlaceholder');
  const previewControls = document.getElementById('previewControls');

  if (!previewUrl) {
    return;
  }

  // Build the preview URL
  const pageUrl = `${previewUrl}${page.url}`;

  // Show preview and controls
  iframe.style.display = 'block';
  placeholder.style.display = 'none';
  previewControls.style.display = 'flex';

  // Load the page in iframe
  iframe.classList.add('loading');

  const onLoad = () => {
    iframe.removeEventListener('load', onLoad);
    iframe.classList.remove('loading');
  };
  iframe.addEventListener('load', onLoad);

  const newUrl = withCacheBuster(pageUrl);
  if (iframe.contentWindow) {
    iframe.contentWindow.location.replace(newUrl);
  } else {
    iframe.src = newUrl;
  }
}

// Parse URL to get collection/slug
function getEntryFromUrl() {
  const path = window.location.pathname;

  // Check for virtual page URL pattern
  if (path.startsWith('/dashboard/__page__/')) {
    const virtualPage = virtualPageFromDashboardPath(path);
    return virtualPage === null ? null : { virtualPage };
  }

  return entryFromDashboardPath(path);
}

// Handle browser back/forward
window.addEventListener('popstate', (e) => {
  if (e.state?.virtualPage) {
    loadVirtualPage(e.state.virtualPage);
  } else if (e.state?.collection && e.state?.slug) {
    loadEntry(e.state.collection, e.state.slug, false);
  }
});

// Render editor for an entry. `ctx` identifies the load {collection, slug,
// locale, myLoad} so a schema fetch that finishes after a newer load is dropped
// instead of installing the wrong form/saver.
async function renderEditor(entryData, ctx) {
  const editorForm = document.getElementById('editorForm');

  // Get schema for this collection (from the load's collection, not a global
  // that a newer navigation may already have changed).
  const schemaResponse = await fetch(collectionApiPath(ctx.collection));
  const schemaData = await readJson(schemaResponse);
  if (ctx.myLoad !== loadSeq) return; // superseded during the schema fetch

  // No form can hold this entry, so there is none, and no saver: nothing
  // (Ctrl+S, autosave, leaving the page) can write over it.
  if (!formHoldsEntry(schemaData.collection.schema, entryData.data)) {
    editorForm.innerHTML = `
      <div class="form-group">
        <p>This entry cannot be edited here, because its content is not in a shape the form can show. Edit its file directly.</p>
        <textarea class="form-input" rows="12" readonly aria-label="The entry as stored">${textareaContent(JSON.stringify(entryData.data, null, 2))}</textarea>
      </div>
    `;
    return;
  }

  // Generate form from schema (title/description will be in an SEO block)
  const formHtml = generateForm(schemaData.collection.schema, entryData.data, ctx.slug);

  // Every markdown entry gets a body editor, blocks or not. Hiding it for a
  // schema with `blocks` used to save the body as '' and delete a page's prose.
  // It is compact only when the schema has blocks AND the body is empty.
  const hasBlocks = schemaData.collection.schema?.properties?.blocks;
  const bodyContent = entryData.body || '';
  const bodyLineCount = (bodyContent.match(/\n/g) || []).length + 1;
  const bodyCharRows = Math.ceil(bodyContent.length / 60);
  const minBodyRows = (hasBlocks && bodyContent.trim() === '') ? 3 : 8;
  const bodyRows = Math.max(minBodyRows, Math.min(20, Math.max(bodyLineCount, bodyCharRows)));
  const bodyEditor = entryData.type === 'content' ? `
    <div class="form-group">
      <label for="markdown-body" class="form-label">Content (Markdown)</label>
      <div class="textarea-wrapper">
        <textarea
          id="markdown-body"
          data-content-field="body"
          rows="${bodyRows}"
          class="form-input textarea-autogrow"
          placeholder="Enter markdown content..."
          data-markdown="true"
        ></textarea>
        <button type="button" class="textarea-expand-btn" data-expand-textarea title="Expand editor">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="15 3 21 3 21 9"></polyline>
            <polyline points="9 21 3 21 3 15"></polyline>
            <line x1="21" y1="3" x2="14" y2="10"></line>
            <line x1="3" y1="21" x2="10" y2="14"></line>
          </svg>
        </button>
      </div>
    </div>
  ` : '';

  editorForm.innerHTML = `
    <form id="contentForm">
      ${formHtml}
      ${bodyEditor}
    </form>
  `;
  // The body goes in as the textarea's value, not as markup: the HTML parser
  // drops a newline straight after <textarea>, so a body that starts with a
  // blank line (the usual gap after frontmatter) lost it on every save, and
  // markup would also need escaping (`&lt;` decodes, `</textarea>` ends it).
  const bodyTextarea = editorForm.querySelector('#markdown-body');
  if (bodyTextarea) bodyTextarea.value = bodyContent;

  // Setup form handlers for dynamic fields (blocks, arrays), bound to a saver
  // that always writes THIS form to THIS entry.
  const form = document.getElementById('contentForm');
  installSaver(form, {
    form,
    collection: ctx.collection,
    slug: ctx.slug,
    locale: ctx.locale,
    type: entryData.type,
    schema: schemaData.collection.schema,
    isNew: false,
  });
  // Every save rebuilds the entry from this form, so bind it to the entry it
  // was rendered from: a field the editor leaves alone saves its stored value
  // (a null, a {collection, id} reference, a datetime's offset), not what its
  // control reads back as. After the widgets are set up, before any edit.
  bindOriginalValues(form, entryData.data);
  showEntryProblems(form, entryData.validation, schemaData.collection.schema);

  // Collapse all blocks by default
  collapseAllBlocks();

  // Setup block focus handler (click to scroll in preview)
  setupBlockFocus();

  // Image, gallery, colour, textarea and reference widgets all come from
  // setupFormHandlers, which applies them to every container that holds fields.
}

/**
 * Setup reference picker event handlers
 */
function setupReferencePickers(form, onChangeCallback) {
  // Load preview data for all reference items on the page
  loadReferenceItemPreviews(form);

  form.addEventListener('click', (e) => {
    // Add reference item button
    if (e.target.matches('.add-reference-item')) {
      const referenceField = e.target.closest('.reference-field');
      const collectionName = e.target.dataset.collection;
      const fieldPath = e.target.dataset.field;

      // Get currently selected IDs to exclude from picker
      const existingItems = referenceField.querySelectorAll('.reference-card');
      const excludeIds = Array.from(existingItems).map(item => item.dataset.id);

      openReferencePicker(collectionName, (selectedId, selectedData) => {
        if (referenceField.hasAttribute('data-reference-single')) {
          setSingleReference(referenceField, selectedId, selectedData);
        } else {
          addReferenceItem(referenceField, fieldPath, selectedId, selectedData);
        }
        if (onChangeCallback) onChangeCallback();
      }, excludeIds);
      return;
    }

    // Click on existing reference item to change it
    if (e.target.closest('.edit-reference-item')) {
      const item = e.target.closest('.reference-card');
      const referenceField = e.target.closest('.reference-field');
      const collectionName = referenceField.dataset.collection;
      const fieldPath = referenceField.dataset.field;
      const currentId = item.dataset.id;

      // Get all OTHER selected IDs to exclude (not the current one being edited)
      const existingItems = referenceField.querySelectorAll('.reference-card');
      const excludeIds = Array.from(existingItems)
        .map(i => i.dataset.id)
        .filter(id => id !== currentId);

      openReferencePicker(collectionName, (selectedId, selectedData) => {
        // Replace the current item
        if (referenceField.hasAttribute('data-reference-single')) {
          setSingleReference(referenceField, selectedId, selectedData);
        } else {
          replaceReferenceItem(item, fieldPath, selectedId, selectedData);
        }
        if (onChangeCallback) onChangeCallback();
      }, excludeIds);
      return;
    }

    // Edit the referenced item (navigate to it)
    if (e.target.closest('.open-reference-editor')) {
      const item = e.target.closest('.reference-card');
      const referenceField = e.target.closest('.reference-field');
      const collectionName = referenceField.dataset.collection;
      const itemId = item.dataset.id;

      // Navigate to edit the referenced item
      loadEntry(collectionName, itemId);
      return;
    }

    // Remove reference item button
    if (e.target.closest('.remove-reference-item')) {
      const item = e.target.closest('.reference-card');
      const referenceField = e.target.closest('.reference-field');
      if (referenceField.hasAttribute('data-reference-single')) {
        setSingleReference(referenceField, '');
        if (onChangeCallback) onChangeCallback();
        return;
      }
      item.remove();
      reindexReferenceItems(referenceField);

      // Show empty message if no items left
      const items = referenceField.querySelectorAll('.reference-card');
      if (items.length === 0) {
        const itemsContainer = referenceField.querySelector('.reference-cards');
        itemsContainer.innerHTML = REFERENCE_EMPTY_HTML;
      }

      if (onChangeCallback) onChangeCallback();
      return;
    }
  });
}

/**
 * Load preview data for all reference items
 */
async function loadReferenceItemPreviews(form) {
  const referenceFields = form.querySelectorAll('.reference-field');

  for (const field of referenceFields) {
    await loadReferenceFieldPreviews(field);
  }
}

/**
 * Load preview data for a single reference field
 */
async function loadReferenceFieldPreviews(field) {
  const collectionName = field.dataset.collection;
  if (!collectionName) return;

  try {
    const response = await fetch(collectionApiPath(collectionName, '/entries?preview=true'));
    const data = await readJson(response);

    if (data.success && data.entries) {
      // Create a lookup map
      const entriesMap = {};
      for (const entry of data.entries) {
        entriesMap[entry.slug] = entry;
      }

      // Update all preview elements in this field
      const items = field.querySelectorAll('.reference-card');
      for (const item of items) {
        const itemId = item.dataset.id;
        const entry = entriesMap[itemId];

        const titleEl = item.querySelector('.reference-card-title');
        const previewEl = item.querySelector('.reference-card-preview');

        if (entry) {
          if (titleEl) titleEl.textContent = entry.title || itemId;
          if (previewEl) previewEl.textContent = entry.preview || '';
        } else {
          if (previewEl) previewEl.textContent = '';
        }
      }
    }
  } catch (error) {
    console.error(`Failed to load previews for ${collectionName}:`, error);
  }
}

/**
 * A card element built from the renderer's own card markup.
 */
function referenceCardElement(itemId, options) {
  const template = document.createElement('template');
  template.innerHTML = referenceCardHtml(itemId, options).trim();
  return template.content.firstElementChild;
}

/**
 * Add a reference item to a list field
 */
function addReferenceItem(referenceField, fieldPath, itemId, itemData = null) {
  const itemsContainer = referenceField.querySelector('.reference-cards');

  // Remove empty message if present
  const emptyMsg = itemsContainer.querySelector('.reference-empty');
  if (emptyMsg) emptyMsg.remove();

  const index = itemsContainer.querySelectorAll('.reference-card').length;
  itemsContainer.appendChild(referenceCardElement(itemId, {
    index,
    fullPath: fieldPath,
    title: itemData?.title || itemId,
    preview: itemData?.preview || '',
  }));
}

/**
 * Set (or, with an empty id, clear) a single reference: its one hidden input
 * holds the id, and its card and Choose button follow it.
 */
function setSingleReference(referenceField, itemId, itemData = null) {
  setReferenceInputValue(referenceField.querySelector('[data-reference-value]'), itemId);
  const itemsContainer = referenceField.querySelector('.reference-cards');
  itemsContainer.innerHTML = itemId ? '' : REFERENCE_EMPTY_HTML;
  if (itemId) {
    itemsContainer.appendChild(referenceCardElement(itemId, {
      fullPath: referenceField.dataset.field,
      single: true,
      title: itemData?.title || itemId,
      preview: itemData?.preview || '',
    }));
  }
  referenceField.querySelector('.add-reference-item')?.classList.toggle('hidden', Boolean(itemId));
}

/**
 * Replace a reference item with a new selection
 */
function replaceReferenceItem(item, fieldPath, newId, itemData = null) {
  const title = itemData?.title || newId;
  const preview = itemData?.preview || '';

  // Update the item
  item.dataset.id = newId;

  setReferenceInputValue(item.querySelector('input[type="hidden"]'), newId);

  const titleEl = item.querySelector('.reference-card-title');
  if (titleEl) titleEl.textContent = title;

  const previewEl = item.querySelector('.reference-card-preview');
  if (previewEl) previewEl.textContent = preview;
}

/**
 * Reindex reference items after removal
 */
function reindexReferenceItems(referenceField) {
  reindexItems(referenceField.querySelectorAll('.reference-card'), referenceField.dataset.field);
}

// Collapse all blocks by default
function collapseAllBlocks() {
  collapseBlocks(document);
}

// Setup block focus - clicking a block header scrolls to it in the preview
function setupBlockFocus() {
  const blocksList = document.querySelector('.blocks-list');
  if (!blocksList) {
    console.log('[AstroAdmin] No .blocks-list found for focus handler');
    return;
  }

  blocksList.addEventListener('click', (e) => {
    // Only trigger on header clicks (not on form fields inside the block)
    const header = e.target.closest('.block-header');
    if (!header) return;

    const blockItem = e.target.closest('.block-item');
    if (!blockItem) return;

    const index = blockItem.dataset.index;
    const blockType = blockItem.dataset.type;

    // Don't focus SEO blocks (they're not rendered)
    if (blockType === 'seo') return;

    // Send message to iframe to focus this block/element
    const iframe = document.getElementById('previewFrame');
    if (iframe?.contentWindow) {
      console.log('[AstroAdmin] Focusing block:', { index, blockType });
      iframe.contentWindow.postMessage({
        type: 'focusBlock',
        index: parseInt(index),
        blockType: blockType
      }, '*');
    }
  });
}

// Debounce helper
function debounce(func, wait) {
  let timeout = null;
  let lastArgs = null;
  const debounced = function (...args) {
    lastArgs = args;
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      timeout = null;
      const args2 = lastArgs;
      lastArgs = null;
      func(...args2);
    }, wait);
  };
  // Is a call queued but not yet fired?
  debounced.pending = () => timeout !== null;
  // Drop a queued call without running it.
  debounced.cancel = () => {
    clearTimeout(timeout);
    timeout = null;
    lastArgs = null;
  };
  return debounced;
}

// Every save this page sends is numbered (`saveOrder`), and the server writes a
// save only if this page has not already had a newer one written to the same
// file (server/utils/save-order.js). Saves that cannot wait for each other (one
// sent as the page goes away, one already in flight) so land in the order they
// were taken, whichever arrives first. getRandomValues, not randomUUID: it
// works on a plain-HTTP origin too.
const SAVE_CLIENT = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
let saveCount = 0;

// Browsers refuse a keepalive request once the bodies of the page's keepalive
// requests in flight, counted together, would pass 64 KiB. A browser without
// keepalive (Firefox before 133) cancels every save on unload: none fit.
const KEEPALIVE_QUOTA = new Request('/', { keepalive: true }).keepalive === true ? 64 * 1024 : 0;
let keepaliveBytesInFlight = 0;
// Saves in flight in an ordinary request, which a closing page may cancel.
let cancellableSavesInFlight = 0;
// Every save POST of the page until it is answered (logout waits for them).
const savePostsInFlight = new Set();

/**
 * POST a save. With keepalive while the page's keepalive quota has room for it,
 * so the request outlives the page (#103); else an ordinary request, counted
 * in `cancellableSavesInFlight` until it is answered. A keepalive request the
 * browser refuses anyway is sent again the ordinary way: the save order makes
 * a repeat harmless.
 * @returns {Promise<Response>}
 */
function postSave(url, body) {
  const bytes = new Blob([body]).size;
  const send = (keepalive) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    keepalive,
  });
  const sendOrdinary = () => {
    cancellableSavesInFlight++;
    return send(false).finally(() => { cancellableSavesInFlight--; });
  };
  let request;
  if (keepaliveBytesInFlight + bytes > KEEPALIVE_QUOTA) {
    request = sendOrdinary();
  } else {
    keepaliveBytesInFlight += bytes;
    const attempt = send(true);
    const release = () => { keepaliveBytesInFlight -= bytes; };
    attempt.then(release, release);
    request = attempt.catch(sendOrdinary);
  }
  const answered = request.then(() => {}, () => {}).finally(() => savePostsInFlight.delete(answered));
  savePostsInFlight.add(answered);
  return request;
}

// Send a saver's unsent edit now (a debounced autosave, a save queued behind
// the one in flight, or one still waiting on its preview fetch), in place of
// waiting for it.
function sendUnsentEdit(saver, debouncedSave) {
  if (!saver) return;
  if (!(debouncedSave && debouncedSave.pending()) && !saver.hasUnsentEdits()) return;
  if (debouncedSave) debouncedSave.cancel();
  saver.sendNow();
}

// The page is going away (#103): send the on-screen form's unsent edit, which
// postSave sends with keepalive when it fits. Returns false while a save is in
// flight in a request a closing page may cancel.
function sendUnsavedEditOnLeave() {
  sendUnsentEdit(activeSaver, activeDebouncedSave);
  return cancellableSavesInFlight === 0;
}

// beforeunload comes first on a reload or close: while a save is in a request
// a closing page may cancel (too big for keepalive), the browser is asked to
// confirm leaving, which gives it time. pagehide covers navigations that skip
// beforeunload, and a hidden tab (often the last event a phone delivers before
// discarding a page) sends the edit too; neither can ask.
function installLeaveHandlers() {
  window.addEventListener('beforeunload', (event) => {
    if (sendUnsavedEditOnLeave()) return;
    event.preventDefault();
    event.returnValue = '';
  });
  window.addEventListener('pagehide', () => { sendUnsavedEditOnLeave(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') sendUnsavedEditOnLeave();
  });
}

// Send the on-screen form's unsent edit before its form is replaced, then
// abandon that saver so nothing (reorder, Cmd+S) can fire it against the new
// form. An already-in-flight save keeps running against its own bound target.
function flushPendingSave() {
  const saver = activeSaver;
  const deb = activeDebouncedSave;
  activeSaver = null;
  activeDebouncedSave = null;
  // Send while the saver is still enabled, THEN disable it so the old form's
  // listeners can't queue another save against the new entry. Sent at once
  // (no preview fetch first): the page may be closed straight after.
  sendUnsentEdit(saver, deb);
  if (saver) saver.disable();
}

// Setup auto-save on form changes
function setupAutoSave(form, saver, debouncedSave) {
  // Show loading overlay early (500ms) for immediate visual feedback
  const showLoadingEarly = debounce(() => {
    const iframe = document.getElementById('previewFrame');
    if (iframe) {
      iframe.classList.add('loading');
    }
  }, 500);

  form.addEventListener('input', () => {
    showLoadingEarly();
    debouncedSave();
  });

  // Immediate save for structural changes (reordering cards). Cancel the pending
  // debounce first so this doesn't stack a second save behind the reorder — the
  // saver coalesces, so only the latest form state is written.
  form.addEventListener('cards-reordered', () => {
    debouncedSave.cancel();
    saver(true);
  });
}

// Update save status indicator
function updateSaveStatus(message) {
  const status = document.getElementById('saveStatus');
  status.textContent = message;

  if (message === 'Saved') {
    setTimeout(() => {
      status.textContent = '';
    }, 2000);
  }
}

// Save content
/**
 * Build a save function bound to ONE form and an immutable target
 * `{form, collection, slug, locale, type, isNew}`. It always reads from its own
 * form and POSTs to its own entry — never the globals — so a flush during
 * navigation saves the entry being left, not the one arrived at. Saves are
 * serialized per target and coalesced (one trailing save). A save sent at once
 * (`sendNow`: the page or the form is being left) does not wait for the one in
 * flight; the server's save order (`saveOrder`) keeps the newer snapshot.
 * UI side effects tied to the on-screen entry are gated on `isTargetCurrent()`.
 */
function makeSaver(target) {
  const isTargetCurrent = () =>
    currentCollection === target.collection &&
    currentSlug === target.slug &&
    localeOf(currentCollection) === target.locale;

  const entryApiUrl = () => entryApiPath(target.collection, target.slug, target.locale);

  // A save has its snapshot and has not POSTed yet (it waits on the preview).
  let awaitingPost = false;
  // Every POST of this saver until it is answered, for whenIdle.
  const postsInFlight = new Set();

  // One save is one numbered snapshot of the form. The body is read with the
  // fields; no body editor on the form means no `body` key, and the API then
  // keeps the stored body.
  const takeSnapshot = () => {
    const formData = extractFormData(target.form, target.schema);
    const payload = savePayload(target.form, formData, target.type);
    payload.saveOrder = { client: SAVE_CLIENT, number: ++saveCount };
    return { formData, body: JSON.stringify(payload) };
  };

  // `now`: POST before any await, so the request starts inside the page's
  // leave event, with no preview fetch first.
  const runOnce = async (silent, { now = false } = {}) => {
    const { formData, body } = takeSnapshot();
    const current = isTargetCurrent();

    if (current) updateSaveStatus('Saving...');

    // Preview change-detection only matters if this entry is on screen.
    let originalHash = null;
    if (!now) {
      awaitingPost = true;
      const previewPageUrl = current ? getPreviewPageUrl() : null;
      if (previewPageUrl) {
        try {
          const res = await fetch(withCacheBuster(previewPageUrl), { cache: 'no-store' });
          originalHash = quickHash(await res.text());
        } catch { /* proceed without hash */ }
      }
    }

    try {
      if (!now) awaitingPost = false;
      const request = postSave(entryApiUrl(), body);
      const answered = request.then(() => {}, () => {}).finally(() => postsInFlight.delete(answered));
      postsInFlight.add(answered);
      const response = await request;
      const result = await readJson(response);

      if (!result.success) {
        if (isTargetCurrent()) {
          updateSaveStatus('Error');
          // A refusal (409) says why, and no retry will change it.
          if (response.status === 409) showNotification(result.message, 'error');
          else if (!silent) showNotification('Failed to save: ' + result.error, 'error');
        }
        if (!(now && retryAfterSendNow())) reportOffScreenFailure();
        return;
      }
      // A newer snapshot of this page was written first; that save does the rest.
      if (result.superseded) return;

      if (isTargetCurrent()) {
        const needsFixing = result.validation?.status === 'invalid';
        // Not 'Saved', so it stays up rather than fading after two seconds.
        updateSaveStatus(needsFixing ? 'Saved, needs fixing' : 'Saved');
        showEntryProblems(target.form, result.validation, target.schema);
        if (!silent) showNotification('Changes saved!', 'success');
      }

      // Keep the cached display title in step with the saved data — entry-scoped
      // and safe to run whether or not this entry is still on screen.
      updateEntryTitleCache(target.collection, target.slug, formData);

      if (target.isNew) {
        target.isNew = false; // subsequent saves of this target are edits
        if (isTargetCurrent()) isNewEntry = false;
        // Refresh the picker so it includes the new entry (populatePageSelector
        // preserves the current selection, so this is safe off-screen too).
        await loadPages();
        if (isTargetCurrent()) {
          document.getElementById('editorTitle').textContent =
            `Editing: ${entryDisplayTitle(target.collection, target.slug)}${localeLabelOf(target.locale)}`;
          // Saved, so it can be deleted (hidden while it was unsaved).
          showDeleteButton(target.collection, target.slug);
          document.getElementById('pageSelector').value = entryValue(target.collection, target.slug);
          syncEntryPickerLabel(document.getElementById('pageSelector'));
          if (target.locale !== null) {
            const locales = await loadEntryLocales(target.collection, target.slug);
            if (isTargetCurrent()) { entryLocales = locales; renderLocaleTabs(); }
          }
        }
      } else if (isTargetCurrent()) {
        // Reflect any title change in the header + picker button.
        document.getElementById('editorTitle').textContent =
          `Editing: ${entryDisplayTitle(target.collection, target.slug)}${localeLabelOf(target.locale)}`;
        syncEntryPickerLabel(document.getElementById('pageSelector'));
      }

      updateChangesBadge();

      // Preview refresh only if this entry is still on screen; otherwise a newer
      // load already drove the preview to the right page.
      if (isTargetCurrent()) {
        if (originalHash) await waitForContentChange(originalHash);
        // WORKAROUND: Astro/Vite HMR needs a beat after the change is detected.
        // See https://github.com/withastro/astro/issues/13138
        await new Promise((r) => setTimeout(r, 2000));
        if (isTargetCurrent()) updatePreview();
      }
    } catch (error) {
      console.error('Save failed:', error);
      if (isTargetCurrent()) {
        updateSaveStatus('Error');
        // An autosave is silent, but a rate limit is worth knowing about.
        const rateLimited = error instanceof ApiResponseError && error.rateLimited;
        if (!silent || rateLimited) showNotification(failureText('Failed to save changes', error), 'error');
      }
      if (!(now && retryAfterSendNow())) reportOffScreenFailure();
    }
  };
  // A save sent at once failed and the page lived on: it took the place of any
  // queued save, so save the form again, the ordinary way while the form is on
  // screen, else once more at once (its saver was disabled when the editor
  // moved to another entry). Returns whether it retried.
  let retriedAfterSendNow = false;
  const retryAfterSendNow = () => {
    if (!disabled) { saver(true); return true; }
    if (retriedAfterSendNow) return false;
    retriedAfterSendNow = true;
    runOnce(true, { now: true });
    return true;
  };
  // A save of an entry no longer on screen failed for good: nothing shows its
  // status, so say so.
  const reportOffScreenFailure = () => {
    if (isTargetCurrent()) return;
    showNotification(`Your last change to "${entryDisplayTitle(target.collection, target.slug)}" could not be saved.`, 'error');
  };

  // Serialize + coalesce: while a save runs, a further request sets `again` so
  // exactly one more save runs afterward with the latest form state. Once
  // disabled (the form is being left/deleted), the saver is inert — this closes
  // the window where the leaving form's own input/reorder listeners, which still
  // reference this saver, could queue a POST after navigation or a DELETE.
  let inFlight = null;
  let again = false;
  let disabled = false;
  const saver = (silent = true) => {
    if (disabled) return Promise.resolve();
    if (inFlight) { again = true; return inFlight; }
    inFlight = (async () => {
      // Drain `again` unconditionally: once disabled, no new call can set it
      // (they no-op above), so this only replays edits queued BEFORE disable —
      // e.g. the final flush-on-navigate must not be dropped.
      do { again = false; await runOnce(silent); } while (again);
    })().finally(() => { inFlight = null; });
    return inFlight;
  };
  // Resolves once no save is in flight and every POST is answered (one sent at
  // once included) — used before a destructive op (delete).
  saver.whenIdle = () => Promise.all([inFlight, ...postsInFlight]);
  // Make the saver inert for good (future calls no-op; an in-flight save still
  // finishes its current run against its own bound target).
  saver.disable = () => { disabled = true; };
  // Has an edit not yet been POSTed? A trailing save queued behind the one in
  // flight, or a save still waiting (on the preview) to send its POST.
  saver.hasUnsentEdits = () => again || awaitingPost;
  // POST the form as it is now, at once (the page or the form is being left).
  // It takes the place of any queued save; one still waiting on its preview
  // still POSTs, and the server drops it as older.
  saver.sendNow = () => {
    if (disabled) return;
    again = false;
    awaitingPost = false;
    runOnce(true, { now: true });
  };
  return saver;
}

/**
 * Wire a freshly rendered form to a bound saver: input debounces a save,
 * reordering coalesces one immediate save, and the form's pending edit can be
 * flushed on navigation. Sets the module-level active saver/debounce.
 */
function installSaver(form, target) {
  const saver = makeSaver(target);
  const debouncedSave = debounce(() => saver(true), 1000);
  activeSaver = saver;
  activeDebouncedSave = debouncedSave;
  setupFormHandlers(form, debouncedSave);
  setupAutoSave(form, saver, debouncedSave);
  return { saver, debouncedSave };
}

// Store scroll position (received from iframe via postMessage)
let lastPreviewScrollY = 0;

// Simple hash function for change detection
function quickHash(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i);
    hash |= 0;
  }
  return hash.toString(36);
}

// Escape a string for literal use inside a RegExp (the fixed parts of a preview
// route like "/blog/" around its {slug} placeholder).
function escapeRegExp(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The origin of the preview iframe (e.g. "http://localhost:4321"), used to
// authenticate postMessages from it. Null if previewUrl isn't set/parseable.
function previewOrigin() {
  try {
    return previewUrl ? new URL(previewUrl, location.href).origin : null;
  } catch {
    return null;
  }
}

// Get current preview page URL
function getPreviewPageUrl() {
  if (!previewUrl) return null;

  const localePrefix = localePrefixOf(localeOf(currentCollection));

  // Pages collection uses direct URL preview
  if (currentCollection === 'pages') {
    if (currentSlug === 'home') {
      return `${previewUrl}${localePrefix || '/'}`;
    }
    return `${previewUrl}${localePrefix}/${currentSlug}`;
  }

  // Check if collection has a preview route (auto-detected or user-configured)
  const collection = allCollections.find(c => c.name === currentCollection);

  if (collection?.previewRoute) {
    // Replace {slug} placeholder with actual slug
    const routePath = collection.previewRoute.replace('{slug}', currentSlug);
    return `${previewUrl}${localePrefix}${routePath}`;
  }

  // Fall back to component preview if available (usedByBlocks)
  const usedByBlocks = collection?.usedByBlocks || [];

  if (usedByBlocks.length > 0) {
    // Use selected block or default to first one. The path names the block
    // field that carries the entry, and whether it holds one entry or a list
    // (componentPreviewPath, integration/preview-route.astro).
    const block = usedByBlocks.find((b) => b.type === selectedPreviewBlock) || usedByBlocks[0];
    return `${previewUrl}${componentPreviewPath(block, currentCollection, currentSlug)}`;
  }

  // No preview available for this collection
  return null;
}

// Wait for content to actually change before refreshing preview
// Polls until HTML hash changes or timeout (2.5s)
async function waitForContentChange(originalHash, maxWaitMs = 2500) {
  const pageUrl = getPreviewPageUrl();
  if (!pageUrl || !originalHash) return { changed: false, waited: 0 };

  const startTime = Date.now();
  let pollDelay = 150;

  while (Date.now() - startTime < maxWaitMs) {
    await new Promise(r => setTimeout(r, pollDelay));

    try {
      const response = await fetch(withCacheBuster(pageUrl), {
        cache: 'no-store'
      });
      const html = await response.text();
      const newHash = quickHash(html);

      if (newHash !== originalHash) {
        console.log(`[Preview] Content changed after ${Date.now() - startTime}ms`);
        return { changed: true, waited: Date.now() - startTime };
      }
    } catch (err) { /* keep polling */ }

    pollDelay = Math.min(pollDelay * 1.3, 400); // gentle exponential backoff
  }

  console.log('[Preview] Timeout waiting for content change, refreshing anyway');
  return { changed: false, waited: maxWaitMs };
}

// Listen for messages from preview iframe
window.addEventListener('message', (event) => {
  // Only trust messages from the preview iframe showing OUR preview origin.
  // `event.source` (set by the browser to the real sender) stops an unrelated
  // window forging a pageNavigation; the origin check stops a page the iframe
  // was navigated to on a DIFFERENT origin from doing the same, since the
  // iframe's WindowProxy identity is stable across such navigations.
  const previewFrame = document.getElementById('previewFrame');
  if (!previewFrame || event.source !== previewFrame.contentWindow) return;
  if (previewOrigin() && event.origin !== previewOrigin()) return;

  if (event.data?.type === 'scrollPosition') {
    lastPreviewScrollY = event.data.scrollY;
  }

  // Click-to-edit: an element tagged data-aa-field was clicked in the preview →
  // focus, scroll to and briefly highlight its editor control.
  if (event.data?.type === 'fieldFocus') {
    focusEditorField(event.data.field);
    return;
  }

  // Handle page navigation in preview - sync admin to show that page
  if (event.data?.type === 'pageNavigation') {
    // A malformed message without a string pathname would throw below.
    if (typeof event.data.pathname !== 'string') return;
    // The iframe reports its full pathname, preview base included; everything
    // below works in site-relative paths (the live link adds publicUrl's base).
    const pathname = previewPathToSitePath(previewUrl, event.data.pathname);
    if (pathname === null) return; // outside the preview's base: not a site page

    // Ignore component-preview URLs - these are for non-page collections
    if (pathname.startsWith('/component-preview/')) {
      return;
    }

    // The preview is now showing this route, whether or not it resolves to an
    // entry below; the live link follows it (as the preview reported it, so a
    // site with trailing-slash URLs keeps them).
    setLivePagePath(pathname);

    // Resolve the previewed route to an editor target. A route can be BOTH a
    // rendered `.astro` file (read-only "site page") and an editable pages
    // entry — prefer the editable entry.
    //   1. an editable `pages` entry at /<slug>  -> load it
    //   2. otherwise a discovered route (blog/faq index, etc.) -> read-only view
    //   3. otherwise leave the sidebar as-is (never fire a load that 404s and
    //      hangs the panel on "Loading…").
    const norm = pathname.replace(/\/+$/, '') || '/';

    // Ignore the echo of our OWN preview update. Loading any entry points the
    // preview at that entry's route, which fires a pageNavigation back here; if
    // that route also happens to be an editable `pages` entry (e.g. an faqs
    // entry previews at /faq, which is also the pages/faq entry), resolving it
    // below would yank the editor off the entry the user just picked. The
    // current entry's own preview path is never a user navigation. Only compare
    // when the current entry HAS a real page path — a component-only collection
    // returns null, which must not be coerced to '/' (that would swallow a
    // genuine Home navigation).
    const currentPath = getCurrentPagePath();
    if (currentPath !== null && norm === ((currentPath.replace(/\/+$/, '')) || '/')) return;

    const target = resolvePreviewTarget(norm, allPages, allCollections, collectionOrder);
    if (target && !(currentCollection === target.collection && currentSlug === target.slug)) {
      loadEntry(target.collection, target.slug, true);
    }
    if (target) return;
    // Unresolved (a route with no matching content entry) — leave the editor
    // as it is rather than opening a read-only view.
  }
});

/**
 * Click-to-edit (preview → editor): focus, scroll to and briefly flash the
 * editor control for `field`, expanding a collapsed block if it lives in one.
 */
function focusEditorField(field) {
  if (typeof field !== 'string' || !field) return;
  const form = document.getElementById('contentForm');
  if (!form) return;
  // Match a named control, or the markdown body textarea (which has no form
  // name — see makeSaver — so it's found via data-content-field instead).
  const esc = CSS.escape(field);
  // A field fixed for this entry has no control, only its value to show.
  const el = form.querySelector(`[name="${esc}"], [data-content-field="${esc}"], [data-readonly-field="${esc}"]`);
  if (!el) return;
  // Widgets whose named control is a hidden input (the image picker, array
  // data, a block's type) have no box to scroll to and cannot take focus;
  // goToField scrolls to the visible group instead, or from the preview side
  // clicking the image reads as "does nothing".
  goToField(el);
  flashFieldGroup(el.closest('.form-group') || el);
}

// Briefly flash a field group. Tracks one timer + the ORIGINAL inline style per
// element, so re-clicking within the flash window resets the timer without ever
// snapshotting (and then restoring) the flash colour itself.
const flashState = new WeakMap();
function flashFieldGroup(group) {
  let state = flashState.get(group);
  if (state) {
    clearTimeout(state.timer);
  } else {
    state = { prevShadow: group.style.boxShadow, prevTransition: group.style.transition };
    flashState.set(group, state);
  }
  group.style.transition = 'box-shadow .15s';
  group.style.boxShadow = '0 0 0 2px #3b82f6';
  state.timer = setTimeout(() => {
    group.style.boxShadow = state.prevShadow;
    group.style.transition = state.prevTransition;
    flashState.delete(group);
  }, 1200);
}

// Click-to-edit (editor → preview): clicking a field in the editor highlights
// its element in the preview (no-op if the site hasn't tagged that element).
document.addEventListener('click', (event) => {
  const form = document.getElementById('contentForm');
  if (!form || !form.contains(event.target)) return;
  // Match a named control OR the markdown body (which has data-content-field, not
  // a form name — see makeSaver), so clicking the body control also highlights.
  const sel = '[name], [data-content-field]';
  const control = event.target.closest(sel) || event.target.closest('.form-group')?.querySelector(sel);
  const field = control?.getAttribute('name') || control?.getAttribute('data-content-field');
  if (!field) return;
  const iframe = document.getElementById('previewFrame');
  iframe?.contentWindow?.postMessage({ type: 'highlightField', field }, previewOrigin() || '*');
});

// Update preview
async function updatePreview() {
  const iframe = document.getElementById('previewFrame');
  const placeholder = document.getElementById('previewPlaceholder');
  const previewControls = document.getElementById('previewControls');

  const pageUrl = getPreviewPageUrl();
  if (!pageUrl) {
    // No route to preview this collection at — say so instead of leaving a
    // blank pane (routeless collections on e.g. single-page sites hit this
    // until `preview.routes` maps them somewhere).
    iframe.style.display = 'none';
    previewControls.style.display = 'none';
    placeholder.style.display = 'flex';
    placeholder.innerHTML = `
      <div class="preview-placeholder-message">
        <p>No preview route for the <code>${escapeHtml(currentCollection ?? '')}</code> collection.</p>
        <p class="preview-placeholder-hint">
          If this content appears on an existing page, map it there in
          <code>astroadmin.config.js</code> — e.g.
          <code>preview: { routes: { ${escapeHtml(currentCollection ?? 'collection')}: '/' } }</code>.
        </p>
      </div>
    `;
    return;
  }

  // Show preview and controls
  iframe.style.display = 'block';
  placeholder.style.display = 'none';
  previewControls.style.display = 'flex';

  // Save current scroll position before reload
  const scrollToRestore = lastPreviewScrollY;

  // Add loading state for subtle visual feedback
  iframe.classList.add('loading');

  // Force iframe reload
  const newUrl = withCacheBuster(pageUrl);

  // Listen for load to restore scroll position
  let loadHandled = false;
  const onLoad = () => {
    if (loadHandled) return;
    loadHandled = true;
    iframe.removeEventListener('load', onLoad);
    // Remove loading state
    iframe.classList.remove('loading');
    // Wait a frame for content to render, then tell iframe to restore scroll
    requestAnimationFrame(() => {
      if (iframe.contentWindow && scrollToRestore > 0) {
        iframe.contentWindow.postMessage({
          type: 'restoreScroll',
          scrollY: scrollToRestore
        }, '*');
      }
    });
  };
  iframe.addEventListener('load', onLoad);

  // Safety timeout: remove loading class after 10s if load event doesn't fire
  setTimeout(() => {
    if (!loadHandled) {
      loadHandled = true;
      iframe.removeEventListener('load', onLoad);
      iframe.classList.remove('loading');
      console.warn('Preview load timeout - removed loading state');
    }
  }, 10000);

  if (iframe.contentWindow) {
    iframe.contentWindow.location.replace(newUrl);
  } else {
    iframe.src = newUrl;
  }

  console.log('Preview updated:', newUrl);
}

// Refresh preview manually
document.getElementById('refreshPreview')?.addEventListener('click', () => {
  updatePreview();
});

// Viewport size selector
document.getElementById('viewportSelector')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.viewport-btn');
  if (!btn) return;

  // Update active state
  document.querySelectorAll('.viewport-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');

  // Resize scaler (which contains iframe)
  const width = btn.dataset.width;
  const scaler = document.getElementById('previewScaler');
  const wrapper = document.getElementById('previewWrapper');

  if (width === '100%') {
    scaler.style.width = '100%';
    scaler.style.maxWidth = 'none';
    wrapper.style.padding = '0';
  } else {
    scaler.style.width = width;
    scaler.style.maxWidth = width;
    wrapper.style.padding = '16px';
  }
});

// Show notification
function showNotification(message, type = 'info') {
  const notification = document.createElement('div');
  notification.className = `notification notification-${type}`;
  notification.textContent = message;

  document.body.appendChild(notification);

  // An error says what went wrong and often what to do: as long as a
  // publish warning (showPublishOutcome), not the 3 s an "all saved" gets.
  setTimeout(() => {
    notification.remove();
  }, type === 'error' || type === 'warning' ? 30000 : 3000);
}

// Keyboard shortcut: Cmd/Ctrl + S to save
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 's') {
    e.preventDefault();
    // Save the on-screen form now (its bound saver coalesces with any pending
    // autosave). No form / new-unsaved-with-no-saver → nothing to do.
    if (activeSaver) {
      activeDebouncedSave?.cancel();
      activeSaver(false);
    }
  }
});

// Delete entry handler
document.getElementById('deleteEntryBtn').addEventListener('click', async () => {
  if (!currentCollection || !currentSlug || isNewEntry) return;
  if (deleteInProgress) return; // a DELETE is already running — ignore a re-click

  // Snapshot the delete target BEFORE any await, so navigating mid-delete can't
  // redirect the DELETE (or the editor-clearing) to a different entry.
  const target = { collection: currentCollection, slug: currentSlug, locale: localeOf(currentCollection) };
  const deleteMessage = target.locale
    ? `Are you sure you want to delete the ${target.locale.toUpperCase()} translation of "${target.slug}"?\n\nThis cannot be undone.`
    : `Are you sure you want to delete "${target.slug}" from ${target.collection}?\n\nThis cannot be undone.`;

  const confirmed = confirm(deleteMessage);
  if (!confirmed) return;

  deleteInProgress = true;
  const deleteBtn = document.getElementById('deleteEntryBtn');
  deleteBtn.disabled = true;

  // Declared outside the try so the catch can read it; assigned before the await.
  let delGen = 0;

  // Everything below is inside the try so the finally ALWAYS runs — even if the
  // awaited pending save rejects — leaving deleteInProgress/button restored.
  try {
    // Disable the on-screen saver (so its form listeners can't queue a POST),
    // cancel any queued autosave, and let an in-flight one finish BEFORE
    // deleting, so a POST can't land after the DELETE and resurrect the entry.
    // Invalidate loads (capturing this op's generation NOW, before the await) so
    // a load that starts during the wait can't be mistaken for this delete's.
    const saver = activeSaver;
    activeDebouncedSave?.cancel();
    saver?.disable?.();
    activeSaver = null;
    activeDebouncedSave = null;
    const pendingSave = saver?.whenIdle?.();
    delGen = ++loadSeq;
    // A failed save must not stop the delete (they're independent) — swallow it.
    if (pendingSave) await pendingSave.catch(() => {});

    const apiUrl = entryApiPath(target.collection, target.slug, target.locale);

    const response = await fetch(apiUrl, { method: 'DELETE' });
    const result = await readJson(response);

    if (result.success) {
      showNotification(`Deleted "${target.slug}"${localeLabelOf(target.locale)}`, 'success');
      await loadPages();
      if (loadSeq !== delGen) return; // user moved on — leave their editor alone

      // Clear the editor
      currentCollection = null;
      currentSlug = null;
      currentData = null;
      document.getElementById('editorTitle').textContent = 'Select a page to edit';
      document.getElementById('editorForm').innerHTML = '<p class="placeholder-text">Choose a page from the dropdown above to start editing.</p>';
      document.getElementById('deleteEntryBtn').style.display = 'none';
      document.getElementById('pageSelector').value = '';
      syncEntryPickerLabel(document.getElementById('pageSelector'));

      // Update URL
      history.pushState({}, '', '/dashboard');

      // Hide preview
      document.getElementById('previewFrame').style.display = 'none';
      document.getElementById('previewPlaceholder').style.display = 'flex';
      document.getElementById('previewControls').style.display = 'none';

      // Update changes badge
      updateChangesBadge();
    } else {
      showNotification(response.status === 409 ? result.message : 'Failed to delete: ' + result.error, 'error');
      // The delete didn't happen — reinstate a working editor (fresh saver)
      // rather than leaving the disabled one stranded.
      if (loadSeq === delGen) loadEntry(target.collection, target.slug, false);
    }
  } catch (error) {
    console.error('Delete failed:', error);
    showNotification(failureText('Failed to delete entry', error), 'error');
    if (loadSeq === delGen) loadEntry(target.collection, target.slug, false);
  } finally {
    deleteInProgress = false;
    // Harmless when the button is hidden (successful delete); re-enables it for
    // the visible editor after a failed delete or a mid-delete navigation.
    document.getElementById('deleteEntryBtn').disabled = false;
  }
});

// Logout
document.getElementById('logoutBtn').addEventListener('click', async () => {
  try {
    // Send an unsent edit and let every save be answered first: logging out
    // ends the session, and a save sent after it is refused (401).
    sendUnsentEdit(activeSaver, activeDebouncedSave);
    await Promise.all(savePostsInFlight);
    await fetch('/api/logout', { method: 'POST' });
    window.location.href = '/login';
  } catch (error) {
    console.error('Logout failed:', error);
  }
});

/**
 * The deploy a publish ran, or null: a deploy step with no adapter configured
 * (`skipped`) ran nothing, so what reached the site is the push alone.
 * @returns {?{success: boolean, dryRun?: boolean}}
 */
function ranDeploy(result) {
  return result.deploy && !result.deploy.skipped ? result.deploy : null;
}

/**
 * Turn a publish API result that cannot be checked against the live page into
 * a friendly, non-technical message for CMS users, with the toast type that
 * matches what we know. The server's own message ("committed and pushed") is
 * accurate for the API but too technical for the editor. A synchronous deploy
 * adapter (e.g. rsync) is live immediately. A git push to a build-on-push host
 * (Netlify, Cloudflare Pages, etc.) is only SENT: the host's build can fail,
 * and with no page to poll (no publicUrl, or no page for this entry) nothing
 * shows it went live, so it is a warning, like pollUntilLive giving up (#54).
 * A build or deploy that failed after the git step is an error that says how
 * far the changes got: sent to the repository, committed, or neither. Once
 * sent, it does not claim they are not live: the failure was this server's,
 * and a host that builds on push may still publish the commit.
 * @returns {{text: string, type: 'success'|'warning'|'info'|'error'}}
 */
function friendlyPublishMessage(result) {
  const MAY_STILL_GO_LIVE = "If your site's host also builds it from the repository, they may still go live there: "
    + 'check your site in a few minutes.';
  const reached = result.pushed
    ? 'Your changes were sent to the repository, but '
    : result.committed ? 'Your changes are committed, but ' : '';
  if (result.build && result.build.success === false) {
    // The problems are sentences the server wrote from the build's error codes.
    const problems = Array.isArray(result.build.problems)
      ? result.build.problems.map((problem) => problem?.message).filter((message) => typeof message === 'string')
      : [];
    const failed = reached ? "the site's build failed" : "The site's build failed";
    // Once pushed, what failed is this server's build: a host that builds
    // on push may still publish the commit, so "not live" is not known.
    const outcome = result.pushed
      ? ` here, so nothing was deployed from here. ${MAY_STILL_GO_LIVE}`
      : ', so nothing was deployed and your changes are not live.';
    return {
      text: `${reached}${failed}${outcome}`
        + (problems.length ? ` ${problems.join(' ')}` : '') + ' See the server log.',
      type: 'error',
    };
  }
  const deploy = ranDeploy(result);
  // A dry run (rsync's dryRun) only lists what it would upload.
  if (deploy?.dryRun) {
    return {
      text: result.pushed
        ? 'Your changes were sent to the repository. The deploy is a dry run: nothing was uploaded to the live site.'
        : 'Dry run: nothing was uploaded, so the live site has not changed.',
      type: 'info',
    };
  }
  if (deploy && deploy.success !== true) {
    let text = 'Your site was built, but the deploy failed, so your changes are not live. See the server log.';
    if (result.pushed) text = `${reached}the deploy to your site failed. ${MAY_STILL_GO_LIVE} See the server log.`;
    else if (reached) text = `${reached}the deploy to your site failed, so they are not live. See the server log.`;
    return { text, type: 'error' };
  }
  // A deploy adapter uploads the built site directly, so it's live right away.
  if (deploy) {
    return { text: '✅ Published! Your changes are now live on your site.', type: 'success' };
  }
  if (result.pushed) {
    return {
      text: "Your changes have been sent to your site, but we can't confirm from here when they are live. "
        + "Check your site in a few minutes. If they don't appear, check your hosting dashboard.",
      type: 'warning',
    };
  }
  // Committed, but this site has nowhere to push to: nothing went live.
  if (result.committed) {
    return {
      text: 'Your changes are committed. This site has no remote set up, so nothing was sent to the live site.',
      type: 'info',
    };
  }
  return { text: 'Nothing new to publish — your work is already saved.', type: 'info' };
}

/**
 * Point the header's "View live site" link at pagePath on the public site (the
 * site root when pagePath is null or unsafe). Hidden when no publicUrl is
 * configured; liveSiteHref only ever returns a URL on publicUrl's origin.
 */
function setLivePagePath(pagePath) {
  livePagePath = pagePath;
  const link = document.getElementById('viewLiveBtn');
  if (!link) return;
  const href = liveSiteHref(publicUrl, pagePath);
  if (href === null) {
    link.hidden = true;
    link.removeAttribute('href');
    return;
  }
  link.href = href;
  link.hidden = false;
}

/**
 * The production path of the current entry (e.g. '/', '/about'), or null when
 * the entry has no real production page (component-preview-only collections).
 * Mirrors getPreviewPageUrl()'s routing, minus the origin.
 */
function getCurrentPagePath() {
  const localePrefix = localePrefixOf(localeOf(currentCollection));

  if (currentCollection === 'pages') {
    if (currentSlug === 'home') return localePrefix || '/';
    return `${localePrefix}/${currentSlug}`;
  }
  const collection = allCollections.find(c => c.name === currentCollection);
  if (collection?.previewRoute) {
    return `${localePrefix}${collection.previewRoute.replace('{slug}', currentSlug)}`;
  }
  return null; // component-preview-only: no standalone production page
}

/**
 * Publish was refused because the site's build rejects the content. Stays up
 * until dismissed or the next successful publish; named entries open in the editor.
 */
function showPublishProblems(refusal) {
  document.querySelector('.publish-problems-panel')?.remove();

  const panel = document.createElement('div');
  panel.className = 'publish-problems-panel';
  panel.setAttribute('role', 'alert');

  const closeButton = document.createElement('button');
  closeButton.type = 'button';
  closeButton.className = 'publish-problems-close';
  closeButton.setAttribute('aria-label', 'Dismiss');
  closeButton.textContent = '×';
  closeButton.addEventListener('click', () => panel.remove());
  panel.appendChild(closeButton);

  // A link opens the translation it names (pages/home (fr) opens French,
  // whichever locale is being edited now).
  const problems = renderPublishProblems(refusal, {
    onOpenEntry: ({ collection, slug, locale }) => {
      const target = localeToOpen(locale, i18nConfig);
      // (a file() entry has none: loadEntry reads localeOf).
      if (target) currentLocale = target;
      loadEntry(collection, slug);
    },
  });
  panel.appendChild(problems);
  document.body.appendChild(panel);
}

// A persistent, updatable status toast (unlike showNotification's fire-and-forget)
// so the post-publish "publishing… → now live!" flow can update in place.
function showPublishStatus(message) {
  const el = document.createElement('div');
  el.className = 'notification notification-info';
  el.textContent = message;
  document.body.appendChild(el);
  return {
    update(msg, { type = 'info', link = null, autoDismissMs = null } = {}) {
      el.className = `notification notification-${type}`;
      el.textContent = msg;
      if (link) {
        el.appendChild(document.createTextNode(' '));
        const a = document.createElement('a');
        a.href = link; a.target = '_blank'; a.rel = 'noopener';
        a.textContent = 'View site →';
        el.appendChild(a);
      }
      if (autoDismissMs) setTimeout(() => el.remove(), autoDismissMs);
    },
    remove() { el.remove(); },
  };
}

async function fetchLiveHash(pagePath) {
  try {
    const res = await fetch(`/api/publish/live-status?path=${encodeURIComponent(pagePath)}`);
    const data = await readJson(res);
    if (data.configured && data.reachable && data.hash) return data.hash;
  } catch { /* mid-deploy the site may be briefly unreachable */ }
  return null;
}

// Poll the production URL until the page's HTML hash changes (the deploy went
// live) or we give up. Updates the status toast in place.
async function pollUntilLive(pagePath, preHash, status, liveUrl) {
  const maxMs = 5 * 60 * 1000;
  const started = Date.now();
  while (Date.now() - started < maxMs) {
    await new Promise(r => setTimeout(r, 5000));
    const hash = await fetchLiveHash(pagePath);
    if (hash && hash !== preHash) {
      status.update('✅ Your changes are now live!', { type: 'success', link: liveUrl, autoDismissMs: 10000 });
      return;
    }
  }
  // Gave up without seeing the page change: the push happened, but a failed
  // or slow build on the host looks exactly like this, so it is not a success.
  status.update(
    "Your changes have been sent to your site, but we couldn't confirm they are live yet. " +
    "Check your site again in a few minutes. If they still don't appear, check your hosting dashboard.",
    { type: 'warning', link: liveUrl, autoDismissMs: 30000 },
  );
}

/**
 * Tell the editor what a successful publish response means for the live site.
 * `preHash` is the live page's hash taken before publishing (null when there
 * is no publicUrl or no page for this entry, so nothing can be polled).
 */
function showPublishOutcome(result, { pagePath, preHash, liveUrl }) {
  // Only a push or a deploy that uploaded reaches the live site; a local
  // commit, a dry run or a failed deploy does not.
  const deploy = ranDeploy(result);

  if (deploy && deploy.success === true && !deploy.dryRun) {
    // Synchronous deploy adapter — already live.
    showPublishStatus('').update('✅ Published! Your changes are now live on your site.',
      { type: 'success', link: liveUrl, autoDismissMs: 8000 });
  } else if (!deploy && result.pushed && preHash) {
    // Build-on-push host — poll until the change appears on the live site.
    const status = showPublishStatus('✅ Published! Waiting for your changes to go live…');
    pollUntilLive(pagePath, preHash, status, liveUrl);
  } else {
    // No live-check available: say what we know, and no more.
    const { text, type } = friendlyPublishMessage(result);
    if (type === 'warning') {
      showPublishStatus('').update(text, { type, link: liveUrl, autoDismissMs: 30000 });
    } else {
      showNotification(text, type);
    }
  }
}

/**
 * Tell the editor what a publish response means.
 * @param {object} result - the /api/publish response body
 * @param {{pagePath: ?string, preHash: ?string, liveUrl: ?string}} context - see showPublishOutcome
 */
function showPublishResult(result, context) {
  if (result.success) {
    document.querySelector('.publish-problems-panel')?.remove();
    updateChangesBadge();
    showPublishOutcome(result, context);
    return;
  }
  // A refusal after the commit (409 conflict or local changes, 422, 502, a
  // failed build or deploy) leaves the saves committed: the Changes panel
  // has fewer of them now.
  if (result.committed === true) updateChangesBadge();
  if (result.check) {
    showPublishProblems(result);
  } else if (result.build) {
    // The git step went through (committed, and pushed when there is a
    // remote); the site's build or the deploy after it failed. Not "failed
    // to publish": what reached the repository is said.
    const { text, type } = friendlyPublishMessage(result);
    showNotification(text, type);
  } else if (/^(Nothing was published|Your changes|Publishing failed)\b/.test(result.message || '')) {
    // The publish route's refusals say for themselves what happened; a
    // "Failed to publish:" in front of them read twice.
    showNotification(result.message, 'error');
  } else {
    showNotification('Failed to publish: ' + (result.message || result.error), 'error');
  }
}

// Publish changes
document.getElementById('publishBtn').addEventListener('click', async () => {
  const message = await showPublishDialog();
  if (message === null) return; // User cancelled

  const publishBtn = document.getElementById('publishBtn');
  const originalText = publishBtn.textContent;
  publishBtn.textContent = 'Publishing...';
  publishBtn.disabled = true;

  // Snapshot the live page hash BEFORE publishing so we can detect when the
  // deploy actually goes live. Only possible with a configured publicUrl and a
  // real production page for this entry.
  const pagePath = getCurrentPagePath();
  const liveUrl = pagePath ? liveSiteHref(publicUrl, pagePath) : null;
  const preHash = (publicUrl && pagePath) ? await fetchLiveHash(pagePath) : null;

  try {
    const response = await fetch('/api/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: message || undefined }),
    });

    const result = await readJson(response);
    // A passing publish check also refreshed the click-to-edit scan (ui/doctor-notice.js).
    window.dispatchEvent(new CustomEvent('astroadmin:published'));

    showPublishResult(result, { pagePath, preHash, liveUrl });
    showMediaWarnings(result);
  } catch (error) {
    console.error('Publish failed:', error);
    showNotification(failureText('Failed to publish', error), 'error');
  } finally {
    publishBtn.textContent = originalText;
    publishBtn.disabled = false;
  }
});

// Changes panel toggle
document.getElementById('changesBtn').addEventListener('click', toggleChangesPanel);

// Update changes badge count
async function updateChangesBadge() {
  const badge = document.getElementById('changesBadge');

  // The changes badge is git-only; skip the /api/git/status call when disabled.
  if (!gitEnabled) {
    if (badge) badge.style.display = 'none';
    return;
  }

  const count = await getChangesCount();

  if (count > 0) {
    badge.textContent = count > 9 ? '9+' : count;
    badge.style.display = 'flex';
  } else {
    badge.style.display = 'none';
  }
}

// Listen for file reverts to reload the editor
window.addEventListener('fileReverted', () => {
  if (currentCollection && currentSlug) {
    loadEntry(currentCollection, currentSlug, false);
  }
});

// Panel Resizer functionality
function initPanelResizer() {
  const resizer = document.getElementById('panelResizer');
  const editorPanel = document.querySelector('.editor-panel');

  if (!resizer || !editorPanel) return;

  // Load saved width from localStorage
  const savedWidth = localStorage.getItem('astroadmin-editor-width');
  if (savedWidth) {
    editorPanel.style.setProperty('--editor-width', savedWidth);
  }

  let isResizing = false;
  let startX = 0;
  let startWidth = 0;

  resizer.addEventListener('mousedown', (e) => {
    isResizing = true;
    startX = e.clientX;
    startWidth = editorPanel.offsetWidth;

    document.body.classList.add('resizing');
    resizer.classList.add('dragging');

    e.preventDefault();
  });

  document.addEventListener('mousemove', (e) => {
    if (!isResizing) return;

    const deltaX = e.clientX - startX;
    const newWidth = Math.max(300, Math.min(startWidth + deltaX, window.innerWidth * 0.6));

    editorPanel.style.setProperty('--editor-width', `${newWidth}px`);
  });

  document.addEventListener('mouseup', () => {
    if (!isResizing) return;

    isResizing = false;
    document.body.classList.remove('resizing');
    resizer.classList.remove('dragging');

    // Save width to localStorage
    const currentWidth = editorPanel.style.getPropertyValue('--editor-width');
    if (currentWidth) {
      localStorage.setItem('astroadmin-editor-width', currentWidth);
    }
  });
}

// Initialize
/**
 * Keep `--topbar-bottom` at the header's bottom edge, so notices and panels
 * fixed below it (see `.notification` in input.css) clear it at every width:
 * the header is one row on a laptop and two below 64rem, and taller on touch.
 */
function trackTopbarBottom() {
  const header = document.querySelector('.topbar-shopify');
  if (!header) return;
  const update = () => {
    document.documentElement.style.setProperty('--topbar-bottom', `${header.getBoundingClientRect().bottom}px`);
  };
  update();
  new ResizeObserver(update).observe(header);
}

async function init() {
  trackTopbarBottom();
  installLeaveHandlers();
  await checkAuth();
  await loadConfig();
  await loadPages();

  // Initialize panel resizer
  initPanelResizer();

  // Update changes badge
  updateChangesBadge();

  // Load entry from URL if present, otherwise auto-select first page/virtual page
  const entry = getEntryFromUrl();
  if (entry?.virtualPage) {
    // Virtual page from URL
    loadVirtualPage(entry.virtualPage);
  } else if (entry?.collection && entry?.slug) {
    loadEntry(entry.collection, entry.slug, false);
  } else {
    // Auto-select: prefer content entries over virtual pages
    // (Virtual pages are for sites that haven't converted to content collections yet)
    const homePage = allPages.find(p => p.collection === 'pages' && p.slug === 'home');
    const firstPage = homePage || allPages.find(p => p.collection === 'pages') || allPages[0];

    if (firstPage) {
      loadEntry(firstPage.collection, firstPage.slug, true);
    } else if (allStaticPages.length > 0) {
      // No content entries - show virtual pages for unconverted sites
      loadVirtualPage(allStaticPages[0].slug);
    }
  }
}

init();
