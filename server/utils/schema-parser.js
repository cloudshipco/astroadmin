/**
 * Schema Parser for AstroAdmin
 *
 * Parses Zod schemas from Astro's src/content/config.ts
 * using esbuild to bundle and zod-to-json-schema for conversion.
 */

import esbuild from 'esbuild';
import { randomUUID } from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
// Synchronous fs on purpose: the publish check parses the checked commit's
// schemas here, and under Bun 1.3.x on macOS an fs/promises call made while
// child processes come and go can lose its completion (CLAUDE.md).
import fs from 'fs';
import zodToJsonSchema from 'zod-to-json-schema';
import { parseJsonText } from './content-format.js';
import { isKeyedCollection } from './file-loader-items.js';
import { IMAGE_KEY, REFERENCE_KEY } from './schema-stand-ins.js';
import { DATE_ZOD, isDateNode } from './content-dates.js';

/**
 * The keywords this parser adds to the JSON Schema: IMAGE_MARKER (Astro's
 * image()), ENTRY_ID_MARKER (a file() entry's id) and DATE_MARKER (a real
 * date). Defined once in ui/schema-markers.js, which the editor reads too;
 * re-exported for the server modules that import them from here.
 */
import { IMAGE_MARKER, ENTRY_ID_MARKER, DATE_MARKER, DATE_TEXT_MARKER } from '../../ui/schema-markers.js';

export { IMAGE_MARKER, ENTRY_ID_MARKER, DATE_MARKER, DATE_TEXT_MARKER };

/**
 * Mark the keys a file() collection's entries can be keyed by (see
 * ENTRY_ID_MARKER): Astro's file() loader keys an item by `id ?? slug`, so
 * both `id` and `slug` are marked when declared. Which one an entry is keyed
 * by depends on the entry, not the schema (an optional id, or an id the
 * schema does not declare but the item carries), so the renderer decides per
 * entry: a marked `slug` is the identity only of an entry with no id.
 */
function markFileEntryId(jsonSchema) {
  for (const identityKey of ['id', 'slug']) {
    const identitySchema = jsonSchema?.properties?.[identityKey];
    // A z.literal is already a hidden input (form-generator's const branch).
    if (identitySchema && typeof identitySchema === 'object' && identitySchema.const === undefined) {
      identitySchema[ENTRY_ID_MARKER] = true;
    }
  }
}

/**
 * Whether a file() collection's file is an object keyed by entry id. Its KEYS
 * name the entries, so an `id` or `slug` inside one is ordinary data and is
 * not marked. A missing or unreadable file counts as a list, as the store
 * creates it.
 */
export function isObjectFile(projectRoot, loaderFilePath) {
  if (typeof loaderFilePath !== 'string') return false;
  try {
    const filePath = path.isAbsolute(loaderFilePath) ? loaderFilePath : path.resolve(projectRoot, loaderFilePath);
    return isKeyedCollection(parseJsonText(fs.readFileSync(filePath, 'utf-8')));
  } catch {
    return false;
  }
}

const STAND_INS_PATH = fileURLToPath(new URL('./schema-stand-ins.js', import.meta.url));

/**
 * What the config's bundle is built around: the zod Astro uses and the site's
 * own (resolveZod), and the image() and reference() stand-ins made from them.
 */
const STAND_INS_SHIM = `
import { z as astroZod } from 'virtual:astro-zod';
import { z as siteZod } from 'virtual:site-zod';
import { createStandIns } from ${JSON.stringify(STAND_INS_PATH)};
export { astroZod };
export const standIns = createStandIns(astroZod, siteZod);
`;

/**
 * Minimal shim for astro:content virtual module: Astro's own zod, as Astro
 * exports it, defineCollection and reference().
 */
const ASTRO_CONTENT_SHIM = `
import { astroZod, standIns } from 'virtual:stand-ins';
export { astroZod as z };
export const defineCollection = (config) => config;
export const reference = standIns.reference;
`;

// Marks a resolution of the parser's own, which its zod fallback leaves alone.
const AS_INSTALLED = { asInstalled: true };

/** The bundle's entry: the site's config, and the stand-ins it was built with. */
const entryShim = (configPath) => `
export * from ${JSON.stringify(configPath)};
export { standIns as __standIns } from 'virtual:stand-ins';
`;

/**
 * Shim for astro/loaders module (Astro 5+).
 * Provides file() and glob() loader functions that record loader metadata.
 */
