/**
 * Each schema parse reads back its OWN bundle, whatever else is parsing.
 *
 * The parser writes the bundled content config into
 * node_modules/.cache/astroadmin and imports it. The name was
 * `schema-${Date.now()}.mjs`, so two parses in one millisecond (two processes
 * sharing a node_modules, or two parses in one) used one file: at best a
 * build error, at worst the other site's schemas, since a module is cached by
 * its path. The clock is frozen here, so every parse shares a millisecond.
 *
 * Also: the parser never uses fs/promises (#66), which the publish check cannot
 * rely on under Bun.
 *
 * Throwaway sites that share this checkout's node_modules by link.
 *
 *   bun tests/schema-parser-isolation.test.js
 */

import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dir, '..');
const parserPath = path.join(repoRoot, 'server/utils/schema-parser.js');
const FROZEN_TIME = 1_700_000_000_000;

// Child: parse one site with the clock frozen, print its field names.
if (process.argv[2] === '--parse') {
  Date.now = () => FROZEN_TIME;
  console.log = () => {};
  const { parseAstroSchemas } = await import(parserPath);
  const schemas = await parseAstroSchemas(process.argv[3]);
  process.stdout.write(JSON.stringify(Object.keys(schemas.posts.schema.properties)));
  process.exit(0);
}

const { parseAstroSchemas } = await import(parserPath);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schema-isolation-'));
const modules = path.join(tmpRoot, 'node_modules');
fs.mkdirSync(modules);
for (const name of ['zod', 'astro']) fs.symlinkSync(path.join(repoRoot, 'node_modules', name), path.join(modules, name), 'dir');
const cacheDir = path.join(modules, '.cache', 'astroadmin');

/** A site whose one collection has the field `fieldName`, on the shared node_modules. */
function makeSite(name, fieldName) {
  const root = path.join(tmpRoot, name);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.symlinkSync(modules, path.join(root, 'node_modules'), 'dir');
  fs.writeFileSync(path.join(root, 'src/content.config.ts'), `import { defineCollection, z } from 'astro:content';
export const collections = { posts: defineCollection({ schema: z.object({ ${fieldName}: z.string() }) }) };
`);
  return root;
}
const siteNames = ['alpha', 'beta', 'gamma', 'delta'];
const sites = siteNames.map((name) => makeSite(`site-${name}`, `${name}Field`));
const expectedFields = siteNames.map((name) => [`${name}Field`]);
const fieldsOf = (schemas) => Object.keys(schemas.posts.schema.properties);

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`✅ ${name}`);
  } catch (error) {
    failed++;
    console.log(`❌ ${name}\n   ${error.message}`);
  }
}

/** Run `task` with the clock frozen. */
async function frozen(task) {
  const realNow = Date.now;
  Date.now = () => FROZEN_TIME;
  try {
    return await task();
  } finally {
    Date.now = realNow;
  }
}

try {
  await check('parses one after the other in the same millisecond each return their own schema', async () => {
    const found = await frozen(async () => {
      const results = [];
      for (const site of sites) results.push(fieldsOf(await parseAstroSchemas(site)));
      return results;
    });
    assert.deepEqual(found, expectedFields);
  });

  await check('concurrent parses in the same millisecond each return their own schema', async () => {
    const found = await frozen(() => Promise.all(sites.map(async (site) => fieldsOf(await parseAstroSchemas(site)))));
    assert.deepEqual(found, expectedFields);
  });

  await check('processes sharing a node_modules in the same millisecond each return their own schema', async () => {
    const found = await Promise.all(sites.map((site) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [import.meta.path, '--parse', site]);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(`exit ${code}: ${stderr.slice(0, 300)}`))));
    })));
    assert.deepEqual(found, expectedFields);
  });

  await check('a parse removes its own bundle and no other file', async () => {
    fs.mkdirSync(cacheDir, { recursive: true });
    // What another process is part-way through importing.
    const neighbour = path.join(cacheDir, `schema-${FROZEN_TIME}.mjs`);
    fs.writeFileSync(neighbour, 'export const collections = {};\n');
    const found = await frozen(async () => fieldsOf(await parseAstroSchemas(sites[0])));
    assert.deepEqual(found, expectedFields[0]);
    assert.deepEqual(fs.readdirSync(cacheDir), [path.basename(neighbour)]);
    assert.equal(fs.readFileSync(neighbour, 'utf8'), 'export const collections = {};\n');
  });
  // The publish check parses the checked commit's schemas while git and builds
  // come and go, when Bun 1.3.x on macOS can lose an fs/promises completion
  // (CLAUDE.md): that load then hung until its 20 s cap, and the refused
  // entries were listed unchecked.
  await check('the parser, and the modules it imports, use synchronous fs only', async () => {
    const importsPromises = (source) => /['"](?:node:)?fs\/promises['"]|\bfs\.promises\b/.test(source);
    assert.ok(importsPromises(fs.readFileSync(path.join(repoRoot, 'server/config.js'), 'utf8')), 'control: the pattern finds a real import');
    const seen = new Set();
    const visit = (file) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const [, specifier] of fs.readFileSync(file, 'utf8').matchAll(/from\s+['"](\.[^'"]+)['"]/g)) visit(path.resolve(path.dirname(file), specifier));
    };
    visit(parserPath);
    assert.ok(seen.size >= 3, `control: the parser's own modules were followed (${seen.size})`);
    assert.deepEqual([...seen].filter((file) => importsPromises(fs.readFileSync(file, 'utf8'))), []);
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\n📊 ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
