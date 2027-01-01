/**
 * A field's path (`blocks[1].years.2024`): how a control is named, how the
 * save names a blank, and how the server names where a problem is. The one
 * place a path is put together and taken apart, for the editor and the server.
 *
 * `.`, `[` and `]` separate keys, so in a key they are written `%2E`, `%5B`
 * and `%5D` (`{'meta.title': ...}` is `meta%2Etitle`, and `meta.title` is
 * always the `title` of a `meta` object). A `%` is written `%25` only where it
 * would read as one of those four; every other key is written as it is. So a
 * separator in a path is always a separator, and code that tests a path's
 * start or end (`blocks[1].`, `.type`) needs no knowledge of this.
 */

/** A key as it is written in a path. */
function encodeKey(key) {
  return String(key)
    .replace(/%(?=25|2E|5B|5D)/g, '%25')
    .replace(/\./g, '%2E')
    .replace(/\[/g, '%5B')
    .replace(/\]/g, '%5D');
}

/**
 * Text written in a path as the site wrote it: one key, or a whole path to be
 * read by a person (where a dot in a key then looks like a separator).
 */
export function decodeKeys(text) {
  return text.replace(/%(25|2E|5B|5D)/g, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

/**
 * The path of a key of the object at `path` ('' for the entry itself).
 * @param {string} path
 * @param {string} key - the key as the schema has it
 * @returns {string}
 */
export function joinPath(path, key) {
  return path ? `${path}.${encodeKey(key)}` : encodeKey(key);
}

/**
 * A path as its segments (['blocks', 1, 'years', '2024']): a bracketed one is
 * a list index, a number; every other is an object key, a string, number-like
 * or not. Taking any number for an index saved an edited `years.2024` as a
 * list of 2,024 nulls.
 * @param {string} path
 * @returns {Array<string|number>}
 */
export function pathSegments(path) {
  return [...path.matchAll(/\[(\d+)\]|[^.[\]]+/g)]
    .map((match) => (match[1] !== undefined ? Number(match[1]) : decodeKeys(match[0])));
}
