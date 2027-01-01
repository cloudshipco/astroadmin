/**
 * Keep a saved file looking like the file it replaces.
 *
 * A save rewrites the whole entry from the editor's data, and the editor sends
 * keys in its own order (form order, `id` last) with dates as strings. Written
 * naively that reorders keys, re-expands inline JSON arrays, rewrites every
 * entry of a file() collection, and turns an unquoted YAML date (a Date to
 * Astro) into a quoted string. These helpers make a save change only what the
 * editor changed:
 *
 * - keys that already existed keep their position; new keys are appended
 *   (`orderLike`);
 * - an unchanged value in a JSON file, at any depth, or an unchanged
 *   frontmatter key keeps its original text byte for byte;
 * - a value that was a YAML timestamp stays one, and a new value the schema
 *   says is a date becomes one (content-dates.js): a date-only one is written
 *   unquoted and date-only;
 * - new JSON text uses the file's indentation, and writes arrays of plain
 *   values on one line when the file already does;
 * - every line keeps its line ending, and new ones get the file's.
 *
 * Every rendering, preserved or plain, is parsed back and compared with the
 * data (and markdown body) it must hold; the first that holds it exactly is
 * written, so formatting can never change what is saved. A markdown entry
 * that no rendering can hold is refused with an error rather than written.
 */

import matter from 'gray-matter';
import { DEFAULT_SCHEMA, Type, dump, load } from 'js-yaml';
import { MAX_ROW_COMPARISONS, datesAsStored, dumpWithDateOnly, hasOwn, isPlainObject, noteDateOnlyText, setOwn } from './content-dates.js';

export { isPlainObject };

const DEFAULT_INDENT = '  ';

/**
 * Whether text that js-yaml 4 would write unquoted is quoted all the same:
 * - what the `yaml` package, which Astro reads with since 7.3.8, takes for a
 *   number (`+.5`, `1e999`) or a date (`2024-1-2`) and js-yaml 4 does not;
 * - text with a comma, colon or bracket, which js-yaml 3 quoted: existing files
 *   have it quoted, and an edit to one row of a list writes them all again.
 */
function needsQuotes(text) {
  return (/\d/.test(text) && !Number.isNaN(Number(text)))
    || /^\d{4}-\d{1,2}-\d{1,2}(?:(?:[Tt]|[ \t]+)\d[\d:.]*[ \t]*(?:Z|[-+][\d:]+)?)?$/.test(text)
    || /[,:[\]{}]/.test(text);
}

// js-yaml quotes text that one of its schema's types would read as something
// else, so a type that claims the text above has it quoted. For writing only.
const WRITING_SCHEMA = DEFAULT_SCHEMA.extend({
  implicit: [new Type('tag:astroadmin,2027:quoted', { kind: 'scalar', resolve: needsQuotes })],
});

/**
 * The one YAML engine for frontmatter: js-yaml 4, which reads as Astro does
 * (YAML 1.2). gray-matter's own is js-yaml 3 (YAML 1.1), to which an unquoted
 * `12:30` is the number 750 and `010` is 8, and which writes the text "08"
 * unquoted, a number to Astro (#110).
 */
const yamlEngine = {
  parse: (yamlText) => load(yamlText),
  stringify: (data) => dump(data, { schema: WRITING_SCHEMA }),
};

/**
 * Parse a markdown file's frontmatter; nothing else may call matter(), which
 * without these options reads YAML 1.1. Called with no options at all it also
 * caches by input text, so after a parse of invalid frontmatter throws, the
 * next parse of the same text returns data {} and the whole file as the body,
 * which a save would then write back; and callers share the parsed data.
 * @param {string} raw
 */
export function parseFrontmatter(raw) {
  return matter(raw, { engines: { yaml: yamlEngine } });
}

const BYTE_ORDER_MARK = '\uFEFF';

/** Whether a file's text starts with a byte order mark, as some Windows editors write it. */
export const hasByteOrderMark = (text) => text.startsWith(BYTE_ORDER_MARK);

