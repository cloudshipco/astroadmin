/**
 * The library images plugin (#91) in the publish check: a real Astro build in
 * the check's worktree, whose node_modules are links to the live checkout's.
 *
 * The site is laid out as a pnpm install: node_modules/astroadmin is a link
 * into node_modules/.pnpm, where the package's real directory has no astro
 * beside it. Checked twice, with a new commit between, then once more with
 * `resolve.preserveSymlinks`, when Vite names the package's modules by the
 * worktree's link instead of the real path:
 *
 * - each check passes, and no original of public/images/ is in _astro/ (so
 *   the plugin recognised the package's glob), while the variants are;
 * - the second check, in a worktree of another name, takes every variant from
 *   the image cache the first one kept, and encodes none;
 * - so does the third;
 * - a site that groups the library's modules into one chunk still ships no
 *   original of an image no page renders.
 *
 *   bun tests/library-images-check.test.js     (~10 s: four Astro builds)
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createChecker } from './helpers/check.js';
import { linkNodeModules } from './link-node-modules.js';

const { check, finish } = createChecker();
const repoRoot = path.resolve(import.meta.dir, '..');
const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-library-images-check-')));
const siteDir = path.join(workDir, 'site');

const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: siteDir, encoding: 'utf-8' }).trim();

function writeSiteFile(relativePath, content) {
  const fullPath = path.join(siteDir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
}

function commit(message) {
  git('add', '-A');
  git('commit', '-q', '-m', message);
}

/** The site's config, with `vite` added; the image service notes each image it encodes, a cache hit being none. */
const astroConfig = (vite = '') => `import { appendFileSync } from 'node:fs';
import astroadmin from 'astroadmin/integration';
export default { integrations: [astroadmin()], image: { service: { entrypoint: './src/counting-service.js' } }, vite: { ${vite} } };
`;

try {
  linkNodeModules(repoRoot, siteDir, { skip: ['astroadmin'] });
  const packageDir = path.join(siteDir, 'node_modules/.pnpm/astroadmin@1.0.0/node_modules/astroadmin');
  fs.mkdirSync(packageDir, { recursive: true });
  for (const part of ['package.json', 'components', 'integration']) {
    fs.cpSync(path.join(repoRoot, part), path.join(packageDir, part), { recursive: true });
  }
  fs.symlinkSync('.pnpm/astroadmin@1.0.0/node_modules/astroadmin', path.join(siteDir, 'node_modules/astroadmin'));

  const chunksLog = path.join(workDir, 'chunks.log');
  const encodedLog = path.join(workDir, 'encoded.log');
  writeSiteFile('src/counting-service.js', `import sharpService from 'astro/assets/services/sharp';
import { appendFileSync } from 'node:fs';
export default {
  ...sharpService,
  async transform(...args) {
    appendFileSync(${JSON.stringify(encodedLog)}, 'encoded\\n');
    return sharpService.transform(...args);
  },
};
`);
  const originals = [];
  for (const [name, red] of [['hero.jpg', 200], ['unused.jpg', 40]]) {
    const bytes = await sharp({ create: { width: 500, height: 300, channels: 3, background: { r: red, g: 60, b: 90 } } })
      .withExif({ IFD0: { Copyright: 'camera metadata' } }).jpeg().toBuffer();
    writeSiteFile(`public/images/${name}`, bytes);
    originals.push(bytes);
  }
  writeSiteFile('package.json', JSON.stringify({ type: 'module' }));
  writeSiteFile('.gitignore', 'node_modules\n.astro\ndist\n');
  writeSiteFile('astro.config.mjs', astroConfig());
  const page = (text) => `---
import CmsImage from 'astroadmin/components/CmsImage.astro';
---
<html><body><p>${text}</p><CmsImage src="/images/hero.jpg" alt="Hero" sizes="100vw" /></body></html>
`;
  writeSiteFile('src/pages/index.astro', page('first'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  commit('initial');

  process.env.ASTROADMIN_PROJECT_ROOT = siteDir;
  const { checkHeadWithAstro } = await import('../server/utils/astro-check.js');

  /** Check HEAD: where it was built, _astro/'s files, how many are originals, how many images were encoded. */
  async function checkSite() {
    fs.writeFileSync(encodedLog, '');
    let built;
    const result = await checkHeadWithAstro(
      { paths: { projectRoot: siteDir }, build: {} },
      { onBuilt: async ({ siteDir: builtIn }) => {
        const assetsDir = path.join(builtIn, 'dist/_astro');
        const names = fs.readdirSync(assetsDir).sort();
        const contents = names.map((name) => fs.readFileSync(path.join(assetsDir, name)));
        built = {
          builtIn,
          html: fs.readFileSync(path.join(builtIn, 'dist/index.html'), 'utf8'),
          names,
          originals: names.filter((name, index) => originals.some((original) => original.equals(contents[index]))),
        };
      } },
    );
    assert.equal(result.success, true, String(result.rawOutput).slice(-3000));
    return { ...built, encoded: fs.readFileSync(encodedLog, 'utf8').split('\n').filter(Boolean).length };
  }

  let first;
  await check('the check of a pnpm-style site builds the variants and ships no original', async () => {
    first = await checkSite();
    assert.ok(first.names.length >= 5, `the variants are there: ${first.names}`);
    assert.deepEqual(first.originals, []);
    assert.equal(first.encoded, first.names.length, 'control: a cold cache encodes every variant');
  });

  await check('a second check, in another worktree, takes every variant from the kept image cache', async () => {
    writeSiteFile('src/pages/index.astro', page('second'));
    commit('second');
    const second = await checkSite();
    assert.ok(second.html.includes('<p>second</p>'), 'the new commit was built');
    assert.notEqual(second.builtIn, first.builtIn);
    assert.deepEqual(second.names, first.names);
    assert.equal(second.encoded, 0);
  });

  await check('with resolve.preserveSymlinks the glob is still recognised, and the cache still hits', async () => {
    writeSiteFile('astro.config.mjs', astroConfig('resolve: { preserveSymlinks: true }'));
    commit('preserve symlinks');
    const linked = await checkSite();
    assert.deepEqual(linked.names, first.names);
    assert.deepEqual(linked.originals, []);
    assert.equal(linked.encoded, 0);
  });

  await check('with the library in one manual chunk, an image no page renders leaves no original', async () => {
    writeSiteFile('astro.config.mjs', astroConfig(`build: { rolldownOptions: { output: { codeSplitting: {
      groups: [{ name: 'library', test: /astroadmin:library-image:/ }],
    } } } }, plugins: [{ name: 'note-chunks', generateBundle(_, bundle) {
      for (const chunk of Object.values(bundle)) {
        const images = (chunk.moduleIds ?? []).filter((id) => id.includes('astroadmin:library-image:'));
        if (images.length > 0) appendFileSync(${JSON.stringify(chunksLog)}, images.length + '\\n');
      }
    } }]`));
    commit('one chunk for the library');
    const grouped = await checkSite();
    assert.equal(fs.readFileSync(chunksLog, 'utf8'), '2\n', 'control: both images are in one chunk');
    assert.deepEqual(grouped.originals, []);
    assert.deepEqual(grouped.names, first.names);
  });
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
finish();
