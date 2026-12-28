/**
 * Schema warnings in plain words (#60), from real zod 4 and zod 3 schemas:
 * server/utils/issue-sentences.js through validateAgainstSchema, and what the
 * editor and the publish refusal show (happy-dom).
 *
 * Pins:
 *   - a message zod worded itself gets `plain`, the rest of a sentence that
 *     starts with the field's name ('needs a number'), for every issue code a
 *     content schema commonly raises, in both zod versions, at any depth;
 *   - a message the site wrote never does, however it was written: on a check,
 *     as required_error, in a refinement, a superRefine, a transform, a
 *     schema's error map, zod's global error map or another language. It is
 *     compared with what zod's own map says, never recognised by its English;
 *   - the raw message always stays beside it, and `plain` never holds the
 *     value that was refused;
 *   - the editor shows the sentence, with the raw message in a closed
 *     "Technical details"; the publish panel and its plain-text form too.
 *
 *   bun tests/plain-warnings.test.js     (<1 s)
 */

import assert from 'node:assert';
import { Window } from 'happy-dom';
import { z as z4 } from 'zod';
import { z as z3 } from 'zod/v3';

const window = new Window({ url: 'http://localhost/' });
globalThis.window = window;
for (const name of ['document', 'FormData', 'CSS', 'HTMLElement']) globalThis[name] = window[name];

const contentValidation = await import('../server/utils/content-validation.js');
const validateAgainstSchema = (schema, data) => contentValidation.validateAgainstSchema({ schema: {}, _zodSchema: schema }, data);
const { refusalText } = await import('../server/api/publish.js');
const { showEntryProblems, renderPublishProblems } = await import('../ui/content-problems.js');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`✅ ${name}`);
  } catch (error) {
    failed++;
    console.log(`❌ ${name}\n   ${String(error.message).split('\n').slice(0, 14).join('\n   ')}`);
  }
}

/** The one issue a value raises under `field`. */
async function issueFor(z, schema, value) {
  const data = value === undefined ? {} : { field: value };
  const { issues } = await validateAgainstSchema(z.object({ field: schema }), data);
  assert.equal(issues.length, 1, JSON.stringify(issues));
  return issues[0];
}

const SECRET = 'sekrit-value';
/** [what is wrong, the schema, the value, the sentence after the name] */
const defaults = (z) => [
  ['missing text', z.string(), undefined, 'is required'],
  ['null text', z.string(), null, 'is required'],
  ['missing number', z.number(), undefined, 'needs a number'],
  ['missing date', z.date(), undefined, 'needs a valid date'],
  ['missing list', z.array(z.string()), undefined, 'is required'],
  ['missing object', z.object({}), undefined, 'is required'],
  ['text for a number', z.number(), SECRET, 'needs a number'],
  ['number for text', z.string(), 7, 'needs text'],
  ['text for a date', z.date(), SECRET, 'needs a valid date'],
  ['a date that is no date', z.coerce.date(), SECRET, 'needs a valid date'],
  ['text for a yes/no', z.boolean(), SECRET, 'needs a yes or no answer'],
  ['fraction for a whole number', z.number().int(), 1.5, 'needs a whole number'],
  ['empty text', z.string().min(1), '', 'cannot be empty'],
  ['short text', z.string().min(20), SECRET, 'needs at least 20 characters'],
  ['long text', z.string().max(1), SECRET, 'can have at most 1 character'],
  ['wrong length', z.string().length(3), SECRET, 'needs exactly 3 characters'],
  ['few items', z.array(z.string()).min(1), [], 'needs at least 1 item'],
  ['many items', z.array(z.string()).max(1), ['a', 'b'], 'can have at most 1 item'],
  ['small number', z.number().min(3), 1, 'must be 3 or more'],
  ['big number', z.number().max(3), 9, 'must be 3 or less'],
  ['not positive', z.number().positive(), -4, 'must be more than 0'],
  ['early date', z.date().min(new Date('2026-05-01')), new Date('2020-01-01'), 'must be 2026-05-01 or later'],
  ['email', z.string().email(), SECRET, 'needs a valid email address'],
  ['web address', z.string().url(), SECRET, 'needs a full web address, such as https://example.com'],
  ['date text', z.string().date(), SECRET, 'needs a date, such as 2026-05-01'],
  ['pattern', z.string().regex(/^a+$/), SECRET, 'is not in the format this site expects'],
  ['start', z.string().startsWith('/'), SECRET, 'must start with “/”'],
  ['choice', z.enum(['left', 'right']), SECRET, 'must be one of: “left”, “right”'],
  ['no choice made', z.enum(['left', 'right']), undefined, z === z3 ? 'is required' : 'must be one of: “left”, “right”'],
  ['fixed value', z.literal('on'), SECRET, 'must be “on”'],
  ['step', z.number().multipleOf(5), 7, 'must be a multiple of 5'],
  ['unknown key', z.object({}).strict(), { extra: SECRET }, 'has a field this site does not use: “extra”'],
  ['either of two', z.union([z.number(), z.boolean()]), SECRET, 'has a value this site does not accept'],
];