/**
 * Parse the text of a JSON content file; nothing else may call JSON.parse on
 * one, which refuses a leading byte order mark. So does Astro: such a file is
 * read here so that it can be opened, and its entries' validation says that the
 * site cannot be built with it (BYTE_ORDER_MARK_ISSUE in content-validation.js).
 */
export function parseJsonText(text) {
  return JSON.parse(hasByteOrderMark(text) ? text.slice(1) : text);
}

/**
 * `next`, with the keys `previous` already had in `previous`'s order and new
 * keys after them, recursively through objects and arrays (array items are
 * matched by position). Values always come from `next`.
 */
export function orderLike(previous, next) {
  if (Array.isArray(previous) && Array.isArray(next)) {
    return next.map((item, index) => orderLike(previous[index], item));
  }
  if (!isPlainObject(previous) || !isPlainObject(next)) return next;
  const ordered = {};
  for (const key of Object.keys(previous)) {
    if (hasOwn(next, key)) setOwn(ordered, key, orderLike(previous[key], next[key]));
  }
  for (const key of Object.keys(next)) {
    if (!hasOwn(ordered, key)) setOwn(ordered, key, next[key]);
  }
  return ordered;
}

/** Deep equality for parsed content: plain objects, arrays, Dates and primitives. */
export function sameValue(left, right) {
  if (left instanceof Date || right instanceof Date) {
    return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((item, index) => sameValue(item, right[index]));
  }
  if (isPlainObject(left) || isPlainObject(right)) {
    if (!isPlainObject(left) || !isPlainObject(right)) return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key, index) => key === rightKeys[index] && sameValue(left[key], right[key]));
  }
  return Object.is(left, right) || left === right;
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

/**
 * How a file writes JSON: its indentation unit, whether it writes arrays of
 * plain values on one line (`"skills": ["a", "b"]`) rather than one item per
 * line, whether it is all on one line, whether it puts a space after `:`, and
 * its line ending.
 * @returns {{indent: string, inlineArrays: boolean, oneLine: boolean, space: string, newline: string}}
 */
function detectJsonStyle(originalText) {
  const text = originalText.replace(/\r\n/g, '\n');
  const indentMatch = text.match(/\n([ \t]+)\S/);
  const plainItem = String.raw`(?:"(?:[^"\\\n]|\\.)*"|-?\d[\d.eE+-]*|true|false|null)`;
  const inline = new RegExp(String.raw`\[[ \t]*${plainItem}(?:[ \t]*,[ \t]*${plainItem})*[ \t]*\]`);
  const multiline = new RegExp(String.raw`\[[ \t]*\n\s*${plainItem}\s*(?:,\s*${plainItem}\s*)*\]`);
  return {
    indent: indentMatch ? indentMatch[1] : DEFAULT_INDENT,
    inlineArrays: inline.test(text) && !multiline.test(text),
    oneLine: !text.trim().includes('\n') && !/^\s*(?:\[\s*\]|\{\s*\})\s*$/.test(text),
    space: /"[ \t]*:\S/.test(text) && !/"[ \t]*:[ \t]/.test(text) ? '' : ' ',
    newline: originalText.includes('\r\n') ? '\r\n' : '\n',
  };
}

const isContainer = (value) => value !== null && typeof value === 'object';

/** A JSON value as text to compare by: the same whatever order its keys are in. */
function comparable(value) {
  return JSON.stringify(value, (_, item) => {
    if (!isPlainObject(item)) return item;
    const sorted = {};
    for (const name of Object.keys(item).sort()) setOwn(sorted, name, item[name]);
    return sorted;
  });
}

/**
 * Where a JSON container's parts stand in its text: each array item, or each
 * `"key": value` member with its key and where its value starts;
 * and the indentation of a part that is first on its line.
 * @param {string} text - a valid JSON array or object, nothing around it
 * @returns {{close: number, parts: Array<{start: number, end: number, valueStart: number, indent?: string, key?: string, colon?: string}>}}
 */
