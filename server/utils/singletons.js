/**
 * Single-entry collections (#106): a collection the site reads as exactly one
 * entry (its settings, a banner). A second entry is never read, and deleting
 * the one there is breaks the build or silently turns a feature off.
 *
 * The one place that rule lives. The collections API sends its result to the
 * editor (which entry may be created or deleted), and the content API refuses
 * by it, so a hidden button is never the only guard.
 *
 * A collection is single-entry when
 *   - it is a file() collection whose schema proves that every entry has the
 *     same key (Astro's file() loader keys an entry by `id ?? slug`): a
 *     required literal id, `id: z.literal('site-settings')`; or, where the
 *     object is .strict() and declares no `id`, a required literal `slug`. No
 *     other entry can be valid. Not where the file is an object: its keys are
 *     the entry ids, so every entry can hold the same literal; or
 *   - `singletons` in astroadmin.config.js names it (any loader).
 *
 * On a site with translations an entry is several files, and what may not be
 * deleted is one FILE: the last one in the default language, whatever
 * translations are left, since none of them stands in for it; or, where
 * there is none, the last file. Any other translation can be deleted.
 */

import { getConfig } from '../config.js';
import { loadSchemas } from './collections.js';
import { contentExists, getAvailableLocales, listSlugs } from './content.js';
import { DATE_TEXT_MARKER, isObjectFile } from './schema-parser.js';
import { createTaskQueue } from './task-queue.js';

export const CREATE_REFUSED = 'This collection holds one entry only, so another cannot be added.';
export const DELETE_REFUSED = 'This entry cannot be deleted: the site always needs it.';

/**
 * @typedef {Object} Singleton
 * @property {string|null} entryId - the one entry's fixed name, or null when
 *   only the config says the collection holds one entry
 * @property {boolean} canCreate - whether the entry is missing and may be made
 * @property {string[]} keep - the entries that may not be deleted. A stray
 *   entry beside the fixed one can be; where no name is fixed, any can be
 *   until one is left.
 * @property {string|null} [keepLocale] - with translations, the language of
 *   the kept entry's file that may not be deleted (null: a file with no
 *   language in its name); its other translations can be
 */

/**
 * The entry name a file() collection's schema pins, or null when an entry
 * under another name could be valid:
 *   - a literal that is optional can be left out, and the entry keyed by its
 *     slug (or skipped);
 *   - a literal `slug` says nothing while an entry may also carry an `id`,
 *     which any object that is not .strict() accepts, declared or not;
 *   - a z.preprocess() (DATE_TEXT_MARKER) can turn other values into the
 *     literal, and the loader reads the value before it.
 * @param {Object|undefined} collectionSchema - one value of loadSchemas()
 * @returns {string|null}
 */
export function pinnedEntryId(collectionSchema) {
  const schema = collectionSchema?.schema;
  if (collectionSchema?.loaderType !== 'file' || !schema || schema[DATE_TEXT_MARKER] === true) return null;
  const properties = schema.properties || {};
  const mayHaveId = Object.hasOwn(properties, 'id') || schema.additionalProperties !== false;
  const identityKey = mayHaveId ? 'id' : 'slug';
  const identity = Object.hasOwn(properties, identityKey) ? properties[identityKey] : null;
  if (!identity || !(schema.required || []).includes(identityKey) || identity[DATE_TEXT_MARKER] === true) return null;
  const pinned = identity.const;
  return pinned === undefined || pinned === null || pinned === '' ? null : String(pinned);
}

// Names already warned about, so a typo is reported once, not per request.
const warnedNames = new Set();

/** The collections `singletons` names that the content config declares. */
function configuredSingletons(fullConfig, schemas) {
  const names = fullConfig.singletons;
  if (!Array.isArray(names)) return [];
  for (const name of names) {
    if (Object.hasOwn(schemas, name) || warnedNames.has(name)) continue;
    warnedNames.add(name);
    console.warn(`⚠️  astroadmin.config.js: singletons names ${JSON.stringify(name)}, which is not a declared collection`);
  }
  return names;
}

/**
 * What may be created and deleted in a single-entry collection, given the
 * entries it holds, or null for any other collection.
 * @param {string} collection
 * @param {string[]} [entries] - its entry slugs, when already listed
 * @returns {Promise<Singleton|null>}
 */
