/**
 * Collections API Router
 * Endpoints for discovering and listing content collections
 */

import express from 'express';
import {
  getAllCollections,
  getCollectionEntries,
  getCollectionEntriesWithPreview,
  getCollectionEntriesWithLocales,
  getCollectionSchema,
  getCollectionUsedByBlocks,
} from '../utils/collections.js';
import { getConfig } from '../config.js';
import { detectPreviewRoutes } from '../utils/routes.js';
import { discoverStaticPages } from '../utils/page-discovery.js';
import { enrichSchemaWithBlockTypes } from '../utils/block-types.js';
import { isContentPathError } from '../utils/glob-files.js';
import { singletonOf } from '../utils/singletons.js';

/** An undeclared collection name is a 400 that names no server path. */
function refusedCollection(error, res) {
  if (!isContentPathError(error)) return false;
  res.status(400).json({ success: false, error: 'Invalid collection', message: error.message });
  return true;
}

const router = express.Router();

/**
 * GET /api/collections
 * Get all collections with their metadata
 * Includes i18n configuration for frontend locale handling
 * Includes auto-detected preview routes for each collection
 */
router.get('/', async (req, res) => {
  try {
    const fullConfig = await getConfig();
    const i18nConfig = fullConfig.i18n || { enabled: false };

    const collections = await getAllCollections();

    // Detect preview routes for collections
    const detectedRoutes = await detectPreviewRoutes();
    const userRoutes = fullConfig.preview?.routes || {};

    // Add preview route to each collection
    const collectionsWithRoutes = await Promise.all(collections.map(async (collection) => ({
      ...collection,
      // User config takes precedence over auto-detected
      previewRoute: userRoutes[collection.name] || detectedRoutes[collection.name] || null,
      // Null, or what a single-entry collection lets the editor create and delete.
      singleton: await singletonOf(collection.name, collection.entries),
    })));

    // Discover static pages from src/pages/
    const staticPages = await discoverStaticPages(fullConfig.paths?.projectRoot || process.cwd());

    res.json({
      success: true,
      collections: collectionsWithRoutes,
      pages: staticPages,
      i18n: {
        enabled: i18nConfig.enabled,
        defaultLocale: i18nConfig.defaultLocale,
        locales: i18nConfig.locales,
      },
    });
  } catch (error) {
    console.error('Error fetching collections:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch collections',
      message: 'The collections could not be read; see the server log.',
    });
  }
});

/**
 * GET /api/collections/:collectionName
 * Get details about a specific collection
 */
router.get('/:collectionName', async (req, res) => {
  try {
    const { collectionName } = req.params;

    const entries = await getCollectionEntries(collectionName);
    const { type, schema, discriminatedUnions } = await getCollectionSchema(collectionName);

    // Convert discriminatedUnions to blockTypes format for form-generator
    const enrichedSchema = enrichSchemaWithBlockTypes(schema, discriminatedUnions);

    // Which block types reference this collection — schema-derived, so no
    // need to list every other collection's entries here.
    const usedByBlocks = await getCollectionUsedByBlocks(collectionName);

    res.json({
      success: true,
      collection: {
        name: collectionName,
        type,
        entries,
        entryCount: entries.length,
        schema: enrichedSchema,
        discriminatedUnions,
        usedByBlocks,
      },
    });
  } catch (error) {
    if (refusedCollection(error, res)) return;
    console.error(`Error fetching collection ${req.params.collectionName}:`, error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch collection',
      message: 'This collection could not be read; see the server log.',
    });
  }
});

/**
 * GET /api/collections/:collectionName/entries
 * Get list of entry slugs for a collection
 */
router.get('/:collectionName/entries', async (req, res) => {
  try {
    const { collectionName } = req.params;
    const { preview } = req.query;

    // If preview=true, return entries with preview data
    if (preview === 'true') {
      const entries = await getCollectionEntriesWithPreview(collectionName);
      return res.json({
        success: true,
        collection: collectionName,
        entries,
        count: entries.length,
      });
    }

    // Default: return just slugs
    const entries = await getCollectionEntries(collectionName);

    res.json({
      success: true,
      collection: collectionName,
      entries,
      count: entries.length,
    });
  } catch (error) {
    if (refusedCollection(error, res)) return;
    console.error(`Error fetching entries for ${req.params.collectionName}:`, error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch entries',
      message: "This collection's entries could not be read; see the server log.",
    });
  }
});

/**
 * GET /api/collections/:collectionName/entries-with-locales
 * Get entries with their available locales (for i18n sites)
 * Returns which locales exist for each entry
 */
router.get('/:collectionName/entries-with-locales', async (req, res) => {
  try {
    const { collectionName } = req.params;
    const fullConfig = await getConfig();

    if (!fullConfig.i18n?.enabled) {
      return res.status(400).json({
        success: false,
        error: 'i18n is not enabled',
        message: 'This endpoint requires i18n to be enabled in astroadmin.config.js',
      });
    }

    const entries = await getCollectionEntriesWithLocales(
      collectionName,
      fullConfig.i18n.locales
    );

    res.json({
      success: true,
      collection: collectionName,
      entries,
      locales: fullConfig.i18n.locales,
      count: entries.length,
    });
  } catch (error) {
    if (refusedCollection(error, res)) return;
    console.error(`Error fetching entries with locales for ${req.params.collectionName}:`, error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch entries',
      message: "This collection's entries could not be read; see the server log.",
    });
  }
});

export default router;