for (const [label, z] of [['zod 4', z4], ['zod 3', z3]]) {
  await check(`${label}: each message zod words itself is said in plain words, the raw one kept`, async () => {
    const wrong = [];
    for (const [what, schema, value, sentence] of defaults(z)) {
      const issue = await issueFor(z, schema, value);
      const raw = (await z.object({ field: schema }).safeParseAsync(value === undefined ? {} : { field: value })).error.issues[0].message;
      if (issue.plain !== sentence) wrong.push(`${what}: ${JSON.stringify(issue)}`);
      if (issue.message !== raw) wrong.push(`${what}: raw message ${issue.message}`);
      if (String(issue.plain).includes(SECRET)) wrong.push(`${what}: holds the refused value`);
    }
    assert.deepEqual(wrong, []);
  });

  await check(`${label}: a message the site wrote is never replaced`, async () => {
    const own = 'Pick something nice';
    const required = z === z3 ? z.string({ required_error: own }) : z.string({ error: own });
    const errorMap = z === z3 ? z.string({ errorMap: () => ({ message: own }) }) : z.string({ error: () => own });
    const cases = [
      ['on a check', z.string().min(5, own), 'x'],
      ['on a check, as an object', z.string().email({ message: own }), 'x'],
      ['required', required, undefined],
      ['error map', errorMap, 4],
      ['refine', z.string().refine(() => false, { message: own }), 'x'],
      ['superRefine, with a standard code', z.string().superRefine((value, context) => context.addIssue({
        code: 'too_small', minimum: 9, type: 'string', origin: 'string', inclusive: true, message: own,
      })), 'x'],
      ['in a transform', z.string().transform((value, context) => {
        context.addIssue({ code: 'custom', message: own });
        return value;
      }), 'x'],
      ['close to zod\'s words', z.array(z.string()).min(1, 'Too small: expected array to have >=1 item'), []],
    ];
    for (const [what, schema, value] of cases) {
      const issue = await issueFor(z, schema, value);
      assert.ok(!('plain' in issue), `${what}: ${JSON.stringify(issue)}`);
      if (!what.startsWith('close')) assert.equal(issue.message, own, what);
    }
    // A site message beside a default one, on the same field and code.
    const { issues } = await validateAgainstSchema(z.object({ field: z.string().min(9).min(5, own) }), { field: 'x' });
    assert.deepEqual(issues.map((issue) => issue.plain), ['needs at least 9 characters', undefined], JSON.stringify(issues));
    assert.equal(issues[1].message, own);
  });

  await check(`${label}: a global error map's words, or another language's, are left as they are`, async () => {
    const schema = z.object({ field: z.number(), other: z.string() });
    const restore = z === z3 ? z3.getErrorMap() : z4.config();
    const previous = z === z3 ? restore : { customError: restore.customError, localeError: restore.localeError };
    if (z === z3) z3.setErrorMap((issue, context) => ({ message: issue.path[0] === 'other' ? 'Le nom manque' : context.defaultError }));
    else z4.config(z4.locales.fr());
    try {
      const { issues } = await validateAgainstSchema(schema, {});
      if (z === z3) assert.deepEqual(issues.map((issue) => issue.plain), ['needs a number', undefined], JSON.stringify(issues));
      else assert.deepEqual(issues.map((issue) => 'plain' in issue), [false, false], JSON.stringify(issues));
    } finally {
      if (z === z3) z3.setErrorMap(previous);
      else z4.config(previous);
    }
    assert.equal((await validateAgainstSchema(schema, {})).issues[0].plain, 'needs a number', 'control: plain again');
  });

  await check(`${label}: a problem deep in a list of blocks, and an async schema`, async () => {
    const block = z.discriminatedUnion('type', [z.object({ type: z.literal('a'), order: z.number() }), z.object({ type: z.literal('b') })]);
    const schema = z.object({ blocks: z.array(block), slug: z.string().refine(async () => true) });
    const { issues } = await validateAgainstSchema(schema, { slug: 's', blocks: [{ type: 'b' }, { type: 'a', order: SECRET }, { type: SECRET }] });
    assert.deepEqual(issues.map(({ path, plain }) => ({ path, plain })), [
      { path: 'blocks[1].order', plain: 'needs a number' },
      { path: 'blocks[2].type', plain: 'has a value this site does not accept' },
    ], JSON.stringify(issues));
    assert.deepEqual(await validateAgainstSchema(schema, { slug: 's', blocks: [] }), { status: 'valid', issues: [] });
  });
}

