/**
 * Dates in a saved markdown entry.
 *
 * The editor sends every date as a string, and z.date() accepts only what YAML
 * reads as one: an UNQUOTED timestamp. So a save puts Dates back (datesAsStored)
 * where the stored entry held one, and makes one of a new value where the
 * collection's schema says the field is a date (DATE_MARKER), at any depth.
 * Nothing is guessed from a string that merely looks like a date.
 */

import { askSchema } from './ask-schema.js';
import { DATE_MARKER, DATE_TEXT_MARKER } from '../../ui/schema-markers.js';

/**
 * On a date node of a parsed schema: the zod schema it was made from (the
 * outermost: `z.date().nullable()`, not the z.date() inside), for asking which
 * form of a date the site reads. A symbol, so no client is ever sent it.
 */
export const DATE_ZOD = Symbol('astroadmin date zod');

// A YAML 1.1 timestamp as js-yaml reads it: date-only, or date and time. Seconds
// are optional here because a datetime-local input sends none (2026-01-16T09:30).
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP = /^(\d{4}-\d{1,2}-\d{1,2})(?:[Tt]|[ \t]+)(\d{1,2}:\d{2}(?::\d{2}(?:\.\d*)?)?)[ \t]*(Z|[-+]\d{1,2}(?::?\d{2})?)?$/;

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

export const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/**
 * `target[key] = value` as an OWN property, whatever the key. Content data is
 * parsed JSON or YAML, where `__proto__` is an ordinary key; assigning it
 * would call the prototype setter instead, and the key would vanish from the
 * save. The result is still a plain object for JSON.stringify and js-yaml.
 */