function containerLayout(text) {
  const parts = [];
  const close = text.length - 1;
  let position = 1;
  while (position < close) {
    let depth = 0;
    let inString = false;
    let end = position;
    for (; end < close; end++) {
      const character = text[end];
      if (inString) {
        if (character === '\\') end++;
        else if (character === '"') inString = false;
      } else if (character === '"') inString = true;
      else if (character === '[' || character === '{') depth++;
      else if (character === ']' || character === '}') depth--;
      else if (character === ',' && depth === 0) break;
    }
    const whole = text.slice(position, end);
    const trimmed = whole.trim();
    if (trimmed !== '') {
      const start = position + whole.indexOf(trimmed);
      const indent = whole.slice(0, start - position).match(/\n([ \t]*)$/)?.[1];
      const part = { start, end: start + trimmed.length, valueStart: start, indent };
      if (text[0] === '{') {
        const [, keyText, colon] = trimmed.match(/^("(?:[^"\\]|\\.)*")(\s*:\s*)/);
        Object.assign(part, { key: JSON.parse(keyText), colon, valueStart: start + keyText.length + colon.length });
      }
      parts.push(part);
    }
    position = end + 1;
  }
  return { close, parts };
}

/**
 * A stored JSON value with its text. What it holds, and what it compares by,
 * are worked out once: a list edited beyond recognition asks many times.
 */
class StoredJson {
  #content;
  #layout;
  #parts;

  constructor(value, text) {
    this.value = value;
    this.text = text;
  }