const ASTRO_LOADERS_SHIM = `
export const file = (filePath, options) => ({
  _type: 'file',
  _filePath: filePath,
  _hasParser: typeof options?.parser === 'function',
});

export const glob = (options) => ({
  _type: 'glob',
  _base: options.base,
  _pattern: options.pattern,
});
`;

/**
 * Shim for astroadmin/loader. The real loader imports bun:sqlite (a Bun
 * builtin esbuild can't bundle) and opens the database, so during schema
 * parsing we replace it with a stub that only records loader metadata.
 */
const ASTROADMIN_LOADER_SHIM = `
export const astroadminLoader = (options = {}) => ({
  _type: 'db',
  _dataType: options.type,
});
`;

/**
 * Parse Astro content collection schemas from config.ts
 *
 * @param {string} projectRoot - Astro project root directory
 * @returns {Promise<Object>} - Collection schemas in JSON Schema format
 */
export async function parseAstroSchemas(projectRoot) {
  // Look for the content config file (Astro 6 convention).
  const possiblePaths = [
    path.join(projectRoot, 'src/content.config.ts'),
    path.join(projectRoot, 'src/content.config.mts'),
    path.join(projectRoot, 'src/content.config.js'),
    path.join(projectRoot, 'src/content.config.mjs'),
  ];

  const configPath = possiblePaths.find((candidate) => fs.existsSync(candidate));

  if (!configPath) {
    throw new Error(
      `No content config found. Checked:\n${possiblePaths.map(p => `  - ${p}`).join('\n')}`
    );
  }

  console.log(`📄 Found content config: ${configPath}`);

  // Bundle with esbuild
  let result;
  try {
    result = await esbuild.build({
      stdin: { contents: entryShim(configPath), resolveDir: path.dirname(configPath), loader: 'js' },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      target: 'node18',
      // Where to look for a package that a file outside the project imports.
      nodePaths: [path.join(projectRoot, 'node_modules')],
      plugins: [
        {
          name: 'astro-shims',
          setup(build) {
            // 'zod' and 'astro/zod' resolve from the file importing them, as
            // the site's build resolves them: the site's own (hoisted above
            // the site or not), and Astro's for astro/zod. A site with neither
            // installed yet still parses, with AstroAdmin's.
            const resolve = (specifier, resolveDir) => build.resolve(specifier, { resolveDir, kind: 'import-statement', pluginData: AS_INSTALLED });
            const ownZod = (specifier) => resolve(specifier.replace(/^astro\//, ''), path.dirname(STAND_INS_PATH));
            const resolveZod = async (...specifiers) => {
              for (const specifier of specifiers) {
                const found = await resolve(specifier, projectRoot);
                if (found.errors.length === 0) return { path: found.path };
              }
              return ownZod('zod');
            };
            build.onResolve({ filter: /^(?:astro\/zod|zod(?:\/.*)?)$/ }, async ({ path: specifier, resolveDir, pluginData }) => {
              if (pluginData === AS_INSTALLED) return undefined;
              const found = await resolve(specifier, resolveDir);
              return found.errors.length === 0 ? found : ownZod(specifier);
            });
            build.onResolve({ filter: /^virtual:astro-zod$/ }, () => resolveZod('astro/zod', 'zod'));
            build.onResolve({ filter: /^virtual:site-zod$/ }, () => resolveZod('zod', 'astro/zod'));

            build.onResolve({ filter: /^virtual:stand-ins$/ }, () => ({
              path: 'virtual:stand-ins',
              namespace: 'stand-ins-shim',
            }));
            build.onLoad({ filter: /.*/, namespace: 'stand-ins-shim' }, () => ({
              contents: STAND_INS_SHIM,
              loader: 'js',
              resolveDir: projectRoot,
            }));

            // Intercept astro:content import
            build.onResolve({ filter: /^astro:content$/ }, () => ({
              path: 'astro:content',
              namespace: 'astro-content-shim',
            }));

            // Intercept astro/loaders import (Astro 5+)
            build.onResolve({ filter: /^astro\/loaders$/ }, () => ({
              path: 'astro/loaders',
              namespace: 'astro-loaders-shim',
            }));

            // Intercept astroadmin/loader import (DB-backed collections)
            build.onResolve({ filter: /^astroadmin\/loader$/ }, () => ({
              path: 'astroadmin/loader',
              namespace: 'astroadmin-loader-shim',
            }));

            // Provide astro:content shim
            build.onLoad({ filter: /.*/, namespace: 'astro-content-shim' }, () => ({
              contents: ASTRO_CONTENT_SHIM,
              loader: 'js',
              resolveDir: projectRoot,
            }));

            // Provide astro/loaders shim
            build.onLoad({ filter: /.*/, namespace: 'astro-loaders-shim' }, () => ({
              contents: ASTRO_LOADERS_SHIM,
              loader: 'js',
              resolveDir: projectRoot,
            }));

            // Provide astroadmin/loader shim
            build.onLoad({ filter: /.*/, namespace: 'astroadmin-loader-shim' }, () => ({
              contents: ASTROADMIN_LOADER_SHIM,
              loader: 'js',
              resolveDir: projectRoot,
            }));
          },
        },
      ],
    });
  } catch (error) {
    throw new Error(`Failed to bundle config.ts: ${error.message}`);
  }

  if (!result.outputFiles || result.outputFiles.length === 0) {
    throw new Error('esbuild produced no output');
  }

  // Write temp file inside the project so it can resolve node_modules
  // This allows the dynamic import to find 'zod' from the project's dependencies
  const cacheDir = path.join(projectRoot, 'node_modules', '.cache', 'astroadmin');
  fs.mkdirSync(cacheDir, { recursive: true });
  // Unique per parse, in this process and across processes sharing the folder:
  // a name two parses share is overwritten or removed mid-import, and since a
  // module is cached by its path the later parse could get the earlier one's
  // schemas.
  const tempPath = path.join(cacheDir, `schema-${process.pid}-${randomUUID()}.mjs`);

  try {
    fs.writeFileSync(tempPath, result.outputFiles[0].text);

    // Dynamic import the bundled module
    const module = await import(tempPath);

    if (!module.collections) {
      throw new Error(
        'config.ts does not export "collections". Make sure you have:\n' +
        '  export const collections = { ... };'
      );
    }

    // Built with the zods in the bundle, so they fit the config's schemas.
    const standIns = module.__standIns;
    const { image: imageHelper, zod4Copies } = standIns;
    standIns.serialize = (schema) => {
      const { $schema, ...jsonSchema } = toJsonSchema(schema, zod4Copies);
      return jsonSchema;
    };

    // Convert each collection's Zod schema to JSON Schema
    const schemas = {};
    // References resolve against the collections this config declares.
    const declaredCollections = new Set(Object.keys(module.collections));

    console.log(`📋 Found ${Object.keys(module.collections).length} collections: ${Object.keys(module.collections).join(', ')}`);

    for (const [name, collection] of Object.entries(module.collections)) {
      // Get loader type if available (from our shim)
      const loaderType = collection.loader?._type || 'glob'; // default to glob
      const loaderFilePath = collection.loader?._filePath;
      const loaderHasParser = collection.loader?._hasParser === true;
      const loaderBase = collection.loader?._base;
      const loaderPattern = collection.loader?._pattern;

      console.log(`   Processing "${name}" (loader: ${loaderType}, has schema: ${!!collection.schema})`);

      // Resolve the schema - it might be a function that needs to be called
      let zodSchema = collection.schema;

      if (typeof zodSchema === 'function') {
        // Call the schema function with helpers (image, etc.)
        try {
          zodSchema = zodSchema({ image: imageHelper });
        } catch (err) {
          console.warn(`⚠️  Failed to evaluate schema function for "${name}": ${err.message}`);
          zodSchema = null;
        }
      }

      // Collections without explicit schemas get an empty schema
      // (they still have entries, just no frontmatter validation)
      if (!zodSchema) {
        console.log(`📝 Collection "${name}" has no explicit schema (using empty schema)`);
        schemas[name] = {
          name,
          type: collection.type || collection.loader?._dataType || (loaderType === 'file' ? 'data' : 'content'),
          loaderType,
          loaderFilePath,
          loaderHasParser,
          loaderBase,
          loaderPattern,
          schema: { type: 'object', properties: {} },
          discriminatedUnions: [],
          blockCollectionRefs: {},
        };
        continue;
      }

      try {
        // Convert Zod schema to JSON Schema (zod 3 and zod 4 — see toJsonSchema)
        const jsonSchema = toJsonSchema(zodSchema, zod4Copies);
        if (loaderType === 'file' && !isObjectFile(projectRoot, loaderFilePath)) markFileEntryId(jsonSchema);

        // Find discriminated unions for block UI
        const discriminatedUnions = findDiscriminatedUnions(zodSchema, zod4Copies);

        // Mark every reference field with its target collection, in the
        // entry schema and in each block's own schema (the block editor
        // renders from those).
        annotateReferences(jsonSchema, declaredCollections);
        for (const union of discriminatedUnions) {
          for (const option of union.options) annotateReferences(option.schema, declaredCollections);
        }

        // Detect which collections this schema's blocks reference
        const blockCollectionRefs = detectBlockCollectionReferences(
          discriminatedUnions,
          declaredCollections
        );

        schemas[name] = {
          name,
          type: collection.type || collection.loader?._dataType || (loaderType === 'file' ? 'data' : 'content'),
          loaderType,
          loaderFilePath, // For file() loader: the JSON file path
          loaderHasParser, // For file() loader: it was given its own parser
          loaderBase, // For glob() loader: the base directory
          loaderPattern, // For glob() loader: the match pattern(s)
          schema: jsonSchema,
          discriminatedUnions,
          blockCollectionRefs,
          // Store raw Zod schema for advanced introspection
          _zodSchema: zodSchema,
        };

        console.log(`✅ Parsed schema for "${name}" (${discriminatedUnions.length} discriminated unions)`);
      } catch (error) {
        console.error(`❌ Failed to parse schema for "${name}":`, error.message);
        throw error;
      }
    }

    return schemas;
  } finally {
    // Clean up temp file
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // A leftover bundle is harmless: no later parse uses its name.
    }
  }
}

/**
 * Recursively find discriminated unions in a Zod schema.
 * These are used for the block editor UI.
 *
 * @param {Object} schema - Zod schema
 * @param {Object[]} zod4Copies - see toJsonSchema
 * @param {string[]} path - Current path in schema
 * @returns {Array} - List of discriminated unions found
 */
/**
 * Convert a Zod schema to JSON Schema, tolerant of zod 3 and zod 4.
 *
 * Astro 6 depends on zod 4, whose internals differ from zod 3 — and the
 * external `zod-to-json-schema` package does NOT understand zod 4 (it silently
 * returns an empty schema, which would render admin forms with no fields). zod
 * 4 ships a native serializer instead. We prefer the schema's OWN native
 * `.toJSONSchema()` method so the serializer always matches the zod copy that
 * built the schema (the site's bundled zod), and fall back to the package for
 * zod 3, which has no native serializer.
 *
 * Options for the zod 4 path:
 *   - reused: 'inline'        inline reused subschemas (no $ref/$defs), matching
 *                             the old `$refStrategy: 'none'` behaviour the UI expects
 *   - unrepresentable: 'any'  emit {} for JSON-unrepresentable types (e.g.
 *                             z.coerce.date()) instead of throwing
 *   - io: 'input'             describe the editable INPUT shape (defaults optional)
 *   - override                a date (z.date(), z.coerce.date()) becomes
 *                             {type: 'string', format: 'date'}. Left as {} it
 *                             rendered as a date input only when its NAME looked
 *                             like a date (`publishDate`), and as a textarea
 *                             otherwise (`joined`). zod 3's serializer already
 *                             emits a date format.
 *                             It is also marked `x-astroadmin-date: true` (zod 3:
 *                             markZod3StandIns), the only thing that tells it from
 *                             a string with a date format (z.iso.date()), and
 *                             DATE_TEXT_MARKER when it takes date text as well
 *                             (a z.preprocess() has it whatever it wraps). Each
 *                             date node also holds its zod schema (DATE_ZOD).
 *                             The image() and reference() stand-ins are marked
 *                             here too, from their definition's keys, which
 *                             every schema derived from them keeps.
 *
 * @param {Object} zodSchema
 * @param {Object[]} zod4Copies - the zod 4 copies in the bundle (Astro's, and
 *   the site's own when that is another). Some releases keep their own
 *   descriptions and .meta() per copy, so what a serialiser does not find in
 *   its own is looked for in the other's
 */
function toJsonSchema(zodSchema, zod4Copies) {
  if (typeof zodSchema?.toJSONSchema === 'function') {
    const registries = [...new Set(zod4Copies.map((z) => z.globalRegistry))];
    // The serialiser copies its nodes as JSON text, so each is numbered here
    // and given its zod schema afterwards.
    const dateZods = [];
    const jsonSchema = zodSchema.toJSONSchema({
      reused: 'inline',
      unrepresentable: 'any',
      io: 'input',
      override: (ctx) => {
        if (ctx.zodSchema?._zod?.def?.type === 'date') {
          ctx.jsonSchema.type = 'string';
          ctx.jsonSchema.format = 'date';
          ctx.jsonSchema[DATE_MARKER] = true;
          if (ctx.zodSchema._zod.def.coerce === true) ctx.jsonSchema[DATE_TEXT_MARKER] = true;
        }
        // z.preprocess() is a pipe out of a transform.
        if (ctx.zodSchema?._zod?.def?.in?._zod?.def?.type === 'transform') ctx.jsonSchema[DATE_TEXT_MARKER] = true;
        // A wrapper's node starts as its inner one's: the outermost number wins.
        if (isDateNode(ctx.jsonSchema)) ctx.jsonSchema[DATE_NUMBER] = dateZods.push(ctx.zodSchema) - 1;
        if (registries.length > 1) {
          for (const registry of registries) {
            const { id, ...metadata } = registry.get(ctx.zodSchema) ?? {};
            for (const [key, value] of Object.entries(metadata)) ctx.jsonSchema[key] ??= value;
          }
        }
        const definition = ctx.zodSchema?._zod?.def;
        if (definition?.[IMAGE_KEY] === true) {
          ctx.jsonSchema[IMAGE_MARKER] = true;
          ctx.jsonSchema.description ??= 'Image path';
        }
        if (definition?.[REFERENCE_KEY]) ctx.jsonSchema.referenceCollection = definition[REFERENCE_KEY];
      },
    });
    attachDateZods(jsonSchema, dateZods);
    return jsonSchema;
  }
  // Only a .strict() object is closed (additionalProperties: false). The
  // package closes a plain z.object() too, which accepts other keys and strips
  // them: a save then dropped keys the site allows, as zod 4's did not.
  const jsonSchema = zodToJsonSchema(zodSchema, { $refStrategy: 'none', errorMessages: true, removeAdditionalStrategy: 'strict' });
  markZod3StandIns(zodSchema, jsonSchema);
  return jsonSchema;
}

const DATE_NUMBER = 'dateZodNumber';

/** Give each numbered date node its zod schema (DATE_ZOD) in place of the number. */
function attachDateZods(node, dateZods) {
  if (!node || typeof node !== 'object') return;
  if (Object.hasOwn(node, DATE_NUMBER)) {
    node[DATE_ZOD] = dateZods[node[DATE_NUMBER]];
    delete node[DATE_NUMBER];
  }
  for (const child of Object.values(node)) attachDateZods(child, dateZods);
}

/**
 * zod 3 has no serializer override, so walk the zod schema beside its JSON
 * Schema (as zod-to-json-schema lays it out) and mark the ZodDate nodes and
 * the image() and reference() stand-ins (their _def keys): through the
 * wrappers (optional, nullable, default, catch, effects, branded, readonly,
 * lazy, a pipeline's input), union and discriminated-union branches,
 * intersections, objects, records, arrays and tuples. zod 4 needs none of
 * this: its serializer's override marks each node wherever it sits.
 *
 * A walk rather than zod-to-json-schema's postProcess hook: its nullable
 * conversion of a primitive (`image().nullable()` -> `{type: ['string',
 * 'null']}`) never runs the inner node's hook, so the image mark was lost.
 * Where a wrapper collapses into its inner node like that, the inner schema
 * is walked against the wrapper's node, which then carries the mark.
 */
function markZod3StandIns(zodSchema, jsonNode, depth = 0) {
  if (!zodSchema?._def || !jsonNode || typeof jsonNode !== 'object' || depth > 64) return;
  markZod3Node(zodSchema, jsonNode, depth);
  // After the schemas it wraps, which may share its node: the outermost stays.
  if (isDateNode(jsonNode)) jsonNode[DATE_ZOD] = zodSchema;
}

function markZod3Node(zodSchema, jsonNode, depth) {
  const def = zodSchema._def;
  const next = (childSchema, childNode) => markZod3StandIns(childSchema, childNode, depth + 1);
  if (def[IMAGE_KEY] === true) {
    jsonNode[IMAGE_MARKER] = true;
    jsonNode.description ??= 'Image path';
  }
  if (typeof def[REFERENCE_KEY] === 'string') {
    // The stand-in's own union is collapsed by annotateReferences.
    jsonNode.referenceCollection = def[REFERENCE_KEY];
    return;
  }
  // Branches of a union-like node, paired with the zod schemas by position.
  // zod-to-json-schema keeps a union's options in order as anyOf; when it
  // collapses primitives into `type: [...]` there is no branch to mark. Then
  // a union of one option and null (`z.union([image(), z.null()])`) is that
  // option, nullable; any other collapsed union is left unmarked (an
  // `image() | string` field is not only an image).
  const pairBranches = (options, branches) => {
    if (Array.isArray(branches) && branches.length === options.length) {
      options.forEach((option, index) => next(option, branches[index]));
      return;
    }
    if (branches) return;
    const nonNull = options.filter((option) => option?._def?.typeName !== 'ZodNull');
    if (nonNull.length === 1) next(nonNull[0], jsonNode);
  };
  switch (def.typeName) {
    case 'ZodDate':
      jsonNode[DATE_MARKER] = true;
      if (def.coerce === true) jsonNode[DATE_TEXT_MARKER] = true;
      return;
    case 'ZodOptional': {
      // At the root, an optional serialises as anyOf [{not: {}}, inner].
      const branches = jsonNode.anyOf;
      const wrapped = Array.isArray(branches) && branches.length === 2
        && branches[0] && typeof branches[0] === 'object' && 'not' in branches[0];
      next(def.innerType, wrapped ? branches[1] : jsonNode);
      return;
    }
    case 'ZodDefault':
    case 'ZodCatch':
    case 'ZodReadonly':
      next(def.innerType, jsonNode);
      return;
    case 'ZodBranded':
      next(def.type, jsonNode);
      return;
    case 'ZodLazy':
      next(typeof def.getter === 'function' ? def.getter() : null, jsonNode);
      return;
    case 'ZodNullable': {
      const member = (jsonNode.anyOf || []).find((m) => m?.type !== 'null');
      next(def.innerType, member || jsonNode);
      return;
    }
    case 'ZodEffects':
      next(def.schema, jsonNode);
      if (def.effect?.type === 'preprocess') jsonNode[DATE_TEXT_MARKER] = true;
      return;
    case 'ZodPipeline':
      // The stored value is the pipeline's INPUT; allOf [in, out].
      next(def.in, Array.isArray(jsonNode.allOf) ? jsonNode.allOf[0] : jsonNode);
      return;
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion': {
      // zod 3 keeps both kinds' options as an array, serialised in order.
      const options = def.options;
      if (!Array.isArray(options)) return;
      const branches = jsonNode.anyOf || jsonNode.oneOf;
      // A one-option union serialises as that option itself.
      if (!branches && options.length === 1) next(options[0], jsonNode);
      else pairBranches(options, branches);
      return;
    }
    case 'ZodIntersection':
      if (Array.isArray(jsonNode.allOf) && jsonNode.allOf.length === 2) {
        next(def.left, jsonNode.allOf[0]);
        next(def.right, jsonNode.allOf[1]);
      }
      return;
    case 'ZodObject': {
      const shape = typeof def.shape === 'function' ? def.shape() : def.shape;
      for (const [key, child] of Object.entries(shape || {})) {
        next(child, jsonNode.properties?.[key]);
      }
      return;
    }
    case 'ZodRecord':
      next(def.valueType, jsonNode.additionalProperties);
      return;
    case 'ZodArray':
      next(def.type, jsonNode.items);
      return;
    case 'ZodTuple':
      if (Array.isArray(jsonNode.items)) def.items.forEach((item, index) => next(item, jsonNode.items[index]));
      return;
    default:
  }
}