export function setOwn(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

// ---------------------------------------------------------------------------
// Date text
// ---------------------------------------------------------------------------

/**
 * A Date from a TIMESTAMP string, read as YAML reads it: no zone means UTC.
 * (new Date() would read '2026-01-16T09:30' as local time.)
 * @returns {Date|null}
 */
function parseTimestamp(text) {
  const match = text.match(TIMESTAMP);
  if (!match) return null;
  const [, day, time, zone] = match;
  const [year, month, dayOfMonth] = day.split('-').map((part) => part.padStart(2, '0'));
  const [hours, ...rest] = time.split(':');
  let offset = 'Z';
  if (zone && zone !== 'Z') {
    const sign = zone[0];
    const digits = zone.slice(1).replace(':', '');
    offset = `${sign}${digits.slice(0, 2).padStart(2, '0')}:${(digits.slice(2) || '00').padEnd(2, '0')}`;
  }
  const iso = `${year.padStart(4, '0')}-${month}-${dayOfMonth}T${hours.padStart(2, '0')}:${rest.join(':')}${rest.length === 1 ? ':00' : ''}${offset}`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Dates written back as date-only text (`2026-01-15`, not the ISO string).
const dateOnlyDates = new WeakSet();

/** The Date a string from the editor means, or null when it is not one. */
function dateFromText(text) {
  if (!DATE_ONLY.test(text)) return parseTimestamp(text);
  const date = new Date(`${text}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return null;
  dateOnlyDates.add(date);
  return date;
}

/**
 * Remember which of an entry's stored Dates its frontmatter writes date-only,
 * so that rewriting the key around one (a sibling in its block was edited)
 * does not turn `2026-01-15` into `2026-01-15T00:00:00.000Z`.
 * @param {*} data - the parsed frontmatter
 * @param {string} yamlText - the text it was parsed from
 */
export function noteDateOnlyText(data, yamlText) {
  if (data instanceof Date) {
    if (Number.isNaN(data.getTime()) || !data.toISOString().endsWith('T00:00:00.000Z')) return;
    const day = data.toISOString().slice(0, 10);
    if (new RegExp(`${day}(?![\\dTt]|[ \\t]+\\d)`).test(yamlText)) dateOnlyDates.add(data);
  } else if (Array.isArray(data) || isPlainObject(data)) {
    for (const value of Object.values(data)) noteDateOnlyText(value, yamlText);
  }
}

/**
 * `value` dumped by `dump`, its date-only Dates written as `2026-01-15`. Each
 * goes through the dump as a plain word, then replaced by the day. (Content
 * holding that very word would be changed too; the serialiser parses every
 * document back, and writes the plain dump instead.)
 * @param {*} value
 * @param {(value: *) => string} dump
 */
export function dumpWithDateOnly(value, dump) {
  const days = [];
  const standIn = (node) => {
    if (node instanceof Date && dateOnlyDates.has(node)) {
      days.push(node.toISOString().slice(0, 10));
      return `astroadminDay${days.length - 1}x`;
    }
    if (Array.isArray(node)) return node.map(standIn);
    if (!isPlainObject(node)) return node;
    const copy = {};
    for (const [key, item] of Object.entries(node)) setOwn(copy, key, standIn(item));
    return copy;
  };
  const prepared = standIn(value);
  if (days.length === 0) return dump(value);
  return dump(prepared).replace(/astroadminDay(\d+)x/g, (word, index) => days[Number(index)] ?? word);
}

// ---------------------------------------------------------------------------
// The schema at a value
// ---------------------------------------------------------------------------

const branchesOf = (node) => node.anyOf || node.oneOf;

/** Whether a node is a date: marked itself, or in one of its branches. */
export function isDateNode(node) {
  return Boolean(node) && (node[DATE_MARKER] === true
    || [...(node.anyOf || []), ...(node.oneOf || []), ...(node.allOf || [])].some(isDateNode));
}

/** Whether a node or one of its branches is marked as taking date text (DATE_TEXT_MARKER). */
function takesDateText(node) {
  return Boolean(node) && (node[DATE_TEXT_MARKER] === true || (branchesOf(node) || []).some(takesDateText));
}

/** Whether a node takes a Date and no text, as far as the JSON Schema tells. */
function refusesDateText(node) {
  if (!node || node[DATE_TEXT_MARKER] === true) return false;
  if (node[DATE_MARKER] === true) return true;
  if (Array.isArray(node.allOf)) return node.allOf.some(refusesDateText);
  const branches = (branchesOf(node) || []).filter((branch) => branch?.type !== 'null');
  return branches.length > 0 && branches.every(refusesDateText);
}

/**
 * How well the site's zod reads one form of a date: 0 refused, 1 accepted but
 * lost (nothing, or what the schema makes of anything, as a .catch() does), 2
 * made into something else, 3 read as that date or kept as that text.
 */
async function readingOf(zodSchema, form, text, date) {
  const result = await askSchema(zodSchema, form);
  if (!result.success) return 0;
  const { data } = result;
  if (data === null || data === undefined) return 1;
  if (data === text || (data instanceof Date && data.getTime() === date.getTime())) return 3;
  const ofAnything = await askSchema(zodSchema, {}).catch(() => null); // site code can throw on it
  return ofAnything?.success && JSON.stringify(ofAnything.data) === JSON.stringify(data) ? 1 : 2;
}

/**
 * Whether the site reads a date better unquoted (> 0) or as text (< 0), or
 * reads both alike (0). The site's own zod answers; its JSON Schema only where
 * there is none to ask, or it does not answer (an async refinement rejects, or
 * takes too long). Where it throws on one form, as a preprocessor's
 * value.trim() does on a Date, and reads the other as the date, that settles it.
 */
async function gainOfDate(node, text, date) {
  const zodSchema = node?.[DATE_ZOD];
  if (zodSchema) {
    const readings = await Promise.allSettled([new Date(date), text].map((form) => readingOf(zodSchema, form, text, date)));
    const [asDate, asText] = readings.map(({ value }) => value);
    if (asDate !== undefined && asText !== undefined) return asDate - asText;
    if (asDate === 3 || asText === 3) return asDate === 3 ? 1 : -1;
  }
  return refusesDateText(node) ? 1 : 0;
}

/**
 * Whether an object schema can hold `value`, as far as its fixed values tell:
 * a block's `type: { const: 'hero' }` must be the value's.
 */
function fixedValuesFit(node, value) {
  return Object.entries(node.properties || {}).every(([key, property]) => {
    if (!hasOwn(value, key)) return true;
    if (property && hasOwn(property, 'const')) return property.const === value[key];
    return !Array.isArray(property?.enum) || property.enum.includes(value[key]);
  });
}

/** Whether a schema is of an object's or an array's type, as `value` is, or does not say. */
function typeFits(node, value) {
  return node?.type === undefined || [node.type].flat().includes(Array.isArray(value) ? 'array' : 'object');
}

/**
 * The schemas `value` (an object or an array) may be held by: unions opened,
 * branches of another type or another block left out. Fixed values choose
 * between branches only: an entry whose one schema refuses its `status` is
 * still that schema's. Each is a list of the nodes that apply together (an
 * allOf's parts).
 * @returns {Array<Array<Object>>}
 */
function schemasHolding(node, value) {
  if (!node || typeof node !== 'object' || !typeFits(node, value)) return [];
  if (Array.isArray(branchesOf(node))) {
    const branches = branchesOf(node).filter((branch) => typeFits(branch, value));
    return branches
      .filter((branch) => branches.length === 1 || !isPlainObject(value) || fixedValuesFit(branch, value))
      .flatMap((branch) => schemasHolding(branch, value));
  }
  if (!Array.isArray(node.allOf)) return [[node]];
  return node.allOf.reduce(
    (combined, part) => combined.flatMap((parts) => schemasHolding(part, value).map((more) => [...parts, ...more])),
    [[node]]
  );
}

/** The schemas of an object's key, one for each schema that may hold the object. */
function schemasOfKey(holders, key) {
  return holders.map((parts) => {
    const declared = parts.filter((node) => node.properties && hasOwn(node.properties, key)).map((node) => node.properties[key]);
    if (declared.length > 0) return declared.length === 1 ? declared[0] : { allOf: declared };
    return parts.map((node) => node.additionalProperties).find((extra) => extra && typeof extra === 'object') ?? null;
  });
}

/** The schemas of an array's item (a tuple's by position). */
function schemasOfItem(holders, index) {
  return holders.map((parts) => {
    const node = parts.find((part) => part.items || part.prefixItems) || {};
    const tuple = node.prefixItems || (Array.isArray(node.items) ? node.items : null);
    return (tuple ? tuple[index] : node.items) ?? null;
  });
}

// ---------------------------------------------------------------------------
// Which stored value a sent one was
// ---------------------------------------------------------------------------

/**
 * What is known of the stored value a sent one was made from.
 * @typedef {Object} Origin
 * @property {*} stored - the value itself, where it is certain which one it is
 * @property {Array<*>} candidates - every stored value it may be. They may only
 *   say how the SAME value was written, never supply one that was not sent.
 */

const originOf = (stored) => ({ stored, candidates: stored === undefined ? [] : [stored] });

/** The origin of an object's key. */
function originOfKey({ stored, candidates }, key) {
  const holds = (value) => isPlainObject(value) && hasOwn(value, key);
  return {
    stored: holds(stored) ? stored[key] : undefined,
    candidates: candidates.filter(holds).map((value) => value[key]),
  };
}

/**
 * Beyond this many comparisons (a thousand rows edited in a list that lost a
 * thousand), nothing is said of the rows that cannot be told apart.
 */
export const MAX_ROW_COMPARISONS = 1_000_000;

/** The schemas that may hold a row, which tell a block of one type from another. */
function kindOf(schemas, row) {
  return schemas.flatMap((schema) => schemasHolding(schema, row)).map((parts) => parts[parts.length - 1]);
}

const sameNodes = (left, right) => left.length === right.length && left.every((node, index) => node === right[index]);

/**
 * The origin of each item of `next`. A stored row it equals is the one it is,
 * and so is the row at its place when every other row is where it was. Any
 * other row was added, or edited while others moved or went: nothing says
 * which stored row it is, so it may be any that is left. A row the schemas
 * tell from it (a block of another type) is never it.
 * @param {Origin} origin - the list's
 * @param {Array<*>} next
 * @param {(index: number) => Array<Object|null>} schemasAt - an item's schemas
 * @returns {Array<Origin>}
 */
function originsOfItems({ stored, candidates }, next, schemasAt) {
  const rows = candidates.filter(Array.isArray).flat();
  const unused = new Map();
  rows.forEach((row, index) => {
    const text = JSON.stringify(row);
    if (unused.has(text)) unused.get(text).push(index);
    else unused.set(text, [index]);
  });
  const nextTexts = next.map((item) => JSON.stringify(item));
  const places = next.map((_, index) => {
    const equal = unused.get(nextTexts[index]) || [];
    return equal.includes(index) ? equal.splice(equal.indexOf(index), 1)[0] : -1;
  });
  nextTexts.forEach((text, index) => {
    if (places[index] < 0) places[index] = unused.get(text)?.shift() ?? -1;
  });

  const left = [...unused.values()].flat().sort((one, other) => one - other);
  const onlyOneChanged = Array.isArray(stored) && stored.length === next.length && left.length === 1
    && places.every((place, index) => place === index || (place < 0 && left[0] === index));
  const added = places.filter((place) => place < 0).length;
  const leftRows = added * left.length > MAX_ROW_COMPARISONS ? [] : left.map((index) => rows[index]);
  // Worked out once, since every item but a tuple's has the same schemas.
  let leftKinds = null;
  let kindSchemas = [];
  return places.map((place, index) => {
    if (place >= 0) return originOf(rows[place]);
    const schemas = schemasAt(index);
    if (leftKinds === null || !sameNodes(kindSchemas, schemas)) {
      kindSchemas = schemas;
      leftKinds = leftRows.map((row) => kindOf(schemas, row));
    }
    const kind = kindOf(schemas, next[index]);
    const possible = leftRows.filter((_, rowIndex) => sameNodes(leftKinds[rowIndex], kind));
    return { stored: onlyOneChanged ? possible[0] : undefined, candidates: possible };
  });
}

// ---------------------------------------------------------------------------

const isDate = (value) => value instanceof Date && !Number.isNaN(value.getTime());

/**
 * `next` (the entry as the editor sent it) with its dates as Dates. The editor
 * sends a date it left alone as stored (a Date as its ISO string) and an
 * edited one as `2026-01-15` or an ISO string.
 *
 * - The same instant as a stored Date it may be is that Date, so it compares
 *   equal and keeps its original text.
 * - Changed where a Date was stored (an unquoted YAML timestamp), it is a Date
 *   again, unless the site reads it better as text.
 * - Changed where date text was stored (quoted), it stays text: the site's
 *   z.coerce.date() takes it. Only where the site is sure to read it better as
 *   a Date (an older release quoted the dates it wrote) is it one.
 * - Anywhere else it is a Date only if every schema that may hold it there is a
 *   date, and none reads it better as text. Deeper inside a z.preprocess()
 *   that cannot be told, so it stays text there.
 *
 * @param {*} previous - the stored value
 * @param {*} next
 * @param {Array<Object|null>} [schemas] - the JSON Schemas (the parser's) that
 *   may hold the value; empty when unknown, and then nothing new is converted
 * @returns {Promise<*>}
 */
export function datesAsStored(previous, next, schemas = []) {
  return withDates(originOf(previous), next, schemas, false);
}

/**
 * @param {boolean} prepared - whether a z.preprocess() around it may turn date text into a Date
 * @param {number} [depth] - how deep in the entry it is: 1 for the entry's own keys
 */
async function withDates(origin, next, schemas, prepared, depth = 0) {
  if (Array.isArray(next) || isPlainObject(next)) {
    const holders = schemas.flatMap((schema) => schemasHolding(schema, next));
    const preparedHere = prepared || schemas.some(takesDateText);
    if (Array.isArray(next)) {
      const origins = originsOfItems(origin, next, (index) => schemasOfItem(holders, index));
      return Promise.all(next.map((item, index) => withDates(origins[index], item, schemasOfItem(holders, index), preparedHere, depth + 1)));
    }
    // At once, so a schema that never answers costs a save one time limit.
    const values = await Promise.all(Object.entries(next).map(([key, value]) => (
      withDates(originOfKey(origin, key), value, schemasOfKey(holders, key), preparedHere, depth + 1))));
    const restored = {};
    Object.keys(next).forEach((key, index) => setOwn(restored, key, values[index]));
    return restored;
  }
  if (typeof next !== 'string') return next;
  const { stored, candidates } = origin;
  if (stored === next) return next;
  const sameInstant = candidates.find((candidate) => isDate(candidate) && candidate.toISOString() === next);
  if (sameInstant) return sameInstant;

  const date = dateFromText(next);
  if (!date) return next;
  const gains = await Promise.all(schemas.map((schema) => gainOfDate(schema, next, date)));
  if (isDate(stored)) return gains.length > 0 && gains.every((gain) => gain < 0) ? next : date;
  if (gains.length === 0) return next;
  if ((typeof stored === 'string' && dateFromText(stored)) || candidates.includes(next)) {
    return !prepared && gains.every((gain) => gain > 0) ? date : next;
  }
  return !(prepared && depth > 1) && schemas.every(isDateNode) && gains.every((gain) => gain >= 0) ? date : next;
}
