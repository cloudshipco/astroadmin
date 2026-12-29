/**
 * Content API Router
 * CRUD operations for content entries
 */

import express from 'express';
import { parseSaveOrder } from '../utils/save-order.js';
import {
  readContent,
  writeContent,
  deleteContent,
  contentExists,
} from '../utils/content.js';
import { validateStoredEntry, dropRefusedBlanks } from '../utils/content-validation.js';
import { loadSchemas } from '../utils/collections.js';
import { getConfig } from '../config.js';
import { ContentPathError, isContentPathError } from '../utils/glob-files.js';
import { deleteUnlessRefused, saveUnlessRefused } from '../utils/singletons.js';

const router = express.Router();

/**
 * Answer a refused path (undeclared collection, malformed slug, a file outside
 * its collection) with a 400 whose message names no server path.
 * @returns {boolean} true when the response was sent
 */
function refusedPath(error, res) {
  if (!isContentPathError(error)) return false;
  res.status(400).json({ success: false, error: 'Invalid content path', message: error.message });
  return true;
}

/**
 * Extract locale from request query param
 * Returns null if i18n is disabled or no valid locale specified. A file()
 * collection keeps every entry in one file, with no file per language: a
 * translation of one would overwrite (or delete) the entry itself, so asking
 * for a language other than the default is refused.
 * @param {Request} req - Express request
 * @returns {Promise<string|null>} - Locale code or null
 */
async function getLocaleFromRequest(req) {
  const fullConfig = await getConfig();

  // If i18n is disabled, always return null
  if (!fullConfig.i18n?.enabled) {
    return null;
  }

  const locale = req.query.locale;

  // Validate locale is in configured list
  if (locale && fullConfig.i18n.locales.includes(locale)) {
    if (locale !== fullConfig.i18n.defaultLocale && (await loadSchemas())[req.params.collection]?.loaderType === 'file') {
      throw new ContentPathError('The entries of this collection have no translations');
    }
    return locale;
  }

  // Return default locale if none specified
  return fullConfig.i18n.defaultLocale;
}

/**
 * Check a stored entry against its collection schema. After a save, the save
 * has already succeeded and stays saved (an autosave of a half-finished edit must
 * reach disk); the result only tells the editor what the build would reject.
 * Publish is where invalid content is refused.
 * @returns {Promise<import('../utils/content-validation.js').EntryValidation>}
 */
async function validateSavedEntry(collection, slug, locale) {
  try {
    return await validateStoredEntry(collection, slug, locale);
  } catch (error) {
    console.error(`Could not check ${collection}/${slug} against its schema:`, error);
    return { status: 'unchecked', issues: [], reason: UNCHECKED_REASON };
  }
}

const UNCHECKED_REASON = 'This entry could not be checked against its schema; see the server log.';

/**
 * The data a save writes: as sent, less the "" values inside blocks that the
 * editor named (`blankOptionals`) and the site's own zod refuses at exactly
 * their paths (dropRefusedBlanks, #70). Without the schemas, everything is
 * written as sent: the save never fails for this.
 * @param {string} collection
 * @param {*} data
 * @param {*} candidates - the request's `blankOptionals` (untrusted)
 */
async function dataToWrite(collection, data, candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return data;
  try {
    const schemas = await loadSchemas();
    if (!Object.hasOwn(schemas, collection)) return data;
    return await dropRefusedBlanks(schemas[collection], data, candidates);
  } catch (error) {
    console.error(`Could not check ${collection}'s blank optionals against its schema; saving them as sent:`, error);
    return data;
  }
}

/** The 404 for an entry that does not exist, built from the request, not the error. */
function notFoundMessage(req) {
  return `Content not found: ${req.params.collection}/${req.params.slug}`;
}

/**
 * The body part of a save. A request with NO `body` key says nothing about the
 * body, so the store keeps the stored one (an explicit `body: ''` still clears
 * it). Without this a client that omitted the body, as the editor did for a
 * schema with `blocks`, deleted the entry's markdown on every save.
 *
 * The store reads the stored body itself, inside the file's write queue
 * (`keepStoredBody`). Reading it here, before queueing, let a concurrent save
 * that wrote a new body land in between, and this save then wrote the old
 * body back.
 * @param {Object} requestBody - the parsed request body
 * @returns {{body?: string, keepStoredBody?: boolean}}
 */