/**
 * Normalise zod 3 vs zod 4 schema internals into a uniform node, or null for a
 * non-schema value. zod 3 exposes `_def` (with a `typeName` string); zod 4
 * exposes `_zod.def` (with a `type` string) and distinguishes some kinds by
 * constructor name (e.g. ZodDiscriminatedUnion, which shares type 'union').
 */
function zodInternals(schema) {
  if (!schema) return null;
  if (schema._zod?.def) {
    return { version: 4, def: schema._zod.def, ctor: schema.constructor?.name };
  }
  if (schema._def) {
    return { version: 3, def: schema._def, ctor: schema._def.typeName };
  }
  return null;
}

/** Uniform kind string ('object'|'array'|'literal'|'optional'|'nullable'|'default'|'discriminatedUnion'|…). */
function zodKind(node) {
  if (!node) return null;
  if (node.version === 4) {
    if (node.def.type === 'union' && node.ctor === 'ZodDiscriminatedUnion') {
      return 'discriminatedUnion';
    }
    return node.def.type;
  }
  switch (node.def.typeName) {
    case 'ZodDiscriminatedUnion': return 'discriminatedUnion';
    case 'ZodObject': return 'object';
    case 'ZodArray': return 'array';
    case 'ZodLiteral': return 'literal';
    case 'ZodOptional': return 'optional';
    case 'ZodNullable': return 'nullable';
    case 'ZodDefault': return 'default';
    default: return node.def.typeName;
  }
}

