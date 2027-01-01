/**
 * File-based content store
 *
 * Reads and writes content as files on disk (markdown with frontmatter for
 * `content` collections, JSON for `data`/`file()` collections), so the site's
 * native Astro loaders (glob()/file()) read them directly and git is the
 * source of truth. This is the default store; the SQLite store (content-db.js)
 * is selected via `config.content.store = 'db'` for the future DB-backed path.
 *
 * Public interface (matches content-db.js so content-store.js can dispatch):
 *   readContent / writeContent / deleteContent / contentExists /
 *   getAvailableLocales / listSlugs / distinctCollections / getCollectionType
 *
 * Glob base/pattern resolution and locale splitting are shared with the
 * importer via glob-files.js. Writes are atomic (temp file + rename) and
 * serialized per target file, so concurrent saves can't tear a file or lose
 * a file()-collection update. A file() collection is JSON: an array of items,
 * or an object keyed by entry id; either keeps its shape.
 */

import fs from 'fs/promises';
import path from 'path';
import { getConfig } from '../config.js';
import { hasByteOrderMark, orderLike, parseFrontmatter, parseJsonText, serializeJson, serializeMarkdown } from './content-format.js';
import { setOwn } from './content-dates.js';
import { fileEntryId, fileLoaderItems, isEntryKey, isKeyedCollection } from './file-loader-items.js';
import { loadSchemas } from './collections.js';
import {
  getGlobBaseDirectory,
  getGlobPatterns,
  findMatchingFiles,
  splitLocale,
  resolveProjectPath,
  sanitizePath,
  assertDeclaredCollection,
  assertSafeSlug,
  assertContainedPath,
  allowedContentExtensions,
  CONTENT_EXTENSIONS,
  ContentPathError,
  UneditableCollectionError,
} from './glob-files.js';
import { withCheckoutWrite } from './checkout-lock.js';
import { createTaskQueue } from './task-queue.js';
import { saveOrderVerdict, recordWrittenSave } from './save-order.js';

async function getI18n() {
  // Must be the merged config — i18n is only enableable via astroadmin.config.js.
  const fullConfig = await getConfig();
  return fullConfig.i18n || { enabled: false, locales: [] };
}

/**
 * Resolve storage info for a collection from its parsed schema.
 * @returns {Promise<{isFile: boolean, filePath?: string, hasParser?: boolean, baseDirectory?: string, patterns?: string[], type?: string}>}
 */
async function getCollectionLoaderInfo(collection) {
  // The single funnel from a request's collection name to a directory: only a
  // collection the content config declares resolves, by exact match. There is
  // deliberately no fallback when the config cannot be parsed — joining an
  // unchecked name onto src/content is how `/../../` reached the site root.
  const schemas = await loadSchemas();
  assertDeclaredCollection(collection, schemas);
  const schema = schemas[collection] || {};

  if (schema.loaderType === 'file' && schema.loaderFilePath) {
    return {
      isFile: true,
      filePath: resolveProjectPath(schema.loaderFilePath),
      hasParser: schema.loaderHasParser === true,
      type: 'data',
      jsonSchema: schema.schema || null,
    };
  }

  return {
    isFile: false,
    baseDirectory: getGlobBaseDirectory(collection, schema),
    patterns: getGlobPatterns(schema),
    type: schema.type || 'content',
    // The parsed JSON schema: which fields are dates, for the serialiser; for
    // a file() collection (above), which id or slug an entry can have.
    jsonSchema: schema.schema || null,
  };
}

/** Candidate file paths for a glob entry, in extension preference order. */
function candidatePaths(baseDirectory, slug, locale, extensions = CONTENT_EXTENSIONS) {
  return extensions.map((ext) => path.join(baseDirectory, entryBaseName(slug, locale) + ext));
}

/** `<slug>` or `<slug>.<locale>`: the entry's path under its base, sans extension. */
function entryBaseName(slug, locale) {
  assertSafeSlug(slug);
  const baseSlug = sanitizePath(slug);
  return locale ? `${baseSlug}.${locale}` : baseSlug;
}

/**
 * First candidate that exists. Each is checked for containment in the
 * collection's base first, so a symlink cannot carry a read, write or delete
 * outside it.
 */