export async function singletonOf(collection, entries = null) {
  let schemas;
  try {
    schemas = await loadSchemas();
  } catch {
    return null; // every other path reports a config that cannot be read
  }
  if (!Object.hasOwn(schemas, collection)) return null;
  const fullConfig = await getConfig();
  let entryId = pinnedEntryId(schemas[collection]);
  if (entryId !== null && isObjectFile(fullConfig.paths.projectRoot, schemas[collection].loaderFilePath)) entryId = null;
  if (entryId === null && !configuredSingletons(fullConfig, schemas).includes(collection)) return null;

  const slugs = entries ?? await listSlugs(collection);
  if (entryId !== null) {
    const exists = slugs.includes(entryId);
    return { entryId, canCreate: !exists, keep: exists ? [entryId] : [] };
  }
  const canCreate = slugs.length === 0;
  if (!fullConfig.i18n?.enabled || schemas[collection].loaderType === 'file') {
    return { entryId: null, canCreate, keep: slugs.length === 1 ? [...slugs] : [] };
  }
  const lastFile = lastFileNeeded(await translationsOf(collection, slugs, fullConfig.i18n.locales), fullConfig.i18n.defaultLocale);
  return { entryId: null, canCreate, keep: lastFile ? [lastFile.slug] : [], ...(lastFile ? { keepLocale: lastFile.locale } : {}) };
}

/**
 * Every file of a collection's entries. A file with no language in its name
 * (`locale: null`) is the default language's too.
 * @returns {Promise<Array<{slug: string, locale: string|null}>>}
 */
async function translationsOf(collection, slugs, locales) {
  const files = await Promise.all(slugs.map(async (slug) => {
    const available = await getAvailableLocales(collection, slug, locales);
    return [...(await contentExists(collection, slug, null) ? [null] : []), ...available].map((locale) => ({ slug, locale }));
  }));
  return files.flat();
}

/** The one file a single-entry collection cannot lose, or null while others would do. */
function lastFileNeeded(files, defaultLocale) {
  const inDefaultLanguage = files.filter(({ locale }) => locale === null || locale === defaultLocale);
  const candidates = inDefaultLanguage.length > 0 ? inDefaultLanguage : files;
  return candidates.length === 1 ? candidates[0] : null;
}

// What may be created or deleted is decided from the entries there are, so
// the decision and the write it allows are one step. The store runs the guard
// just before the write, holding the checkout, so no publish comes between;
// and the writes run one at a time per collection, since two entries can be
// two files, each with a queue of its own. The queue is never held inside a
// checkout hold: waiting there for a write that waits for the checkout would
// deadlock with a publish.
const oneAtATime = createTaskQueue();

/** Thrown by a guard, so the store does not write. */
class WriteRefused extends Error {}

/** `write(guard)`, where the guard refuses if `refusalOf()` says why not. */
async function writeUnlessRefused(collection, refusalOf, write) {
  if ((await singletonOf(collection, [])) === null) return { refusal: null, result: await write() };
  const guard = async () => {
    const refusal = await refusalOf();
    if (refusal) throw new WriteRefused(refusal);
  };
  try {
    return { refusal: null, result: await oneAtATime(collection, () => write(guard)) };
  } catch (error) {
    if (error instanceof WriteRefused) return { refusal: error.message, result: null };
    throw error;
  }
}

/**
 * Run a save, unless it would add an entry a single-entry collection may not
 * hold. Saving an entry already there (a stray one, a translation) is allowed.
 * @template Result
 * @param {string} collection
 * @param {string} slug
 * @param {(guard?: () => Promise<void>) => Promise<Result>} save - passes the
 *   guard on to the store's writeContent
 * @returns {Promise<{refusal: string|null, result: Result|null}>} `refusal` is
 *   why nothing was written
 */
export function saveUnlessRefused(collection, slug, save) {
  return writeUnlessRefused(collection, async () => {
    const slugs = await listSlugs(collection);
    if (slugs.includes(slug)) return null;
    const singleton = await singletonOf(collection, slugs);
    if (!singleton) return null;
    return singleton.canCreate && (singleton.entryId === null || singleton.entryId === slug) ? null : CREATE_REFUSED;
  }, save);
}

/**
 * Run the deletion of an entry (on a site with translations, of its file in
 * `locale`), unless a single-entry collection needs it. See saveUnlessRefused.
 */
export function deleteUnlessRefused(collection, slug, locale, remove) {
  return writeUnlessRefused(collection, async () => {
    const singleton = await singletonOf(collection);
    if (!singleton?.keep.includes(slug)) return null;
    return singleton.keepLocale === undefined || singleton.keepLocale === locale ? DELETE_REFUSED : null;
  }, remove);
}