/** Object field map. zod 4 `def.shape` is a plain object; zod 3's is a function. */
function zodObjectShape(node) {
  const shape = node.def.shape;
  return typeof shape === 'function' ? shape() : shape;
}

/** Array element schema (zod 4: def.element; zod 3: def.type). */
function zodArrayElement(node) {
  return node.version === 4 ? node.def.element : node.def.type;
}

/** Literal value (zod 4 stores values in def.values[]; zod 3 in def.value). */
function zodLiteralValue(node) {
  if (node.version === 4) {
    return Array.isArray(node.def.values) ? node.def.values[0] : node.def.values;
  }
  return node.def.value;
}

function findDiscriminatedUnions(schema, zod4Copies, currentPath = []) {
  const unions = [];

  const node = zodInternals(schema);
  if (!node) return unions;

  const kind = zodKind(node);

  // Check if this is a discriminated union
  if (kind === 'discriminatedUnion') {
    const discriminator = node.def.discriminator;
    const options = [];

    // Extract options from the union
    for (const option of node.def.options) {
      const optionNode = zodInternals(option);
      if (zodKind(optionNode) === 'object') {
        const shape = zodObjectShape(optionNode);
        const discriminatorNode = zodInternals(shape[discriminator]);

        if (discriminatorNode && zodKind(discriminatorNode) === 'literal') {
          const value = zodLiteralValue(discriminatorNode);

          // Convert the option schema to JSON Schema
          let optionSchema;
          try {
            optionSchema = toJsonSchema(option, zod4Copies);
          } catch {
            optionSchema = { type: 'object' };
          }

          options.push({
            value,
            label: optionSchema?.title || formatLabel(value),
            schema: optionSchema,
          });
        }
      }
    }

    unions.push({
      path: currentPath,
      discriminator,
      options,
    });
  }

  // Recurse into objects
  if (kind === 'object') {
    const shape = zodObjectShape(node);
    for (const [key, value] of Object.entries(shape)) {
      unions.push(...findDiscriminatedUnions(value, zod4Copies, [...currentPath, key]));
    }
  }

  // Recurse into arrays
  if (kind === 'array') {
    unions.push(...findDiscriminatedUnions(zodArrayElement(node), zod4Copies, [...currentPath, '[]']));
  }

  // Recurse into optionals, nullables and defaults (single inner type)
  if (kind === 'optional' || kind === 'nullable' || kind === 'default') {
    unions.push(...findDiscriminatedUnions(node.def.innerType, zod4Copies, currentPath));
  }

  return unions;
}

