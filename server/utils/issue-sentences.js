/**
 * Schema problems in plain words (#60): zod's own wording ("Invalid input:
 * expected number, received undefined") as the rest of a sentence that starts
 * with the field's name ("needs a number").
 *
 * Only zod's DEFAULT messages are replaced. A message the site wrote is the
 * site's advice to its editors and is never touched. Telling the two apart is
 * not done by reading the message: for each issue with no message of its own,
 * zod calls the error map a parse is given, with the raw issue. This one
 * changes nothing. It asks zod's own English error map what it says of that
 * issue, and only an issue whose final message is exactly that is described.
 * So a site's global error map, another language or another zod version's
 * wording each leave the message as it is.
 *
 * Nothing here holds the refused value: a sentence names what the schema
 * accepts, and for unrecognised keys the entry's own key names.
 */

import path from 'path';
import { pathToFileURL } from 'url';
import { config } from '../config.js';
import { askSchema } from './ask-schema.js';

/** @typedef {(issue: Object) => (string|undefined)} DefaultWording */

let loadingWordings = null;

/**
 * The default wording of each zod major version, from the site's own zod
 * first (the copy its schemas are bundled from), then the one AstroAdmin finds.
 * @returns {Promise<{3: DefaultWording[], 4: DefaultWording[]}>}
 */
function defaultWordings() {
  loadingWordings ??= (async () => {
    const siteZod = (file) => pathToFileURL(path.join(config.paths.projectRoot, 'node_modules', 'zod', file)).href;
    const load = async (specifiers, read) => {
      const found = [];
      for (const specifier of specifiers) {
        try {
          const wording = read(await import(specifier));
          if (wording) found.push(wording);
        } catch {
          // That zod does not hold this major version.
        }
      }
      return found;
    };
    return {
      4: await load([siteZod('v4/index.js'), 'zod/v4'], (zod) => {
        const localeError = zod.locales?.en?.().localeError;
        return localeError && ((issue) => {
          const wording = localeError(issue);
          return typeof wording === 'string' ? wording : wording?.message;
        });
      }),
      3: await load([siteZod('index.js'), siteZod('v3/index.js'), 'zod/v3'], (zod) => (
        zod.defaultErrorMap && ((issue) => zod.defaultErrorMap(issue, { data: undefined, defaultError: '' }).message)
      )),
    };
  })();
  return loadingWordings;
}

const samePath = (a, b) => JSON.stringify((a || []).map(String)) === JSON.stringify((b || []).map(String));

/**
 * Parse data with a site's schema (zod 3 or zod 4), and say in plain words
 * what each issue zod worded itself asks for.
 * @param {Object} zodSchema
 * @param {*} data
 * @returns {Promise<Array<{issue: Object, plain: string|null}>>} the issues in
 *   zod's order; `plain` null when the message is the site's, or unknown
 */
export async function findIssues(zodSchema, data) {
  const major = zodSchema._zod ? 4 : 3;
  const wordings = (await defaultWordings())[major];
  /** @type {Array<{raw: Object, wording: string}>} issues zod worded itself, maybe */
  const defaults = [];
  const note = (raw) => {
    try {
      for (const wordingOf of wordings) defaults.push({ raw, wording: wordingOf(raw) });
    } catch {
      // An issue this zod's own map cannot word is left as it is.
    }
  };
  const errorMap = major === 4
    ? { error: (raw) => { note(raw); return undefined; } }
    : { errorMap: (raw, context) => { note(raw); return { message: context.defaultError }; } };

  const result = await askSchema(zodSchema, data, errorMap);
  if (result.success) return [];
  return result.error.issues.map((issue) => {
    const match = defaults.find(({ raw, wording }) => wording === issue.message
      && raw.code === issue.code && samePath(raw.path, issue.path));
    return { issue, plain: match ? describe(match.raw, major) : null };
  });
}

const quoted = (value) => (value === '' ? '(empty)' : `“${String(value)}”`);
const counted = (count, noun) => `${count} ${noun}${String(count) === '1' ? '' : 's'}`;

/** What a value of each expected type is called; a type not here is not named. */
const TYPE_NAMES = {
  string: 'text',
  number: 'a number',
  nan: 'a number',
  int: 'a whole number',
  integer: 'a whole number',
  bigint: 'a whole number',
  boolean: 'a yes or no answer',
  date: 'a valid date',
  array: 'a list',
};

/** Types whose name says nothing useful about an empty field. */
const REQUIRED_ONLY = new Set(['string', 'array']);

