/**
 * Which zod a content config's schemas are parsed with (#61).
 *
 * Astro has its own zod (4), exported by `astro:content` and `astro/zod`; a
 * bare `import 'zod'` is the site's own, which can be zod 3. The parser gave
 * every import the site's, so the form and the save warnings came from another
 * zod major than the build's, and it looked only in the site's own
 * node_modules, missing a zod hoisted above the site. image() and reference()
 * stand in for Astro's, and must work inside a schema of either.
 *
 * Throwaway sites with the real Astro linked: zod 3 beside Astro's zod 4, the
 * same hoisted above the site, no zod of its own, and a second copy of zod 4
 * that keeps its descriptions to itself (as zod 4 did before it shared them).
 *
 *   bun tests/two-zods.test.js
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAstroImageField } from '../ui/form-generator.js';
import { parseAstroSchemas } from '../server/utils/schema-parser.js';

const repoRoot = path.resolve(import.meta.dir, '..');
const realModules = path.join(repoRoot, 'node_modules');
const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-two-zods-')));

const linkAstro = (modules) => {
  fs.mkdirSync(modules, { recursive: true });
  fs.symlinkSync(path.join(realModules, 'astro'), path.join(modules, 'astro'), 'dir');
};
const addZod3 = (modules) => {
  fs.mkdirSync(path.join(modules, 'zod'), { recursive: true });
  fs.writeFileSync(path.join(modules, 'zod/package.json'), JSON.stringify({ name: 'zod', version: '3.25.0', type: 'module', main: 'index.js' }));
  fs.writeFileSync(path.join(modules, 'zod/index.js'), `export * from ${JSON.stringify(path.join(realModules, 'zod/v3/index.js'))};\n`);
};
function writeConfig(root, config) {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/content.config.ts'), config);
  return root;
}

// The same fields, in a schema of whichever `z` it is given.
const FIELDS = `(z, image) => z.object({
  title: z.string(),
  cover: image(),
  portrait: image().describe('Portrait').optional(),
  nullable: image().nullable(),
  refined: image().refine((value) => value.endsWith('.png'), { message: 'Use a PNG' }).optional(),
  photos: z.array(z.object({ src: image(), alt: z.string() })).optional(),
  author: reference('team'),
  editors: z.array(reference('team')).optional(),
  editor: reference('team').nullish(),
  blocks: z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('hero'), photo: image().optional(), lead: reference('team') }),
    z.object({ type: z.literal('text'), body: z.string() }),
  ])).optional(),
})`;
const MIXED_CONFIG = `import { defineCollection, reference, z } from 'astro:content';
import { z as astroZ } from 'astro/zod';
import { z as siteZ } from 'zod';
const fields = ${FIELDS};
export const collections = {
  // zod 4 only: under zod 3 this line throws and no collection loads.
  team: defineCollection({ schema: z.object({ contact: z.email() }) }),
  viaContent: defineCollection({ schema: ({ image }) => fields(z, image) }),
  viaAstroZod: defineCollection({ schema: ({ image }) => fields(astroZ, image) }),
  viaSiteZod: defineCollection({ schema: ({ image }) => fields(siteZ, image) }),
};
`;

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`✅ ${name}`);
  } catch (error) {
    failed++;
    console.log(`❌ ${name}\n   ${String(error.message).slice(0, 1500)}`);
  }
}

const zodMajor = (schema) => (schema._zod ? 4 : 3);
const referenced = (node) => node?.referenceCollection
  || (node?.anyOf || []).map((member) => member?.referenceCollection).find(Boolean);
const issuesOf = async (schema, data) => {
  const result = await schema.safeParseAsync(data);
  return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
};

/** Every stand-in in one collection is marked, and validates, inside its schema. */
async function checkStandIns({ schema, _zodSchema: zodSchema, discriminatedUnions }) {
  const { properties } = schema;
  assert.ok(properties?.title, 'control: the fields were parsed');
  for (const key of ['cover', 'portrait', 'nullable', 'refined']) assert.ok(isAstroImageField(properties[key]), `${key}: ${JSON.stringify(properties[key])}`);
  assert.equal(isAstroImageField(properties.title), false, 'control: a string is not an image');
  assert.equal(properties.portrait.description, 'Portrait');
  assert.ok(isAstroImageField(properties.photos.items.properties.src), 'an image in a list item');
  for (const key of ['author', 'editors', 'editor']) assert.equal(referenced(properties[key]), 'team', key);
  const hero = discriminatedUnions[0].options.find((option) => option.value === 'hero').schema.properties;
  assert.ok(isAstroImageField(hero.photo) && referenced(hero.lead) === 'team', 'stand-ins in a block');

  const entry = {
    title: 'T', cover: './a.jpg', nullable: null, refined: 'b.png', photos: [{ src: './c.jpg', alt: '' }],
    author: 'ada', editors: ['ada', { collection: 'team', id: 'bob' }], editor: null,
    blocks: [{ type: 'hero', photo: './d.jpg', lead: 'ada' }, { type: 'text', body: 'x' }],
  };
  assert.deepEqual(await issuesOf(zodSchema, entry), []);
  assert.deepEqual(await issuesOf(zodSchema, { ...entry, refined: 'b.jpg', author: { collection: 'posts', id: 'x' } }),
    ['refined: Use a PNG', 'author: Reference to team invalid. Expected team. Received posts.']);
  const missing = await issuesOf(zodSchema, { ...entry, cover: 5, author: undefined });
  assert.deepEqual(missing.map((issue) => issue.split(':')[0]), ['cover', 'author']);
}