/**
 * Detect which blocks reference which collections (for the component preview:
 * which block types can show an entry of a collection). Reads the
 * `referenceCollection` marks annotateReferences left on each block's schema,
 * plus a single `<base>Id` string that names a declared collection.
 *
 * @param {Array} discriminatedUnions - Discriminated unions found in schema
 * @param {Set<string>} declaredCollections - collection names in the config
 * @returns {Object} - Map of collection -> array of { blockType, field,
 *   single?, reference? }: `single` when the field holds one entry, and
 *   `reference` when that one entry is a reference() (the build hands the
 *   component {collection, id} rather than the bare id)
 */
function detectBlockCollectionReferences(discriminatedUnions, declaredCollections) {
  /** @type {Record<string, Array<{blockType: string, field: string}>>} */
  const collectionRefs = {};

  for (const union of discriminatedUnions) {
    for (const option of union.options) {
      const blockType = option.value;
      const properties = option.schema?.properties;
      if (!properties) continue;

      for (const [fieldName, rawFieldSchema] of Object.entries(properties)) {
        // A nullable field is {anyOf: [<field>, {type: 'null'}]}.
        const nonNull = (rawFieldSchema?.anyOf || []).filter((member) => member?.type !== 'null');
        const fieldSchema = nonNull.length === 1 ? nonNull[0] : rawFieldSchema;
        let collectionName = fieldSchema?.referenceCollection || null;
        // A single reference('c') is a string carrying the mark; a list of
        // reference()s is an array whose ITEMS carry it (a `<name>Ids` list of
        // plain strings is marked on the array only).
        const isReference = Boolean(collectionName)
          && (fieldSchema?.type === 'string' || Boolean(fieldSchema?.items?.referenceCollection));
        if (!collectionName && fieldSchema?.type === 'string' && fieldName.endsWith('Id')) {
          collectionName = resolveCollectionName(fieldName.slice(0, -2), declaredCollections);
        }
        if (!collectionName) continue;
        if (!collectionRefs[collectionName]) collectionRefs[collectionName] = [];
        // One entry, not a list: the component preview must not hand it an
        // array (integration/preview-route.astro `single`, `collection`).
        const cardinality = fieldSchema?.type === 'string'
          ? { single: true, ...(isReference ? { reference: true } : {}) }
          : (isReference ? { reference: true } : {});
        collectionRefs[collectionName].push({ blockType, field: fieldName, ...cardinality });
      }
    }
  }

  return collectionRefs;
}