function bodyToWrite(requestBody) {
  if (Object.prototype.hasOwnProperty.call(requestBody, 'body')) return { body: requestBody.body };
  return { keepStoredBody: true };
}

/**
 * The fields of a stored entry an editor is sent. Named, never spread: the
 * store's result also carries the file's absolute server path (`filePath`, and
 * `deleted` on a delete), which is not the editor's to see.
 * @param {{type: string, data: *, body: string|null, locale: string|null}} content
 */
function entryForEditor(content) {
  return { locale: content.locale, type: content.type, data: content.data, body: content.body };
}

/**
 * Saves of each entry still being received or written, by request path and
 * locale (#103). A save sent as a page is left (keepalive) can still be
 * arriving when that page's reload reads the entry; a read waits for it, or
 * the reloaded form would be bound to the old values and its next save would
 * write them back.
 * @type {Map<string, Set<Promise<void>>>}
 */
const savesInProgress = new Map();
const saveKey = (req) => `${req.baseUrl}${req.path}\0${typeof req.query.locale === 'string' ? req.query.locale : ''}`;
// A read waits this long at most: saves are registered as they arrive, before
// sign-in, so a slow anonymous upload must not hold reads of an entry.
const READ_WAIT_MS = 10_000;

/**
 * Register a POST or PUT of an entry until its response is sent. Mounted at
 * the app level before the body is read, so a save counts from the moment it
 * arrives.
 */
export function trackEntrySaves(req, res, next) {
  if (req.method !== 'POST' && req.method !== 'PUT') return next();
  const key = saveKey(req);
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const saves = savesInProgress.get(key) ?? new Set();
  saves.add(done);
  savesInProgress.set(key, saves);
  const release = () => {
    saves.delete(done);
    if (saves.size === 0 && savesInProgress.get(key) === saves) savesInProgress.delete(key);
    finish();
  };
  res.once('finish', release);
  res.once('close', release);
  next();
}

/**
 * GET /api/content/:collection/:slug
 * Read a content entry
 * Query params: ?locale=en (optional, uses default locale if i18n enabled)
 */
router.get('/:collection/:slug', async (req, res) => {
  try {
    const pendingSaves = savesInProgress.get(saveKey(req));
    if (pendingSaves) {
      let timer;
      await Promise.race([Promise.all(pendingSaves), new Promise((resolve) => { timer = setTimeout(resolve, READ_WAIT_MS); })]);
      clearTimeout(timer);
    }
    const { collection, slug } = req.params;
    const locale = await getLocaleFromRequest(req);

    const content = await readContent(collection, slug, locale);

    res.json({
      success: true,
      collection,
      slug,
      ...entryForEditor(content),
      // An entry already broken on disk says so as soon as it is opened.
      validation: await validateSavedEntry(collection, slug, locale),
    });
  } catch (error) {
    if (refusedPath(error, res)) return;
    console.error(`Error reading content ${req.params.collection}/${req.params.slug}:`, error);

    if (error.message.includes('not found')) {
      res.status(404).json({
        success: false,
        error: 'Content not found',
        message: notFoundMessage(req),
      });
    } else {
      res.status(500).json({
        success: false,
        error: 'Failed to read content',
        message: 'This entry could not be read; see the server log.',
      });
    }
  }
});

/**
 * POST /api/content/:collection/:slug
 * Create or update a content entry
 * Query params: ?locale=en (optional, uses default locale if i18n enabled)
 */