async function checkMixedSite(label, root) {
  let schemas = {};
  await check(`${label}: astro:content and astro/zod are Astro's zod 4, a bare zod the site's zod 3`, async () => {
    schemas = await parseAstroSchemas(root);
    assert.deepEqual(['viaContent', 'viaAstroZod', 'viaSiteZod'].map((name) => zodMajor(schemas[name]._zodSchema)), [4, 4, 3]);
  });
  for (const name of ['viaContent', 'viaAstroZod', 'viaSiteZod']) {
    await check(`${label}: ${name}: image() and reference() are marked and validate`, () => checkStandIns(schemas[name] ?? {}));
  }
}

try {
  const beside = path.join(tmpRoot, 'beside');
  linkAstro(path.join(beside, 'node_modules'));
  addZod3(path.join(beside, 'node_modules'));
  await checkMixedSite('zod 3 in the site', writeConfig(beside, MIXED_CONFIG));

  const workspace = path.join(tmpRoot, 'workspace');
  linkAstro(path.join(workspace, 'node_modules'));
  addZod3(path.join(workspace, 'node_modules'));
  await checkMixedSite('zod 3 hoisted above the site', writeConfig(path.join(workspace, 'apps/site-a'), MIXED_CONFIG));

  await check('a site with no zod of its own uses Astro\'s', async () => {
    const root = path.join(tmpRoot, 'no-zod');
    linkAstro(path.join(root, 'node_modules'));
    const schemas = await parseAstroSchemas(writeConfig(root, `import { defineCollection, reference } from 'astro:content';
import { z } from 'astro/zod';
const fields = ${FIELDS};
export const collections = {
  team: defineCollection({ schema: z.object({ contact: z.email() }) }),
  posts: defineCollection({ schema: ({ image }) => fields(z, image) }),
};
`));
    await checkStandIns(schemas.posts);
  });

  await check('a site with neither astro nor zod installed is parsed with AstroAdmin\'s', async () => {
    const site = writeConfig(path.join(tmpRoot, 'nothing-installed'), `import { defineCollection, z } from 'astro:content';
export const collections = { notes: defineCollection({ schema: z.object({ title: z.string() }) }) };
`);
    const schemas = await parseAstroSchemas(site);
    assert.deepEqual(schemas.notes?.schema?.required, ['title'], JSON.stringify(schemas.notes));
  });

  await check('two copies of zod 4: labels and stand-ins survive a field of one in a schema of the other', async () => {
    const root = path.join(tmpRoot, 'two-fours');
    linkAstro(path.join(root, 'node_modules'));
    const copy = path.join(root, 'node_modules/zod');
    fs.cpSync(path.join(realModules, 'zod'), copy, { recursive: true });
    const registries = path.join(copy, 'v4/core/registries.js');
    const source = fs.readFileSync(registries, 'utf8');
    const separate = source.replace(/export const globalRegistry = .*/, 'export const globalRegistry = registry();');
    assert.notEqual(separate, source, 'control: the copy keeps its own registry');
    fs.writeFileSync(registries, separate);
    const mixed = (outer, inner) => `defineCollection({ schema: ({ image }) => ${outer}.object({
      own: ${outer}.string().meta({ label: 'Own' }), other: ${inner}.string().meta({ label: 'Other' }).optional(),
      cover: image().describe('Portrait').optional(), author: reference('team'),
    }) })`;
    const schemas = await parseAstroSchemas(writeConfig(root, `import { defineCollection, reference, z } from 'astro:content';
import { z as siteZ } from 'zod';
export const collections = {
  team: defineCollection({ schema: z.object({ name: z.string() }) }),
  inAstro: ${mixed('z', 'siteZ')},
  inSite: ${mixed('siteZ', 'z')},
};
`));
    for (const name of ['inAstro', 'inSite']) {
      const { own, other, cover, author } = schemas[name].schema.properties;
      assert.deepEqual([own.label, other.label], ['Own', 'Other'], name);
      assert.ok(isAstroImageField(cover) && cover.description === 'Portrait', `${name}: ${JSON.stringify(cover)}`);
      assert.equal(author.referenceCollection, 'team', name);
      assert.deepEqual(await issuesOf(schemas[name]._zodSchema, { own: 'a', cover: './a.jpg', author: 'ada' }), []);
    }
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\n📊 ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