/**
 * The declared collection a field-name stem refers to, or null. Tries
 * `<base>s`, `<base>`, `<base>es`, then y -> ies (`teamIds` finds a collection
 * named `teams` or `team`; `categoryIds` finds `categories`). Exact names only.
 *
 * @param {string} base - the field name without its `Ids`/`Id` suffix
 * @param {Set<string>} declaredCollections
 * @returns {string|null}
 */
export function resolveCollectionName(base, declaredCollections) {
  if (!base) return null;
  const candidates = [`${base}s`, base, `${base}es`];
  if (/[^aeiou]y$/.test(base)) candidates.push(`${base.slice(0, -1)}ies`);
  return candidates.find((name) => declaredCollections.has(name)) || null;
}

/**
 * A reference() stand-in's JSON Schema (anyOf string | number | lookup
 * objects, or a type list) as `{type: 'string'}`, keeping its own keywords
 * (description, the reference mark). In place.
 */
function collapseReferenceUnion(node) {
  delete node.anyOf;
  delete node.oneOf;
  node.type = 'string';
}

/**
 * Mark every reference field in a JSON Schema with `referenceCollection`, in
 * place, so the editor renders the reference picker for it:
 *   - reference('c')                    -> {type: 'string', referenceCollection: 'c'}
 *   - z.array(reference('c'))           -> the array node gets it too
 *   - `<base>Ids: z.array(z.string())`  -> the declared collection
 *     resolveCollectionName finds; a name that finds nothing is left alone and
 *     renders as a plain list.
 * A reference to an undeclared collection is not marked: there is nothing to
 * pick from, so the field stays a plain input.
 *
 * @param {object} node - JSON Schema node (mutated)
 * @param {Set<string>} declaredCollections
 * @param {string} [name] - the property name this node is the value of
 */