async function findExistingFile(baseDirectory, paths) {
  for (const filePath of paths) {
    await assertContainedPath(baseDirectory, filePath);
    try {
      await fs.access(filePath);
      return filePath;
    } catch {
      // try next extension
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Write safety: per-file serialization + atomic replace
// ---------------------------------------------------------------------------

const queueFor = createTaskQueue();

/**
 * Serialize tasks targeting the same file so read-modify-write cycles (a
 * file() collection's file) can't interleave and lose an update. Each task is
 * also a checkout write, so it never runs while publish commits and rebases.
 */
function withFileWriteQueue(filePath, task) {
  return queueFor(filePath, () => withCheckoutWrite(task));
}

/**
 * Write via temp file + rename so a concurrent reader (the Astro dev server,
 * a parallel request) never sees a truncated file. Creates parent directories
 * — slugs may be nested (e.g. "guides/start").
 */
async function atomicWriteFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tempPath, content, 'utf-8');
  await fs.rename(tempPath, filePath);
}

// ---------------------------------------------------------------------------
// file()-collection helpers
// ---------------------------------------------------------------------------

/** A file() collection's extension as an editor knows it. */
const FILE_FORMAT_NAMES = { '.yaml': 'YAML', '.yml': 'YAML', '.toml': 'TOML' };

/**
 * Refuse a file() collection whose file is not JSON, whether or not the file
 * exists (a new entry would be written as JSON into it). Its entries cannot be
 * rewritten keeping comments and layout, and listing it as empty hid them.
 */
function assertEditableFile(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === '.json') return;
  const format = Object.hasOwn(FILE_FORMAT_NAMES, extension) ? `a ${FILE_FORMAT_NAMES[extension]} file` : 'a file that is not JSON';
  throw new UneditableCollectionError(`This collection is stored in ${format}, which cannot be edited here. Edit the file directly, or convert it to JSON.`);
}

/**
 * Read a file() collection: its parsed content, an array of items or an
 * object keyed by entry id (file-loader-items.js), and the text it was read
 * from. A missing file reads as an empty array with no text, so the first
 * entry of a fresh collection can be created and lookups report "not found"
 * rather than ENOENT.
 * @param {{filePath: string, hasParser?: boolean}} info - getCollectionLoaderInfo's
 * @returns {Promise<{parsed: Array|Object, raw: string|null}>}
 */
async function readFileCollection({ filePath, hasParser = false }) {
  assertEditableFile(filePath);
  const raw = await readExistingText(filePath);
  if (raw === null) return { parsed: [], raw: null };
  const parsed = parseJsonText(raw);
  if (Array.isArray(parsed)) return { parsed, raw };
  if (!isKeyedCollection(parsed)) {
    throw new Error(`File collection is neither an array nor an object: ${filePath}`);
  }
  // `file(path, { parser })` picks the entries out of the object itself (a list
  // under one key, say), so its keys are not the entries.
  if (hasParser) {
    throw new UneditableCollectionError('This collection is read from its file by a custom parser, so it cannot be edited here. Edit the file directly.');
  }
  return { parsed, raw };
}

/** The entry with this id, `{data}`, or null. A repeated id is its first item. */
function findFileEntry(parsed, entryId) {
  if (isKeyedCollection(parsed)) return isEntryKey(parsed, entryId) ? { data: parsed[entryId] } : null;
  const index = findEntryIndex(parsed, entryId);
  return index < 0 ? null : { data: parsed[index] };
}

/** Whether an item has a key Astro reads as its id (`??`: not null or undefined). */
function hasIdentityValue(value) {
  return value !== undefined && value !== null;
}

/**
 * The key an existing item is keyed by: `id`, or `slug` when it has no id
 * (Astro's `item.id ?? item.slug`).
 * @returns {'id'|'slug'}
 */
function identityKeyOf(item) {
  return hasIdentityValue(item.id) ? 'id' : 'slug';
}

/**
 * The key a NEW entry is keyed by. An id the form sent wins (Astro reads it
 * first); otherwise the collection's own convention: slug when every entry is
 * keyed by slug, id when any is. An empty collection follows the form (the
 * renderer starts a new entry with its id field, else its slug field).
 * @returns {'id'|'slug'}
 */