const RAW = 'Invalid input: expected number, received undefined';
const ISSUES = [
  { path: 'order', message: RAW, plain: 'needs a number' },
  { path: 'link', message: 'Paste a link that starts with /' },
  { path: 'side', message: 'Invalid option', plain: 'must be one of: “left”, “right”', accepted: ['left', 'right'] },
];

await check('the editor shows the sentence; zod\'s words are in a closed "Technical details"', () => {
  const form = document.createElement('form');
  form.innerHTML = '<div class="form-group"><input name="order"></div><div class="form-group"><input name="link"></div>';
  document.body.appendChild(form);
  showEntryProblems(form, { status: 'invalid', issues: ISSUES });
  const summary = form.querySelector('.entry-problems');
  assert.deepEqual([...summary.querySelectorAll(':scope > ul > li')].map((line) => line.textContent), [
    'Order needs a number.', 'Link: Paste a link that starts with /', 'Side must be one of: “left”, “right”.',
  ]);
  assert.deepEqual([...form.querySelectorAll('.field-problem')].map((line) => line.textContent), ['Order needs a number.', 'Paste a link that starts with /']);
  const details = summary.querySelector('details');
  assert.equal(details.open, false);
  assert.deepEqual([...details.querySelectorAll('li')].map((line) => line.textContent), [`order: ${RAW}`, 'side: Invalid option']);
  showEntryProblems(form, { status: 'invalid', issues: [ISSUES[1]] });
  assert.equal(form.querySelector('details'), null, 'nothing reworded, nothing to unfold');
  form.remove();
});

await check('a publish refusal is worded the same, in the panel and as text', () => {
  const entries = [{ collection: 'pages', slug: 'home', editable: true, validation: 'invalid', issues: ISSUES }];
  const panel = document.createElement('div');
  panel.append(renderPublishProblems({ message: 'Not published.', check: { problems: [], entries } }));
  const text = panel.textContent;
  assert.ok(text.includes('Order needs a number.'), text);
  assert.ok(text.includes('Link: Paste a link that starts with /'), text);
  assert.equal(text.split('“left”').length, 2, `the choices are listed once: ${text}`);
  assert.ok([...panel.querySelectorAll('details')].some((details) => !details.open && details.textContent.includes(`order: ${RAW}`)), text);
  assert.equal(refusalText([], entries), [
    'pages/home', '  order: needs a number.', '  link: Paste a link that starts with /', '  side: must be one of: “left”, “right”.',
  ].join('\n'));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