  get content() { return (this.#content ??= comparable(this.value)); }

  get layout() { return (this.#layout ??= containerLayout(this.text)); }

  /**
   * An array's items as a list; an object's members as a Map (of a repeated
   * key the last, the one JSON.parse reads).
   */
  get parts() {
    const part = (key, { valueStart, end }) => new StoredJson(this.value[key], this.text.slice(valueStart, end));
    this.#parts ??= Array.isArray(this.value)
      ? this.layout.parts.map((item, index) => part(index, item))
      : new Map(this.layout.parts.map((member) => [member.key, part(member.key, member)]));
    return this.#parts;
  }
}

/**
 * The text of `next`, taking the original text of everything in it that did
 * not change: numbers JavaScript cannot hold, escapes, spacing.
 * @param {*} next
 * @param {Array<StoredJson>} stored - the stored values it may have been. Only one
 *   that is the same value gives its text whole; a container that is the only
 *   one it can be is edited in place.
 * @param {Object} style - detectJsonStyle's
 * @param {string} prefix - the indentation of the line it goes on
 */
function jsonText(next, stored, style, prefix) {
  const wanted = comparable(next);
  const same = stored.filter(({ content }) => content === wanted);
  if (same.length > 0 && same.every(({ text }) => text === same[0].text)) return same[0].text;
  if (!isContainer(next)) return JSON.stringify(next);

  const alike = stored.filter(({ value }) => isContainer(value) && Array.isArray(value) === Array.isArray(next));
  if (Object.keys(next).length === 0) return Array.isArray(next) ? '[]' : '{}';
  if (alike.length === 1 && Object.keys(alike[0].value).length > 0) return editedContainer(next, alike[0], style, prefix);
  return newContainer(next, alike, style, prefix);
}

/** A container written afresh, in the file's style. */
function newContainer(next, alike, style, prefix) {
  const [opener, closer] = Array.isArray(next) ? '[]' : '{}';
  const parts = alike.map((stored) => stored.parts);
  const onOneLine = style.oneLine || (style.inlineArrays && Array.isArray(next) && !next.some(isContainer));
  const inner = onOneLine ? prefix : prefix + style.indent;
  const items = Array.isArray(next) ? parts.flat() : null;
  const texts = items
    ? next.map((item) => jsonText(item, items, style, inner))
    : Object.entries(next).map(([key, value]) => {
      const values = parts.filter((byKey) => byKey.has(key)).map((byKey) => byKey.get(key));
      return `${JSON.stringify(key)}:${style.space}${jsonText(value, values, style, inner)}`;
    });
  if (onOneLine) return `${opener}${texts.join(`,${style.space}`)}${closer}`;
  return `${opener}${style.newline}${texts.map((text) => inner + text).join(`,${style.newline}`)}${style.newline}${prefix}${closer}`;
}

/** The text of a stored, non-empty container with only what changed in it changed. */
function editedContainer(next, stored, style, prefix) {
  const { text } = stored;
  const { close, parts } = stored.layout;
  const lead = text.slice(1, parts[0].start);
  const indentAt = (part) => part.indent ?? prefix;
  const gapAfter = (index) => text.slice(parts[index].end, parts[index + 1].start);
  const separator = parts.length > 1 ? gapAfter(0) : `,${lead === '' ? style.space : lead}`;

  const pieces = Array.isArray(next)
    ? editedItems(next, stored.parts, parts, style, indentAt)
    : editedMembers(next, stored.parts, text, parts, style, indentAt);
  // What followed a part still does, unless something new or moved comes next.
  const joined = pieces.map(({ index, text: piece }, position) => {
    if (position + 1 === pieces.length) return piece;
    return piece + (index >= 0 && pieces[position + 1].index > index ? gapAfter(index) : separator);
  });
  return `${text[0]}${lead}${joined.join('')}${text.slice(parts[parts.length - 1].end, close + 1)}`;
}

/** An object's members: those kept in their place, then new ones. */
function editedMembers(next, values, text, parts, style, indentAt) {
  const lastWithKey = new Map(parts.map((part, index) => [part.key, index]));
  const pieces = [];
  parts.forEach((part, index) => {
    if (!hasOwn(next, part.key)) return;
    // Of a repeated key only the last counts; the others are left alone.
    const edited = lastWithKey.get(part.key) === index
      ? jsonText(next[part.key], [values.get(part.key)], style, indentAt(part))
      : text.slice(part.valueStart, part.end);
    pieces.push({ index, text: text.slice(part.start, part.valueStart) + edited });
  });
  for (const key of Object.keys(next)) {
    if (lastWithKey.has(key)) continue;
    pieces.push({ index: -1, text: `${JSON.stringify(key)}${parts[0].colon}${jsonText(next[key], [], style, indentAt(parts[0]))}` });
  }
  return pieces;
}

/**
 * An array's items. One that equals a stored item is that item, the one at its
 * place first, wherever it went; of the rest, one with nothing before it taken out is the item at its
 * place, and any other may have been any item that is left.
 */
function editedItems(next, stored, parts, style, indentAt) {
  const contents = next.map((item) => comparable(item));
  const unused = new Set(stored.keys());
  const places = contents.map((content, position) => (stored[position]?.content === content && unused.delete(position) ? position : -1));
  const byContent = new Map();
  for (const index of unused) {
    const { content } = stored[index];
    if (byContent.has(content)) byContent.get(content).push(index);
    else byContent.set(content, [index]);
  }
  contents.forEach((content, position) => {
    if (places[position] >= 0) return;
    places[position] = byContent.get(content)?.shift() ?? -1;
    unused.delete(places[position]);
  });
  const added = places.filter((place) => place < 0).length;
  const left = added * unused.size > MAX_ROW_COMPARISONS ? [] : [...unused].map((index) => stored[index]);
  return next.map((item, position) => {
    const index = places[position];
    if (index >= 0) return { index, text: stored[index].text };
    if (next.length >= parts.length && unused.has(position)) {
      return { index: position, text: jsonText(item, [stored[position]], style, indentAt(parts[position])) };
    }
    return { index: -1, text: jsonText(item, left, style, indentAt(parts[0])) };
  });
}

/**
 * Serialise `value` as the replacement for the JSON file `originalText`, whose
 * text is edited rather than written out again: everything that did not change
 * keeps its bytes, at every depth, and what is new follows the file's style.
 * (Written out again, a number JavaScript cannot hold is rounded, an escape is
 * spelled another way, and number-like keys come first, in number order.)
 * Falls back to plain `JSON.stringify(value, null, 2)` when the original
 * cannot be followed or the edited text would not hold exactly the data.
 */
export function serializeJson(value, originalText = null) {
  const plain = `${JSON.stringify(value, null, 2)}\n`;
  if (typeof originalText !== 'string') return plain;
  let original;
  try {
    original = parseJsonText(originalText);
  } catch {
    return plain;
  }
  const wanted = JSON.parse(plain);
  const text = originalText.trim(); // a byte order mark counts as white space here
  const start = originalText.indexOf(text);
  const edited = jsonText(wanted, [new StoredJson(original, text)], detectJsonStyle(originalText), '');
  const candidate = originalText.slice(0, start) + edited + originalText.slice(start + text.length);
  return comparable(parseJsonText(candidate)) === comparable(wanted) ? candidate : plain;
}

// ---------------------------------------------------------------------------
// Markdown line endings
// ---------------------------------------------------------------------------

/**
 * The line ending a save gives the lines it writes into a markdown file: what
 * at least half of the file's lines end with, so CRLF only where there is some.
 * @returns {'\n'|'\r\n'}
 */
function lineEndingOf(text) {
  const crlf = text.split('\r\n').length - 1;
  const all = text.split('\n').length - 1;
  return crlf > 0 && crlf * 2 >= all ? '\r\n' : '\n';
}

/** A text's lines, each `{text, ending}`; the last has no ending when the text does not end in one. */
function linesOf(text) {
  return Array.from(text.matchAll(/([^\r\n]*)(\r\n|\n|\r)|[^\r\n]+$/g), ([whole, line, ending]) => (
    ending === undefined ? { text: whole, ending: '' } : { text: line, ending }));
}

/**
 * The sent body with the stored file's line endings. A textarea submits LF
 * whatever the file has, so a line's ending says nothing about what the editor
 * did: the lines before and after the edit keep their stored endings, and those
 * between get `newline`. Only endings differ from what was sent, except
 * that a last line without one is given one, as every saved body is.
 */
function bodyWithEndings(sent, stored, newline) {
  const sentLines = linesOf(sent);
  const storedLines = linesOf(stored);
  const shorter = Math.min(sentLines.length, storedLines.length);
  const shift = storedLines.length - sentLines.length;
  let start = 0;
  while (start < shorter && sentLines[start].text === storedLines[start].text) start++;
  let end = sentLines.length;
  while (end > start && end + shift > start && sentLines[end - 1].text === storedLines[end - 1 + shift].text) end--;
  return sentLines.map(({ text }, index) => {
    const kept = index < start ? storedLines[index] : index >= end ? storedLines[index + shift] : null;
    return text + (kept?.ending || newline);
  }).join('');
}

// ---------------------------------------------------------------------------
// Markdown frontmatter
// ---------------------------------------------------------------------------

const TOP_LEVEL_KEY = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|([^\s#'"\-?:,[\]{}&*!|>%@`][^:#]*?))[ \t]*:(?:[ \t]|$)/;

/**
 * Split frontmatter YAML into its top-level keys' text. Each key owns its line
 * and every indented (or `- ` sequence) line after it; blank and comment lines
 * after a key are kept apart as the gap before the next one. Returns null for
 * anything this does not follow (flow mappings, anchors at the top level,
 * complex keys, duplicate keys). A CRLF line keeps its `\r`, as its last character.
 */
function splitTopLevelKeys(yamlText) {
  const lines = yamlText.split('\n');
  const preamble = [];
  /** @type {Array<{key: string, body: string[], gap: string[]}>} */
  const segments = [];
  for (const wholeLine of lines) {
    const line = wholeLine.replace(/\r$/, '');
    const current = segments[segments.length - 1];
    if (line.trim() === '' || /^\s*#/.test(line)) {
      (current ? current.gap : preamble).push(wholeLine);
      continue;
    }
    if (/^[ \t]/.test(line) || /^- /.test(line) || line === '-') {
      if (!current) return null;
      // An indented line after a comment gap belongs to the value: fold the gap in.
      current.body.push(...current.gap, wholeLine);
      current.gap = [];
      continue;
    }
    const match = line.match(TOP_LEVEL_KEY);
    if (!match) return null;
    const key = match[1] !== undefined ? match[1].replace(/\\(.)/g, '$1') : match[2] !== undefined ? match[2].replace(/''/g, "'") : match[3].trim();
    if (segments.some((segment) => segment.key === key)) return null;
    segments.push({ key, body: [wholeLine], gap: [] });
  }
  return { preamble, segments };
}

// The serialiser calls yamlEngine directly rather than through
// matter.stringify(body, data), which PARSES `body` as a file first: a body
// that itself began with a `---` block had its keys merged into the data (or
// threw on invalid YAML), and the dumped YAML was trim()med, losing a
// keep-chomp scalar's final newlines.

/** One top-level key as YAML, without the delimiters. */
function dumpKey(key, value) {
  const single = {};
  setOwn(single, key, value);
  return dumpWithDateOnly(single, (dumped) => yamlEngine.stringify(dumped)).replace(/\n$/, '');
}

function withNewline(text) {
  return text.endsWith('\n') ? text : `${text}\n`;
}

/**
 * Whether a document parses back to `data` and `body`. The body is compared
 * byte for byte, line endings included (bar a missing final newline).
 */
function frontmatterMatches(text, data, body) {
  try {
    const parsed = parseFrontmatter(text);
    return sameValue(parsed.data, data) && withNewline(parsed.content) === withNewline(body);
  } catch {
    return false;
  }
}

/**
 * Serialise a markdown entry as the replacement for `originalRaw`: keys in
 * their original order, unchanged keys in their original text, dates kept as
 * dates. Without an original (a new entry) the whole data is dumped afresh.
 * Where the original has CRLF line endings, lines that did not change keep
 * theirs and the others get the file's (lineEndingOf). Its byte order mark, if
 * it has one, stays: Astro and gray-matter both read past it.
 * @param {string} body
 * @param {Object} data
 * @param {string|null} originalRaw
 * @param {{schema?: Object|null}} [options] - the collection's parsed JSON
 *   schema, which says which new values are dates (content-dates.js)
 */
export async function serializeMarkdown(body, data, originalRaw = null, { schema = null } = {}) {
  const text = body || '';
  const schemas = schema ? [schema] : [];
  if (typeof originalRaw !== 'string') {
    const intended = await datesAsStored(undefined, data, schemas);
    // Key by key, so a date-only Date is written date-only; the same text as
    // the plain dump otherwise.
    const keyByKey = Object.keys(intended).length === 0
      ? null
      : frontmatterDocument(Object.entries(intended).map(([key, value]) => dumpKey(key, value)).join('\n'), text);
    return firstFaithful([keyByKey, ...plainDocuments(intended, text)], intended, text);
  }

  const mark = hasByteOrderMark(originalRaw) ? BYTE_ORDER_MARK : '';
  const originalText = originalRaw.slice(mark.length);
  let original;
  try {
    original = parseFrontmatter(originalText);
  } catch {
    original = null;
  }
  const hasCrlf = originalText.includes('\r\n');
  const newline = lineEndingOf(originalText);
  const wantedBody = hasCrlf ? bodyWithEndings(text, original?.content ?? '', newline) : text;
  if (withNewline(wantedBody.replace(/\r\n?/g, '\n')) !== withNewline(text.replace(/\r\n?/g, '\n'))) {
    throw new Error('Giving the body the line endings of its file changed its text');
  }
  if (original === null) return firstFaithful(plainDocuments(data, wantedBody, newline), data, wantedBody, mark);

  const originalData = original.data || {};
  noteDateOnlyText(originalData, String(original.matter || ''));
  const intended = orderLike(originalData, await datesAsStored(originalData, data, schemas));
  return firstFaithful([
    ...preservingDocuments(original, originalText, intended, wantedBody, newline),
    ...plainDocuments(intended, wantedBody, newline),
  ], intended, wantedBody, mark);
}

/**
 * `---`, the YAML, `---`, then the body verbatim. An empty body is nothing
 * after the closing fence: a frontmatter-only file reads back as body '', and
 * writing that as a newline added a blank line on every save (#71).
 */
function frontmatterDocument(yamlText, body, newline = '\n') {
  const frontmatter = `---\n${yamlText}\n---\n`;
  return frontmatter.replaceAll('\n', newline) + (body === '' ? '' : withNewline(body));
}

/**
 * The whole data dumped afresh. First gray-matter's own layout (the dumped
 * YAML trimmed; no block at all for empty data); then the layout that keeps
 * the dump's trailing newlines, which a final keep-chomp (`|+`) scalar needs
 * (in CRLF, where the newline before the closing fence counts as one of them,
 * all but the last), and an explicit empty block, which a body that starts
 * with `---` needs.
 */
function plainDocuments(data, body, newline = '\n') {
  if (Object.keys(data).length === 0) return [withNewline(body), `---${newline}---${newline}${withNewline(body)}`];
  const dumped = yamlEngine.stringify(data);
  return [dumped.trim(), dumped, dumped.replace(/\n$/, '')].map((yamlText) => frontmatterDocument(yamlText, body, newline));
}

/**
 * The original frontmatter with only the changed keys rewritten: tidied of
 * trailing blank lines, then exactly as the original ended (a final keep-chomp
 * scalar owns those blank lines).
 */
function preservingDocuments(original, originalRaw, intended, body, newline) {
  const fence = originalRaw.match(/^---\r?\n/)?.[0];
  if (fence === undefined || Object.keys(intended).length === 0) return [];
  // A lone \r is a line break to YAML, but not to what follows.
  if (originalRaw.includes('\r') && !originalRaw.includes('\r\n')) return [];
  const originalData = original.data || {};
  const yamlText = String(original.matter || '');
  // Joined with \n: a CRLF line ends in its own \r (gray-matter leaves the one
  // before the closing fence; frontmatter that is never closed has none).
  const carriageReturn = newline === '\r\n' ? '\r' : '';
  const isClosed = originalRaw.length > `---${yamlText}`.length;
  const split = splitTopLevelKeys(yamlText.replace(/^\r?\n/, '') + (isClosed ? '' : carriageReturn));
  if (!split || split.segments.length !== Object.keys(originalData).length) return [];
  const byKey = new Map(split.segments.map((segment) => [segment.key, segment]));

  const lines = [...split.preamble];
  for (const [key, value] of Object.entries(intended)) {
    const segment = byKey.get(key);
    if (segment && hasOwn(originalData, key) && sameValue(originalData[key], value)) {
      lines.push(...segment.body);
    } else {
      lines.push(...dumpKey(key, value).split('\n').map((line) => line + carriageReturn));
    }
    if (segment) lines.push(...segment.gap);
  }
  // What followed the closing `---`: gray-matter's `matter` is the text
  // between the fences, without the newline before the closing one.
  const closing = originalRaw.slice(`---${yamlText}\n---`.length).match(/^\r?\n/)?.[0] ?? newline;
  const documentOf = () => `${fence}${lines.join('\n')}\n---${closing}${body === '' ? '' : withNewline(body)}`;
  const untidied = documentOf();
  while (lines.length > 0 && /^\r?$/.test(lines[lines.length - 1])) lines.pop();
  return [documentOf(), untidied];
}

/**
 * The first document that, after `mark` (the file's byte order mark, if any),
 * parses back to exactly `data` and `body`. None of
 * them is written unchecked: when none holds the data, the save fails loudly
 * rather than writing something else.
 */
function firstFaithful(documents, data, body, mark = '') {
  for (const document of documents) {
    if (document !== null && frontmatterMatches(mark + document, data, body)) return mark + document;
  }
  throw new Error('This entry cannot be written as markdown frontmatter without changing its data or body');
}