function newEntryIdentityKey(arr, entryData) {
  if (hasIdentityValue(entryData.id)) return 'id';
  if (arr.length > 0) return arr.every((item) => identityKeyOf(item) === 'slug') ? 'slug' : 'id';
  return hasIdentityValue(entryData.slug) ? 'slug' : 'id';
}

/** Whether a schema is sure to refuse `entryId` at a key: a literal of another value, or an undeclared key of a .strict() object. */
function refusesName(schema, key, entryId) {
  const property = schema?.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : null;
  if (!property) return schema?.additionalProperties === false;
  return property.const !== undefined && String(property.const) !== entryId;
}

/**
 * An entry as it is written: what the editor sent, with its identity fixed.
 * An existing entry keeps the key it is keyed by, with its stored value and
 * type (`id: 1` stays the number 1); renaming it would orphan the entry and
 * break references to it. A slug-keyed entry gets no `id` it did not have (a
 * `.strict()` schema refuses one, and Astro would key the entry by it). A new
 * entry is written under the name it was created with, keeping the form's
 * value when it is that name (a number input's 5 stays 5), and under the other
 * key where the schema refuses that name at the usual one only.
 */
function withEntryIdentity(storedItem, arr, entryId, entryData, schema) {
  const next = { ...entryData };
  if (storedItem) {
    const identityKey = identityKeyOf(storedItem);
    next[identityKey] = storedItem[identityKey];
    if (identityKey === 'slug') {
      if ('id' in storedItem) next.id = storedItem.id;
      else delete next.id;
    }
    return next;
  }
  const usualKey = newEntryIdentityKey(arr, entryData);
  const otherKey = usualKey === 'id' ? 'slug' : 'id';
  const identityKey = refusesName(schema, usualKey, entryId) && !refusesName(schema, otherKey, entryId) ? otherKey : usualKey;
  // Astro reads an id first, so one that is not the name cannot stay.
  if (identityKey === 'slug') delete next.id;
  const sentValue = entryData[identityKey];
  next[identityKey] = hasIdentityValue(sentValue) && String(sentValue) === entryId ? sentValue : entryId;
  return next;
}

/** The index of the item whose entry id (fileEntryId) is `entryId`, or -1. */
function findEntryIndex(arr, entryId) {
  return arr.findIndex((item) => fileEntryId(item) === entryId);
}