const FORMATS = {
  email: 'needs a valid email address',
  url: 'needs a full web address, such as https://example.com',
  date: 'needs a date, such as 2026-05-01',
  datetime: 'needs a date and time, such as 2026-05-01T14:30:00Z',
  time: 'needs a time, such as 14:30:00',
};

/**
 * The rest of a sentence that starts with the field's name, with no full stop,
 * or null when there is nothing clearer to say than zod's message.
 * @param {Object} issue - the raw issue zod gave the error map
 * @param {3|4} major - whose issue shape it is
 * @returns {string|null}
 */
function describe(issue, major) {
  const missing = major === 4
    ? issue.input === undefined || issue.input === null
    : issue.received === 'undefined' || issue.received === 'null';
  switch (issue.code) {
    case 'invalid_type': {
      const name = Object.hasOwn(TYPE_NAMES, issue.expected) ? TYPE_NAMES[issue.expected] : null;
      if (missing && (name === null || REQUIRED_ONLY.has(issue.expected))) return 'is required';
      return name === null ? 'has the wrong kind of value' : `needs ${name}`;
    }
    case 'invalid_date': // zod 3
      return 'needs a valid date';
    case 'not_finite': // zod 3
      return 'needs a number';
    case 'invalid_value':
      return describeChoices(issue.values);
    case 'invalid_enum_value': // zod 3
      return describeChoices(issue.options);
    case 'invalid_literal': // zod 3
      return describeChoices([issue.expected]);
    case 'too_small':
      return describeLimit(issue, issue.minimum, 'small');
    case 'too_big':
      return describeLimit(issue, issue.maximum, 'big');
    case 'invalid_format':
      return describeFormat(issue.format, issue);
    case 'invalid_string': { // zod 3: a format's name, or {startsWith: 'x'}
      const check = issue.validation;
      if (typeof check === 'string') return describeFormat(check, {});
      if (check?.startsWith !== undefined) return describeFormat('starts_with', { prefix: check.startsWith });
      if (check?.endsWith !== undefined) return describeFormat('ends_with', { suffix: check.endsWith });
      return describeFormat('includes', { includes: check?.includes });
    }
    case 'not_multiple_of':
      return `must be a multiple of ${issue.divisor ?? issue.multipleOf}`;
    case 'unrecognized_keys':
      return `has ${issue.keys.length === 1 ? 'a field' : 'fields'} this site does not use: ${issue.keys.map(quoted).join(', ')}`;
    case 'invalid_union':
    case 'invalid_union_discriminator': // zod 3
      return missing ? 'is required' : 'has a value this site does not accept';
    default:
      return null;
  }
}

/** A fixed set of accepted values. */
function describeChoices(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  return values.length === 1 ? `must be ${quoted(values[0])}` : `must be one of: ${values.map(quoted).join(', ')}`;
}

/** A length, count, size or date limit. zod 3 calls the origin `type`. */
function describeLimit(issue, limit, direction) {
  const origin = issue.origin ?? issue.type;
  const small = direction === 'small';
  if (limit === undefined || limit === null) return null;
  if (origin === 'date') {
    const date = new Date(typeof limit === 'bigint' ? Number(limit) : limit);
    if (Number.isNaN(date.getTime())) return null;
    const day = date.toISOString().slice(0, 10);
    if (issue.inclusive === false) return `must be ${small ? 'after' : 'before'} ${day}`;
    return `must be ${day} or ${small ? 'later' : 'earlier'}`;
  }
  const unit = { string: 'character', array: 'item', set: 'item' }[origin];
  if (unit) {
    if (issue.exact) return `needs exactly ${counted(limit, unit)}`;
    if (origin === 'string' && small && Number(limit) === 1) return 'cannot be empty';
    return small ? `needs at least ${counted(limit, unit)}` : `can have at most ${counted(limit, unit)}`;
  }
  if (!['number', 'int', 'bigint'].includes(origin)) return null;
  if (issue.exact) return `must be ${limit}`;
  if (issue.inclusive === false) return `must be ${small ? 'more' : 'less'} than ${limit}`;
  return `must be ${limit} or ${small ? 'more' : 'less'}`;
}

/** A string format, by zod 4's name for it. */
function describeFormat(format, { prefix, suffix, includes }) {
  if (Object.hasOwn(FORMATS, format)) return FORMATS[format];
  if (format === 'starts_with') return `must start with ${quoted(prefix)}`;
  if (format === 'ends_with') return `must end with ${quoted(suffix)}`;
  if (format === 'includes') return `must include ${quoted(includes)}`;
  return 'is not in the format this site expects';
}
