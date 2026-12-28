/**
 * Dates in a saved markdown entry.
 *
 * The editor sends every date as a string, and z.date() accepts only what YAML
 * reads as one: an UNQUOTED timestamp. So a save puts Dates back (datesAsStored)
 * where the stored entry held one, and makes one of a new value where the
 * collection's schema says the field is a date (DATE_MARKER), at any depth.
 * Nothing is guessed from a string that merely looks like a date.
 */

import { DATE_MARKER, DATE_TEXT_MARKER } from '../../ui/schema-markers.js';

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
function isDateNode(node) {
  return Boolean(node) && (node[DATE_MARKER] === true
    || [...(node.anyOf || []), ...(node.oneOf || []), ...(node.allOf || [])].some(isDateNode));
}

/** Whether a node takes a Date and no text: quoted date text there is refused. */
function refusesDateText(node) {
  if (!node) return false;
  if (node[DATE_MARKER] === true) return node[DATE_TEXT_MARKER] !== true;
  if (Array.isArray(node.allOf)) return node.allOf.some(refusesDateText);
  const branches = (branchesOf(node) || []).filter((branch) => branch?.type !== 'null');
  return branches.length > 0 && branches.every(refusesDateText);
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

/**
 * The schemas `value` (an object or an array) may be held by: unions opened,
 * branches of another type or another block left out. Each is a list of the
 * nodes that apply together (an allOf's parts).
 * @returns {Array<Array<Object>>}
 */
function schemasHolding(node, value) {
  if (!node || typeof node !== 'object') return [];
  const branches = branchesOf(node);
  if (Array.isArray(branches)) return branches.flatMap((branch) => schemasHolding(branch, value));
  const typed = node.type === undefined ? null : [node.type].flat();
  if (typed && !typed.includes(Array.isArray(value) ? 'array' : 'object')) return [];
  if (isPlainObject(value) && !fixedValuesFit(node, value)) return [];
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
// Matching a list's items with the stored ones
// ---------------------------------------------------------------------------

// Beyond this many comparisons, items that match nothing exactly go by position.
const MAX_ITEM_COMPARISONS = 40_000;

/** Whether two items are held by the same schemas (two blocks of one type). */
function sameKind(left, right, schemas) {
  if (!isPlainObject(left) || !isPlainObject(right)) return true;
  const holders = (value) => schemas.flatMap((schema) => schemasHolding(schema, value)).map((parts) => parts[parts.length - 1]);
  const leftHolders = holders(left);
  const rightHolders = holders(right);
  return leftHolders.length === rightHolders.length && leftHolders.every((node, index) => node === rightHolders[index]);
}

/**
 * For each item of `next`, the stored item it is: the one it equals, else the
 * most alike of the rest, else the one at its place. An item the editor added
 * or moved must not take the type of whatever used to stand there.
 * @returns {Array<*>} `undefined` for an item with no stored one
 */
function storedItemsFor(previous, next, schemas) {
  const texts = previous.map((item) => JSON.stringify(item));
  const nextTexts = next.map((item) => JSON.stringify(item));
  const unused = new Set(previous.keys());
  const matched = new Array(next.length).fill(undefined);
  const pending = new Set(next.keys());
  const take = (nextIndex, previousIndex) => {
    matched[nextIndex] = previous[previousIndex];
    unused.delete(previousIndex);
    pending.delete(nextIndex);
  };
  for (const index of [...pending]) if (unused.has(index) && texts[index] === nextTexts[index]) take(index, index);
  const byText = new Map();
  for (const index of unused) byText.set(texts[index], [...(byText.get(texts[index]) || []), index]);
  for (const index of [...pending]) {
    const equal = byText.get(nextTexts[index]);
    if (equal && equal.length > 0) take(index, equal.shift());
  }

  const likeness = [];
  if (pending.size * unused.size <= MAX_ITEM_COMPARISONS) {
    for (const nextIndex of pending) {
      for (const previousIndex of unused) {
        const [item, stored] = [next[nextIndex], previous[previousIndex]];
        if (!sameKind(stored, item, schemas)) continue;
        const shared = isPlainObject(item) && isPlainObject(stored)
          ? Object.keys(item).filter((key) => hasOwn(stored, key) && JSON.stringify(stored[key]) === JSON.stringify(item[key])).length
          : 0;
        const score = shared + (nextIndex === previousIndex ? 0.5 : 0);
        if (score > 0) likeness.push({ nextIndex, previousIndex, score });
      }
    }
    likeness.sort((left, right) => right.score - left.score);
  } else {
    for (const index of pending) if (sameKind(previous[index], next[index], schemas)) likeness.push({ nextIndex: index, previousIndex: index });
  }
  for (const { nextIndex, previousIndex } of likeness) {
    if (pending.has(nextIndex) && unused.has(previousIndex)) take(nextIndex, previousIndex);
  }
  return matched;
}

// ---------------------------------------------------------------------------

/**
 * `next` (the entry as the editor sent it) with its dates as Dates:
 *
 * - where `previous` held a Date (an unquoted YAML timestamp), the string the
 *   editor made from it becomes one again. The same instant, or the same day
 *   sent from a date input, is the stored Date itself, so it compares equal
 *   and keeps its original text;
 * - where `previous` held date text (quoted), it stays text: the site's
 *   z.coerce.date() takes it. Only where every schema refuses text (an older
 *   release quoted the dates it wrote) is a CHANGED value a Date;
 * - anywhere else, a string becomes a Date only if every schema that may hold
 *   it there is a date.
 *
 * @param {*} previous - the stored value
 * @param {*} next
 * @param {Array<Object|null>} [schemas] - the JSON Schemas (the parser's) that
 *   may hold the value; empty when unknown, and then nothing new is converted
 */
export function datesAsStored(previous, next, schemas = []) {
  if (Array.isArray(next)) {
    const holders = schemas.flatMap((schema) => schemasHolding(schema, next));
    const itemSchemas = next.map((_, index) => schemasOfItem(holders, index));
    const stored = Array.isArray(previous) ? storedItemsFor(previous, next, itemSchemas[0] || []) : [];
    return next.map((item, index) => datesAsStored(stored[index], item, itemSchemas[index]));
  }
  if (isPlainObject(next)) {
    const holders = schemas.flatMap((schema) => schemasHolding(schema, next));
    const restored = {};
    for (const [key, value] of Object.entries(next)) {
      const storedValue = isPlainObject(previous) && hasOwn(previous, key) ? previous[key] : undefined;
      setOwn(restored, key, datesAsStored(storedValue, value, schemasOfKey(holders, key)));
    }
    return restored;
  }
  if (typeof next !== 'string') return next;
  if (previous instanceof Date && !Number.isNaN(previous.getTime())) {
    const iso = previous.toISOString();
    if (next === iso || (DATE_ONLY.test(next) && next === iso.slice(0, 10))) return previous;
    return dateFromText(next) ?? next;
  }
  if (typeof previous === 'string' && dateFromText(previous)) {
    const repair = next !== previous && schemas.length > 0 && schemas.every(refusesDateText);
    return repair ? dateFromText(next) ?? next : next;
  }
  return schemas.length > 0 && schemas.every(isDateNode) ? dateFromText(next) ?? next : next;
}