/** The current text of a file, or null if it does not exist. */
async function readExistingText(filePath) {
  try {
    return await fs.readFile(filePath, 'utf-8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

/**
 * `byteOrderMark`, of a JSON entry: whether its file starts with one and is
 * read by Astro, which refuses it (a file() collection's own parser may not).
 */
export async function readContent(collection, slug, locale = null) {
  sanitizePath(collection);
  sanitizePath(slug);

  const info = await getCollectionLoaderInfo(collection);

  if (info.isFile) {
    return readFileCollectionEntry(info, slug);
  }

  const filePath = await findExistingFile(info.baseDirectory, candidatePaths(info.baseDirectory, slug, locale));
  if (!filePath) {
    const localeHint = locale ? ` (${locale})` : '';
    throw new Error(`Content not found: ${collection}/${slug}${localeHint}`);
  }

  const raw = await fs.readFile(filePath, 'utf-8');
  if (path.extname(filePath).toLowerCase() === '.json') {
    return { type: 'data', data: parseJsonText(raw), body: null, filePath, locale, byteOrderMark: hasByteOrderMark(raw) };
  }
  const parsed = parseFrontmatter(raw);
  return { type: 'content', data: parsed.data, body: parsed.content, filePath, locale };
}

async function readFileCollectionEntry(info, entryId) {
  const { parsed, raw } = await readFileCollection(info);
  const entry = findFileEntry(parsed, entryId);
  if (!entry) {
    throw new Error(`Content not found: ${entryId}`);
  }
  const byteOrderMark = !info.hasParser && hasByteOrderMark(raw);
  return { type: 'data', data: entry.data, body: null, filePath: info.filePath, locale: null, byteOrderMark };
}

/**
 * Extension for a brand-new entry: one the collection's loader pattern can
 * read, preferring JSON for data and markdown (.md, then .mdx) for content.
 * The pattern wins over the type: the editor sends type 'content' for any
 * glob() collection, and a .md file in a '**' + '/*.json' collection is never
 * loaded.
 */
function newEntryExtension(effectiveType, allowedExtensions) {
  const preference = effectiveType === 'data' ? ['.json', '.md', '.mdx'] : ['.md', '.mdx', '.json'];
  return preference.find((extension) => allowedExtensions.includes(extension)) || preference[0];
}

/**
 * @param {{data: Object, body?: string, type?: string, keepStoredBody?: boolean}} entry -
 *   `keepStoredBody`: the save says nothing about the body, so the body stored
 *   when the write runs is kept. It is read inside the file's write queue: read
 *   any earlier, a save queued ahead could replace the body in between and the
 *   old one would be written back.
 *   `saveOrder`: the editor page's number for this save (save-order.js). A save
 *   older than one that page already had written here is not written, and the
 *   result says `superseded: true`; a repeat of the newest is not written again.
 *   `guard`: run just before the write, holding the checkout, so nothing a
 *   publish brings in can come between; the write does not happen if it throws.
 *   It must not write, or wait for anything that does.
 */
export async function writeContent(collection, slug, { data, body, type, keepStoredBody = false, saveOrder = null, guard }, locale = null) {
  sanitizePath(collection);
  sanitizePath(slug);

  const info = await getCollectionLoaderInfo(collection);

  if (info.isFile) {
    return writeFileCollectionEntry(info, slug, data, saveOrder, guard);
  }

  const allowedExtensions = allowedContentExtensions(info.patterns);

  // An update must land in the entry's existing file (considering only
  // extensions the loader pattern can match, so a stale out-of-pattern file
  // can't absorb the write invisibly), and a new entry gets the extension the
  // pattern expects — editing home.mdx never creates a duplicate home.md, and
  // creates on an mdx-only collection don't produce unreachable .md files.
  let filePath = await findExistingFile(
    info.baseDirectory,
    candidatePaths(info.baseDirectory, slug, locale, allowedExtensions)
  );
  if (!filePath) {
    const effectiveType = type || info.type || 'content';
    filePath = await assertContainedPath(
      info.baseDirectory,
      path.join(
        info.baseDirectory,
        entryBaseName(slug, locale) + newEntryExtension(effectiveType, allowedExtensions)
      )
    );
  }

  const isJson = path.extname(filePath).toLowerCase() === '.json';
  // A JSON file can't hold a markdown body — fail loudly rather than
  // silently dropping it.
  if (isJson && typeof body === 'string' && body.trim() !== '') {
    throw new Error(
      `Entry ${collection}/${slug} is stored as JSON (${filePath}); a markdown body cannot be saved into it`
    );
  }

  // Serialised against the file it replaces, inside the queue so the original
  // is the latest write: existing keys keep their place, unchanged values their
  // text, and dates their type (content-format.js).
  const superseded = await withFileWriteQueue(filePath, async () => {
    const verdict = saveOrderVerdict(filePath, saveOrder);
    if (verdict !== 'write') return verdict === 'superseded';
    await guard?.();
    const originalText = await readExistingText(filePath);
    let content;
    if (isJson) {
      let original = null;
      try {
        original = originalText === null ? null : parseJsonText(originalText);
      } catch {
        original = null;
      }
      content = serializeJson(orderLike(original, data), originalText);
    } else {
      const bodyText = keepStoredBody ? (originalText === null ? '' : parseFrontmatter(originalText).content) : body || '';
      content = await serializeMarkdown(bodyText, data, originalText, { schema: info.jsonSchema });
    }
    await atomicWriteFile(filePath, content);
    recordWrittenSave(filePath, saveOrder);
    return false;
  });
  return { filePath, locale, superseded };
}

/**
 * Replace a file() collection's entire array (used by the DB→files exporter),
 * through the same serialized + atomic write path as entry-level updates so
 * the on-disk format has exactly one definition.
 */
export async function writeFileCollectionArray(filePath, array) {
  await withFileWriteQueue(filePath, () => atomicWriteFile(filePath, serializeJson(array)));
  return { filePath };
}

/**
 * An object-shaped file's text with one entry written under its key. The key
 * is the whole identity: the entry is saved as sent, with no `id` added, and
 * an `id` or `slug` inside it is ordinary data.
 */
function keyedCollectionText(parsed, raw, entryId, entryData) {
  if (!isEntryKey(parsed, entryId) && Object.hasOwn(parsed, entryId)) {
    // A `$schema` string: writing an entry there would replace it.
    throw new ContentPathError('This name is reserved in this file');
  }
  const stored = findFileEntry(parsed, entryId);
  setOwn(parsed, entryId, stored ? orderLike(stored.data, entryData) : entryData);
  return serializeJson(parsed, raw);
}

/** An array file's text with one entry replaced in place, or added last. */
function listCollectionText(arr, raw, entryId, entryData, schema) {
  const index = findEntryIndex(arr, entryId);
  const next = withEntryIdentity(index >= 0 ? arr[index] : null, arr, entryId, entryData, schema);
  if (index >= 0) {
    // Preserve array order (position), and the entry's own key order: the
    // editor sends `id` last and keys in form order.
    arr[index] = orderLike(arr[index], next);
  } else {
    arr.push(next);
  }
  return serializeJson(arr, raw);
}

async function writeFileCollectionEntry(info, entryId, entryData, saveOrder, guard) {
  const { filePath } = info;
  const orderKey = `${filePath}\0${entryId}`;
  const superseded = await withFileWriteQueue(filePath, async () => {
    const verdict = saveOrderVerdict(orderKey, saveOrder);
    if (verdict !== 'write') return verdict === 'superseded';
    await guard?.();
    const { parsed, raw } = await readFileCollection(info);
    const textWith = isKeyedCollection(parsed) ? keyedCollectionText : listCollectionText;
    await atomicWriteFile(filePath, textWith(parsed, raw, entryId, entryData, info.jsonSchema));
    recordWrittenSave(orderKey, saveOrder);
    return false;
  });
  return { filePath, locale: null, superseded };
}

/** @param {{guard?: () => Promise<void>}} [options] - as writeContent's */
export async function deleteContent(collection, slug, locale = null, { guard } = {}) {
  sanitizePath(collection);
  sanitizePath(slug);

  const info = await getCollectionLoaderInfo(collection);

  if (info.isFile) {
    return deleteFileCollectionEntry(info, slug, guard);
  }

  const filePath = await findExistingFile(info.baseDirectory, candidatePaths(info.baseDirectory, slug, locale));
  if (!filePath) {
    const localeHint = locale ? ` (${locale})` : '';
    throw new Error(`Content not found: ${collection}/${slug}${localeHint}`);
  }

  // Queued like writes, so a delete can't interleave with a pending save's
  // rename and resurrect the file.
  await withFileWriteQueue(filePath, async () => {
    await guard?.();
    await fs.unlink(filePath);
  });
  return { deleted: filePath, locale };
}

async function deleteFileCollectionEntry(info, entryId, guard) {
  const { filePath } = info;
  await withFileWriteQueue(filePath, async () => {
    await guard?.();
    const { parsed, raw } = await readFileCollection(info);
    if (!findFileEntry(parsed, entryId)) {
      throw new Error(`Content not found: ${entryId}`);
    }
    if (isKeyedCollection(parsed)) {
      delete parsed[entryId];
    } else {
      parsed.splice(findEntryIndex(parsed, entryId), 1);
    }
    await atomicWriteFile(filePath, serializeJson(parsed, raw));
  });
  return { deleted: filePath, locale: null };
}

export async function contentExists(collection, slug, locale = null) {
  const info = await getCollectionLoaderInfo(collection);
  if (info.isFile) {
    try {
      return findFileEntry((await readFileCollection(info)).parsed, slug) !== null;
    } catch (error) {
      if (error instanceof UneditableCollectionError) throw error;
      return false;
    }
  }
  const filePath = await findExistingFile(info.baseDirectory, candidatePaths(info.baseDirectory, slug, locale));
  return filePath !== null;
}

export async function getAvailableLocales(collection, baseSlug, configuredLocales) {
  const info = await getCollectionLoaderInfo(collection);

  // file() collections have no locale variants (parity with the db store,
  // which stored them locale-less and listed no locales for them).
  if (info.isFile) return [];

  const available = [];
  for (const locale of configuredLocales) {
    const filePath = await findExistingFile(info.baseDirectory, candidatePaths(info.baseDirectory, baseSlug, locale));
    if (filePath) available.push(locale);
  }
  return available;
}

// ---------------------------------------------------------------------------
// Listing (mirrors the db.js functions collections.js depends on)
// ---------------------------------------------------------------------------

/**
 * A file() collection's content for listing: one that cannot be read lists as
 * empty, except one the store cannot edit, which says why.
 */
async function readForListing(info) {
  try {
    return (await readFileCollection(info)).parsed;
  } catch (error) {
    if (error instanceof UneditableCollectionError) throw error;
    return [];
  }
}

/** Distinct base slugs in a collection (locale-deduplicated), in stable order. */
export async function listSlugs(collection) {
  const info = await getCollectionLoaderInfo(collection);

  if (info.isFile) {
    const parsed = await readForListing(info);
    if (isKeyedCollection(parsed)) return fileLoaderItems(parsed).map(({ id }) => id);
    return parsed.map((item, index) => fileEntryId(item) ?? String(index));
  }

  const i18n = await getI18n();
  const files = await findMatchingFiles(info.baseDirectory, info.patterns);
  const seen = new Set();
  const slugs = [];
  for (const relativePath of files) {
    const ext = path.extname(relativePath).toLowerCase();
    const nameWithoutExt = relativePath.slice(0, -ext.length);
    const { slug } = splitLocale(nameWithoutExt, i18n);
    if (!seen.has(slug)) {
      seen.add(slug);
      slugs.push(slug);
    }
  }
  return slugs;
}

/**
 * Every entry of a collection with its data, in listSlugs order: `{slug,
 * data}`, or `{slug, error}` for one readContent would refuse. A file()
 * collection's file is read and parsed ONCE (reading each slug through
 * readContent parsed the whole file per entry); a glob() collection reads
 * each entry's file once. The results match listSlugs + readContent: an item
 * with no id is listed by its index and has no data, and a repeated id gives
 * the first item with that id.
 * @returns {Promise<Array<{slug: string, data?: Object, error?: Error}>>}
 */
export async function listEntries(collection) {
  sanitizePath(collection);
  const info = await getCollectionLoaderInfo(collection);

  if (!info.isFile) {
    const slugs = await listSlugs(collection);
    return Promise.all(slugs.map(async (slug) => {
      try {
        return { slug, data: (await readContent(collection, slug)).data };
      } catch (error) {
        return { slug, error };
      }
    }));
  }

  const parsed = await readForListing(info);
  const firstById = new Map();
  for (const { id, data } of fileLoaderItems(parsed)) {
    if (!firstById.has(id)) firstById.set(id, data);
  }
  const slugs = isKeyedCollection(parsed)
    ? [...firstById.keys()]
    : parsed.map((item, index) => fileEntryId(item) ?? String(index));
  return slugs.map((slug) => {
    try {
      sanitizePath(slug); // as readContent
    } catch (error) {
      return { slug, error };
    }
    return firstById.has(slug)
      ? { slug, data: firstById.get(slug) }
      : { slug, error: new Error(`Content not found: ${slug}`) };
  });
}

/** Collection names that currently have at least one entry on disk. */
export async function distinctCollections() {
  const schemas = await loadSchemas();
  const names = [];
  for (const name of Object.keys(schemas)) {
    const slugs = await listSlugs(name).catch((error) => {
      if (error instanceof UneditableCollectionError) return [];
      throw error;
    });
    if (slugs.length > 0) names.push(name);
  }
  return names;
}

/** Stored type for a collection inferred from disk; null when undeterminable. */
export async function getCollectionType(collection) {
  const info = await getCollectionLoaderInfo(collection);
  if (info.isFile) return 'data';

  const files = await findMatchingFiles(info.baseDirectory, info.patterns);
  if (files.length === 0) return null;
  const allJson = files.every((f) => path.extname(f).toLowerCase() === '.json');
  return allJson ? 'data' : 'content';
}