router.post('/:collection/:slug', async (req, res) => {
  try {
    const { collection, slug } = req.params;
    const { data, type } = req.body;
    const locale = await getLocaleFromRequest(req);

    // Validate request
    if (!data) {
      return res.status(400).json({
        success: false,
        error: 'Missing required field: data',
      });
    }

    const dataToStore = await dataToWrite(collection, data, req.body.blankOptionals);

    // Write content. A single-entry collection takes no second entry (#106).
    const { refusal, result } = await saveUnlessRefused(collection, slug, (guard) => writeContent(collection, slug, {
      data: dataToStore,
      ...bodyToWrite(req.body),
      type: type || 'content',
      saveOrder: parseSaveOrder(req.body.saveOrder),
      guard,
    }, locale));
    if (refusal) return res.status(409).json({ success: false, error: 'Entry not created', message: refusal });

    res.json({
      success: true,
      collection,
      slug,
      locale: result.locale,
      // This page had a newer save of the entry written already (save-order.js):
      // that save reports on the entry, so this one is not validated.
      superseded: result.superseded === true,
      validation: result.superseded ? null : await validateSavedEntry(collection, slug, locale),
      message: 'Content saved successfully',
    });
  } catch (error) {
    if (refusedPath(error, res)) return;
    console.error(`Error writing content ${req.params.collection}/${req.params.slug}:`, error);
    res.status(500).json({
      success: false,
      error: 'Failed to write content',
      message: 'This entry could not be saved; see the server log.',
    });
  }
});

/**
 * PUT /api/content/:collection/:slug
 * Update a content entry (alias for POST)
 * Query params: ?locale=en (optional, uses default locale if i18n enabled)
 */
router.put('/:collection/:slug', async (req, res) => {
  try {
    const { collection, slug } = req.params;
    const { data, type } = req.body;
    const locale = await getLocaleFromRequest(req);

    // Check if content exists
    const exists = await contentExists(collection, slug, locale);
    if (!exists) {
      const localeHint = locale ? ` (${locale})` : '';
      return res.status(404).json({
        success: false,
        error: 'Content not found',
        message: `Cannot update non-existent content: ${collection}/${slug}${localeHint}`,
      });
    }

    // Write content. The entry may have been deleted since the check above, and
    // then this would create it, which a single-entry collection may refuse.
    const dataToStore = await dataToWrite(collection, data, req.body.blankOptionals);
    const { refusal, result } = await saveUnlessRefused(collection, slug, (guard) => writeContent(collection, slug, {
      data: dataToStore,
      ...bodyToWrite(req.body),
      type: type || 'content',
      saveOrder: parseSaveOrder(req.body.saveOrder),
      guard,
    }, locale));
    if (refusal) return res.status(409).json({ success: false, error: 'Entry not created', message: refusal });

    res.json({
      success: true,
      collection,
      slug,
      locale: result.locale,
      // This page had a newer save of the entry written already (save-order.js):
      // that save reports on the entry, so this one is not validated.
      superseded: result.superseded === true,
      validation: result.superseded ? null : await validateSavedEntry(collection, slug, locale),
      message: 'Content updated successfully',
    });
  } catch (error) {
    if (refusedPath(error, res)) return;
    console.error(`Error updating content ${req.params.collection}/${req.params.slug}:`, error);
    res.status(500).json({
      success: false,
      error: 'Failed to update content',
      message: 'This entry could not be saved; see the server log.',
    });
  }
});

/**
 * DELETE /api/content/:collection/:slug
 * Delete a content entry
 * Query params: ?locale=en (optional, uses default locale if i18n enabled)
 */
router.delete('/:collection/:slug', async (req, res) => {
  try {
    const { collection, slug } = req.params;
    const locale = await getLocaleFromRequest(req);

    const { refusal, result } = await deleteUnlessRefused(collection, slug, locale, (guard) => deleteContent(collection, slug, locale, { guard }));
    if (refusal) return res.status(409).json({ success: false, error: 'Entry not deleted', message: refusal });

    res.json({
      success: true,
      collection,
      slug,
      locale: result.locale,
      message: 'Content deleted successfully',
    });
  } catch (error) {
    if (refusedPath(error, res)) return;
    console.error(`Error deleting content ${req.params.collection}/${req.params.slug}:`, error);

    if (error.message.includes('not found')) {
      res.status(404).json({
        success: false,
        error: 'Content not found',
        message: notFoundMessage(req),
      });
    } else {
      res.status(500).json({
        success: false,
        error: 'Failed to delete content',
        message: 'This entry could not be deleted; see the server log.',
      });
    }
  }
});

export default router;