function annotateReferences(node, declaredCollections, name = '') {
  if (!node || typeof node !== 'object') return;

  // Set by toJsonSchema or markZod3StandIns, from the stand-in's definition.
  const target = node.referenceCollection;
  if (typeof target === 'string') {
    // The stand-in is a union of every shape Astro accepts; the editor edits
    // it as one string id (ui/form-generator.js keeps a stored number or
    // lookup object in its shape until the editor picks another entry).
    collapseReferenceUnion(node);
    if (declaredCollections.has(target)) node.referenceCollection = target;
    else delete node.referenceCollection;
    return;
  }

  // A nullable field is {anyOf: [<field>, {type: 'null'}]}.
  for (const member of [...(node.anyOf || []), ...(node.oneOf || [])]) {
    annotateReferences(member, declaredCollections, name);
  }

  if (node.type === 'array' && node.items && typeof node.items === 'object') {
    annotateReferences(node.items, declaredCollections);
    // z.array(reference('c').nullable()): zod 4 keeps the mark on the
    // non-null branch of {anyOf: [<reference>, {type: 'null'}]}.
    const itemMembers = node.items.anyOf || node.items.oneOf;
    const nonNullItems = Array.isArray(itemMembers) ? itemMembers.filter((member) => member?.type !== 'null') : [];
    const nullableItem = nonNullItems.length === 1 && nonNullItems[0]?.type === 'string' ? nonNullItems[0] : null;
    if (nullableItem?.referenceCollection && !node.referenceCollection) {
      node.referenceCollection = nullableItem.referenceCollection;
    }
    if (node.items.type === 'string' && !node.referenceCollection) {
      const collection = node.items.referenceCollection
        || (name.endsWith('Ids') ? resolveCollectionName(name.slice(0, -3), declaredCollections) : null);
      if (collection) node.referenceCollection = collection;
    }
  }

  if (node.properties && typeof node.properties === 'object') {
    for (const [key, child] of Object.entries(node.properties)) {
      annotateReferences(child, declaredCollections, key);
    }
  }
}

/**
 * Humanise a block type for display: first word capitalised, the rest lower
 * case ('hero' -> 'Hero', 'featureGrid' -> 'Feature grid'). The same rule as
 * the editor's humanizeName (ui/form-generator.js).
 */
function formatLabel(value) {
  if (typeof value !== 'string') return String(value);
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
  if (words.length === 0) return value;
  words[0] = words[0].charAt(0).toUpperCase() + words[0].slice(1);
  return words.join(' ');
}
