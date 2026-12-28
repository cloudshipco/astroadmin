/**
 * What a file() collection's parsed file holds, as Astro's file() loader reads
 * it (astro/dist/content/loaders/file.js). One definition for the files store
 * (content-files.js) and the validator (content-validation.js).
 *
 * The file is an array of items, each keyed by its own id, or an object whose
 * KEYS are the ids. From an object Astro passes each value to the schema as
 * written: it adds no `id` to it, and an `id` inside that differs from the key
 * is ordinary data.
 */

/**
 * An array item's entry id: `(item.id ?? item.slug)?.toString()`. So a numeric
 * `id: 1` is the entry "1", and `id: 0` is not missing. Astro skips an item
 * whose id is empty; so does this (undefined).
 * @param {unknown} item - one element of the collection's array
 * @returns {string|undefined}
 */
export function fileEntryId(item) {
  if (item === null || typeof item !== 'object') return undefined;
  const entryId = (item.id ?? item.slug)?.toString();
  return entryId === '' ? undefined : entryId;
}

/** Whether a parsed file is the object shape: `{ "<id>": {...} }`. */
export function isKeyedCollection(parsed) {
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
}

/**
 * Whether an object-shaped file's own key is an entry: not a `$schema` string
 * (Astro skips it), nor the empty key (its store refuses an empty id).
 */
export function isEntryKey(parsed, key) {
  return key !== '' && Object.hasOwn(parsed, key) && !(key === '$schema' && typeof parsed[key] === 'string');
}

/**
 * The collection's entries, in the order Astro meets them. An array item with
 * no id is skipped. (JavaScript puts an object's integer-like keys first, in
 * number order, whatever the file's order: Astro's Object.entries does too.)
 * @param {*} parsed - the file's parsed content
 * @returns {Array<{id: string, data: *}>}
 */
export function fileLoaderItems(parsed) {
  if (Array.isArray(parsed)) {
    return parsed
      .map((item) => ({ id: fileEntryId(item), data: item }))
      .filter((item) => item.id !== undefined);
  }
  if (!isKeyedCollection(parsed)) return [];
  return Object.entries(parsed)
    .filter(([key]) => isEntryKey(parsed, key))
    .map(([id, data]) => ({ id, data }));
}
