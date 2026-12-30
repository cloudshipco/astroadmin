/**
 * The schemas that stand in for Astro's image() and reference() while a site's
 * content config is parsed (schema-parser.js bundles this file with it).
 *
 * Two zods can meet in one config: the one Astro uses, which `astro:content`
 * and `astro/zod` export, and the site's own, a bare `import 'zod'`. When they
 * are zod 4 and zod 3, neither can hold a schema of the other inside its own
 * (zod 3 calls `_parse` on it, zod 4 reads `_zod`), and a stand-in cannot tell
 * which it will be put into. So it is built with both and answers as either.
 */

/**
 * The key a stand-in's definition carries: `true` for an image, the target
 * collection for a reference. On the definition because every schema derived
 * from it (.describe(), .refine()) copies that, in zod 3 and zod 4.
 */
export const IMAGE_KEY = 'astroadminImage';
export const REFERENCE_KEY = 'astroadminReferenceCollection';

const isZod4 = (z) => Boolean(z.string()._zod);

/** Every method name on an object's prototype chain, Object.prototype's left out. */
function methodNames(object) {
  const names = new Set();
  for (let level = object; level && level !== Object.prototype; level = Object.getPrototypeOf(level)) {
    for (const name of Object.getOwnPropertyNames(level)) {
      if (name === 'constructor') continue;
      if (typeof Object.getOwnPropertyDescriptor(level, name).value === 'function') names.add(name);
    }
  }
  return names;
}

/**
 * An options object of its own for each zod: zod 4's .refine() takes `message`
 * out of the one it is given, and zod 3's reads it later, when it validates.
 */
const ownCopy = (argument) => (argument && Object.getPrototypeOf(argument) === Object.prototype ? { ...argument } : argument);

// Methods that use a schema rather than make one from it.
const NOT_DERIVING = /^(?:_|~|safe|parse|encode|decode|is[A-Z]|spa$)/;

/**
 * One schema that works inside a zod 4 schema and inside a zod 3 one: the zod 4
 * schema, with what zod 3 reads (`_def` and the `_` methods) taken from the
 * zod 3 one. What a site derives from it (`.optional()`, `.refine()`, ...) is
 * derived from both, so it works in either too.
 * @param {Object} zod4Schema
 * @param {Object} zod3Schema
 * @param {{zod4: Object, serialize: (schema: Object) => Object}} tools
 */
function asEither(zod4Schema, zod3Schema, tools) {
  const { zod4, serialize } = tools;
  // A new object rather than properties set on zod4Schema: in some zod 4
  // releases its own `_def` cannot be redefined.
  const either = Object.create(zod4Schema);
  const define = (name, value) => Object.defineProperty(either, name, { value, configurable: true, writable: true });
  // zod 4 keeps descriptions and .meta() by object.
  const metadata = zod4.globalRegistry?.get(zod4Schema);
  if (metadata) zod4.globalRegistry.add(either, metadata);

  // zod 4's serialiser finds a schema by the object it was built as, so inside
  // another schema this one gives its JSON Schema itself (zod's own hook).
  // It has no `parent`, which the serialiser would expect to have visited.
  define('_zod', Object.create(zod4Schema._zod, {
    toJSONSchema: { value: () => serialize(zod4Schema) },
    parent: { value: undefined },
  }));

  define('_def', zod3Schema._def);
  for (const name of methodNames(zod3Schema)) {
    if (name.startsWith('_')) {
      define(name, zod3Schema[name].bind(zod3Schema));
    } else if (typeof zod4Schema[name] === 'function' && !NOT_DERIVING.test(name)) {
      define(name, (...args) => {
        // An argument can belong to one zod only (`.or(z.string())`): then so
        // does the result.
        const [derived4, derived3] = [zod4Schema, zod3Schema].map((schema) => {
          try {
            return { schema: schema[name](...args.map(ownCopy)) };
          } catch (error) {
            return { error };
          }
        });
        if (derived4.error && derived3.error) throw derived4.error;
        if (derived4.error) return derived3.schema;
        if (derived3.error || !derived4.schema?._zod || !derived3.schema?._def) return derived4.schema;
        return asEither(derived4.schema, derived3.schema, tools);
      });
    }
  }
  return either;
}

/**
 * @param {Object} astroZod - the `z` Astro uses
 * @param {Object} siteZod - the `z` of the site's own `zod` (Astro's when it has none)
 * @returns {{image: Function, reference: Function, zod4Copies: Object[], serialize: Function|null}}
 *   `serialize` is for the parser to set before it serialises a schema: a zod 4
 *   schema as JSON Schema, with the parser's marks
 */
export function createStandIns(astroZod, siteZod) {
  const zods = [astroZod, siteZod];
  const zod4 = zods.find(isZod4);
  const zod3 = zods.find((z) => !isZod4(z));

  const tools = { zod4, serialize: (schema) => standIns.serialize(schema) };

  /** Build a stand-in with each zod major in play, `key: value` on its definition. */
  const build = (make, key, value) => {
    const schema4 = zod4 && make(zod4);
    if (schema4) schema4._zod.def[key] = value;
    const schema3 = zod3 && make(zod3);
    if (schema3) schema3._def[key] = value;
    return schema4 && schema3 ? asEither(schema4, schema3, tools) : schema4 || schema3;
  };

  const standIns = {
    serialize: null,

    // The real image() resolves an import path to image metadata.
    image: () => build((z) => z.string(), IMAGE_KEY, true),

    // It accepts what Astro's own accepts (astro/dist/content/runtime.js
    // createReference): a string id, a number, or a lookup object {collection,
    // id} / {collection, slug} naming THIS collection. Entries are validated
    // through it, so a narrower one would warn about values the build takes.
    // annotateReferences collapses the union to a string field for the editor.
    reference: (collection) => build((z) => {
      const lookup = (key) => z.object({ [key]: z.string(), collection: z.string() });
      return z.union([z.string(), z.number(), lookup('id'), lookup('slug')]).superRefine((value, ctx) => {
        if (typeof value === 'object' && value !== null && value.collection !== collection) {
          ctx.addIssue({ code: 'custom', message: `Reference to ${collection} invalid. Expected ${collection}. Received ${value.collection}.` });
        }
      });
    }, REFERENCE_KEY, collection),

    /** The zod 4 copies in play, for toJsonSchema. */
    zod4Copies: [...new Set(zods)].filter(isZod4),
  };
  return standIns;
}
