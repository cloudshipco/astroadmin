/**
 * The publish check builds a site whose installed packages ship .astro
 * components with a <style> or a bundled <script> (#89), imported directly or
 * re-exported from a package's JavaScript (#92).
 *
 * The check's worktree gets a node_modules of links to the live checkout's
 * packages. Vite resolves a module through a link to its REAL path, so a
 * package's component is compiled as `<checkout>/node_modules/pkg/X.astro`,
 * outside the check's root. Astro keys the component's compile metadata by
 * that id, but looks it up for the component's style and script sub-modules
 * (`X.astro?astro&type=style...`) through normalizeFilename, which treats an
 * absolute path sharing no ancestor directory with the root as root-relative
 * and joins it onto the root. The lookup misses and the build fails with
 * "No cached compile metadata found". A checkout that happens to share a top
 * directory with the temp directory (on macOS, a checkout under /tmp and
 * TMPDIR under /var both live in /private) builds, which hid it. So the
 * check makes its worktree in a directory that shares the checkout's top
 * directory (checkWorktreeRoot, server/utils/throwaway-worktree.js).
 *
 * The layout here makes the shared ancestor impossible: the site lives in
 * the system temp directory and the check's temp directory (TMPDIR) under
 * this checkout's node_modules/.cache, so their first path segments differ
 * (asserted). The site's node_modules links this checkout's packages (astro
 * among them) and holds two REAL package directories, as an install does:
 * `astroadmin` (this checkout's package.json and components/, so the real
 * CmsVideo) and `widgets` (a component with a <style> and a bundled
 * <script>, one level down), and one pnpm-style package: `pnpm-widget` is a
 * link into `node_modules/.pnpm/pnpm-widget@1.0.0/node_modules/`, where its
 * own dependency `pnpm-dep` sits beside it (reachable from nowhere else)
 * and ships a styled component of its own (`Dep.astro`, used by the
 * widget). `barrel` re-exports its own component from its JavaScript, and
 * `barrel-of-others` (in the store) one of `pnpm-dep`'s, shipping none.
 * The check must pass, the built page must carry the components' markup,
 * CSS and script (so the build really used them), and the live packages,
 * the store and node_modules' own entries must be left as they were.
 *
 * Where: the git directory, when neither TMPDIR nor the user's cache
 * directory shares a top directory with the site; the cache directory when
 * it does (then with the git directory kept elsewhere too), where, being
 * outside the checkout, a tsconfig.json missing from the commit is not found
 * in the checkout above. Nothing is left in either.
 *
 *   bun tests/check-linked-styles.test.js     (~8 s)
 */

import assert from 'assert';
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { linkNodeModules } from './link-node-modules.js';

const repoRoot = path.resolve(import.meta.dir, '..');
const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-check-linked-styles-')));
const siteDir = path.join(workDir, 'site');
const cacheParent = path.join(repoRoot, 'node_modules', '.cache');
fs.mkdirSync(cacheParent, { recursive: true });
const checkTmpDir = fs.realpathSync(fs.mkdtempSync(path.join(cacheParent, 'aa-check-linked-styles-')));

const firstSegment = (target) => target.split(path.sep).filter(Boolean)[0];
const WIDGET_COLOUR = 'rgb(11, 22, 33)';
const WIDGET_COLOUR_BUILT = '#0b1621'; // the same colour, as the build minifies it
const WIDGET_SCRIPT_MARKER = 'widget-script-ran';
const PNPM_COLOUR = 'rgb(44, 55, 66)';
const PNPM_COLOUR_BUILT = '#2c3742';
const PNPM_DEP_MARKER = 'from-the-pnpm-dependency';
const PNPM_DEP_COLOUR = 'rgb(1, 2, 3)';
const PNPM_DEP_COLOUR_BUILT = '#010203';
const BARREL_COLOUR = 'rgb(4, 5, 6)';
const BARREL_COLOUR_BUILT = '#040506';
const OTHER_COLOUR = 'rgb(7, 8, 9)';
const OTHER_COLOUR_BUILT = '#070809';

function git(cwd, ...args) {
  return execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf-8' }).trim();
}

function writeFile(root, relativePath, content) {
  const fullPath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
}

/**
 * Every file under a directory with its sha256, and every link with its
 * target, for a before/after comparison. `depth` stops the walk (1: the
 * directory's own entries only).
 */
function treeDigest(dir, { depth = Infinity } = {}) {
  const lines = [];
  const walk = (current, level) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      const relative = path.relative(dir, full);
      if (entry.isSymbolicLink()) lines.push(`${relative} -> ${fs.readlinkSync(full)}`);
      else if (entry.isDirectory()) {
        lines.push(`${relative}/`);
        if (level < depth) walk(full, level + 1);
      } else lines.push(`${relative} ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
    }
  };
  walk(dir, 1);
  return lines.join('\n');
}

/** Every file in a built site, concatenated (HTML, CSS and JS alike). */
function readBuilt(distDir) {
  const parts = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(html|css|js)$/.test(entry.name)) parts.push(fs.readFileSync(full, 'utf-8'));
    }
  };
  walk(distDir);
  return parts.join('\n');
}

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok  ${name}`);
}

try {
  // The layout precondition: nothing above both but the filesystem root.
  assert.notStrictEqual(firstSegment(siteDir), firstSegment(checkTmpDir),
    `the site (${siteDir}) and the check's temp directory (${checkTmpDir}) share a top directory, so this test could not fail; run it from a checkout outside ${path.sep}${firstSegment(siteDir)}`);

  // --- The site: links to this checkout's packages, plus two real packages ---
  linkNodeModules(repoRoot, siteDir, { skip: ['astroadmin', 'widgets'] });
  const astroadminDir = path.join(siteDir, 'node_modules', 'astroadmin');
  fs.mkdirSync(astroadminDir);
  fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(astroadminDir, 'package.json'));
  fs.cpSync(path.join(repoRoot, 'components'), path.join(astroadminDir, 'components'), { recursive: true });
  const widgetsDir = path.join(siteDir, 'node_modules', 'widgets');
  writeFile(widgetsDir, 'package.json', JSON.stringify({
    name: 'widgets', version: '1.0.0', type: 'module',
    exports: { './Widget.astro': './src/parts/Widget.astro' },
  }));
  writeFile(widgetsDir, 'src/parts/Widget.astro', `---
const { label } = Astro.props;
---
<p class="widget">{label}</p>
<style>
  .widget { color: ${WIDGET_COLOUR}; }
</style>
<script>
  document.querySelector('.widget')?.setAttribute('data-state', '${WIDGET_SCRIPT_MARKER}');
</script>
`);
  writeFile(widgetsDir, 'src/parts/notes.txt', 'not a component\n');

  // A pnpm install: the package's real directory is in the virtual store
  // (node_modules/.pnpm, a dot-directory the check does not link), with its
  // own dependency beside it, and node_modules/<name> is a symbolic link.
  const pnpmStore = path.join(siteDir, 'node_modules', '.pnpm');
  const pnpmPackageDir = path.join(pnpmStore, 'pnpm-widget@1.0.0', 'node_modules', 'pnpm-widget');
  writeFile(pnpmPackageDir, 'package.json', JSON.stringify({
    name: 'pnpm-widget', version: '1.0.0', type: 'module',
    exports: { './PnpmWidget.astro': './PnpmWidget.astro' },
  }));
  writeFile(pnpmPackageDir, 'PnpmWidget.astro', `---
import { greeting } from 'pnpm-dep';
import Dep from 'pnpm-dep/Dep.astro';
---
<p class="pnpm-widget">{greeting}</p><Dep />
<style>
  .pnpm-widget { color: ${PNPM_COLOUR}; }
</style>
`);
  const pnpmDepDir = path.join(pnpmStore, 'pnpm-dep@1.0.0', 'node_modules', 'pnpm-dep');
  writeFile(pnpmDepDir, 'package.json', JSON.stringify({ name: 'pnpm-dep', version: '1.0.0', type: 'module', exports: { '.': './index.js', './Dep.astro': './Dep.astro', './Other.astro': './Other.astro' } }));
  // A styled component in the dependency too: reachable only through the
  // store, never from a top-level link.
  writeFile(pnpmDepDir, 'Dep.astro', `<span class="dep-astro">dep</span>\n<style>.dep-astro { color: ${PNPM_DEP_COLOUR}; }</style>\n`);
  writeFile(pnpmDepDir, 'Other.astro', `<span class="other-astro">other</span>\n<style>.other-astro { color: ${OTHER_COLOUR}; }</style>\n`);
  writeFile(pnpmDepDir, 'index.js', `export const greeting = '${PNPM_DEP_MARKER}';\n`);
  // As pnpm links them: relative links, the dependency reachable only from beside the package.
  fs.symlinkSync('../../pnpm-dep@1.0.0/node_modules/pnpm-dep', path.join(pnpmStore, 'pnpm-widget@1.0.0', 'node_modules', 'pnpm-dep'));
  fs.symlinkSync('.pnpm/pnpm-widget@1.0.0/node_modules/pnpm-widget', path.join(siteDir, 'node_modules', 'pnpm-widget'));

  // Components reached through a package's JavaScript (#92): `barrel`
  // re-exports its own component, and `barrel-of-others` ships no .astro
  // file at all and re-exports one of a package beside it in the store.
  const barrelDir = path.join(siteDir, 'node_modules', 'barrel');
  writeFile(barrelDir, 'package.json', JSON.stringify({ name: 'barrel', version: '1.0.0', type: 'module', exports: { '.': './index.js' } }));
  writeFile(barrelDir, 'index.js', "export * from './src/components.js';\n");
  writeFile(barrelDir, 'src/components.js', "export { default as Barrel } from './Barrel.astro';\n");
  writeFile(barrelDir, 'src/Barrel.astro', `<span class="barrel">barrel</span>\n<style>.barrel { color: ${BARREL_COLOUR}; }</style>\n`);
  const othersDir = path.join(pnpmStore, 'barrel-of-others@1.0.0', 'node_modules', 'barrel-of-others');
  writeFile(othersDir, 'package.json', JSON.stringify({ name: 'barrel-of-others', version: '1.0.0', type: 'module', exports: { '.': './index.js' } }));
  writeFile(othersDir, 'index.js', "export { default as Other } from 'pnpm-dep/Other.astro';\n");
  fs.symlinkSync('../../pnpm-dep@1.0.0/node_modules/pnpm-dep', path.join(pnpmStore, 'barrel-of-others@1.0.0', 'node_modules', 'pnpm-dep'));
  fs.symlinkSync('.pnpm/barrel-of-others@1.0.0/node_modules/barrel-of-others', path.join(siteDir, 'node_modules', 'barrel-of-others'));

  writeFile(siteDir, 'package.json', JSON.stringify({ type: 'module' }));
  // noExternal: Astro compiles these packages' .astro files rather than
  // leave their JavaScript for Node to import.
  writeFile(siteDir, 'astro.config.mjs', "export default { vite: { resolve: { noExternal: ['barrel', 'barrel-of-others', 'pnpm-dep'] } } };\n");
  writeFile(siteDir, '.gitignore', 'node_modules\n.astro\ndist\n');
  writeFile(siteDir, 'public/images/loop.webm', fs.readFileSync(path.join(repoRoot, 'tests/fixtures/video/clip.webm')));
  writeFile(siteDir, 'src/pages/index.astro', `---
import CmsVideo from 'astroadmin/components/CmsVideo.astro';
import Widget from 'widgets/Widget.astro';
import PnpmWidget from 'pnpm-widget/PnpmWidget.astro';
import { Barrel } from 'barrel';
import { Other } from 'barrel-of-others';
---
<html><body>
<CmsVideo src="/images/loop.webm" id="loop" />
<Widget label="hello" />
<PnpmWidget />
<Barrel />
<Other />
</body></html>
`);
  git(siteDir, 'init', '-q', '-b', 'main');
  git(siteDir, 'config', 'user.name', 'Test');
  git(siteDir, 'config', 'user.email', 'test@example.com');
  git(siteDir, 'add', '-A');
  git(siteDir, 'commit', '-q', '-m', 'initial');

  const liveStore = path.join(siteDir, 'node_modules', '.astro');
  const livePackages = () => [
    treeDigest(astroadminDir), treeDigest(widgetsDir), treeDigest(barrelDir), treeDigest(pnpmStore),
    treeDigest(path.join(siteDir, 'node_modules'), { depth: 1 }),
    fs.existsSync(liveStore) ? treeDigest(liveStore) : 'no data store',
  ].join('\n');
  const livePackagesBefore = livePackages();

  process.env.ASTROADMIN_PROJECT_ROOT = siteDir;
  process.env.TMPDIR = checkTmpDir;
  // Under another top directory than the site, like the temp directory.
  process.env.XDG_CACHE_HOME = path.join(checkTmpDir, 'cache');
  assert.strictEqual(fs.realpathSync(os.tmpdir()), checkTmpDir, 'os.tmpdir() follows TMPDIR');
  const { checkHeadWithAstro } = await import('../server/utils/astro-check.js');

  let built = '';
  let builtIn = '';
  const checkSite = () => {
    built = '';
    builtIn = '';
    return checkHeadWithAstro(
      { paths: { projectRoot: siteDir }, build: {} },
      { onBuilt: async ({ siteDir: checkSiteDir }) => {
        builtIn = fs.realpathSync(checkSiteDir);
        built = readBuilt(path.join(checkSiteDir, 'dist'));
      } },
    );
  };
  const result = await checkSite();

  await check('the check builds a site whose packages ship components with <style> and <script>', () => {
    assert.strictEqual(result.success, true, `the check failed:\n${String(result.rawOutput).slice(-3000)}`);
  });

  await check('the build used both components (markup, CSS and script)', () => {
    assert.match(built, /<video[^>]*id="loop"/, 'CmsVideo rendered');
    assert.match(built, /\/images\/loop\.webm/, 'CmsVideo source');
    assert.match(built, /<p class="widget[^"]*"[^>]*>hello<\/p>/, 'Widget rendered');
    const widgetRule = built.match(/\.widget\[data-astro-cid-[a-z0-9]+\]\{color:([^}]+)\}/);
    assert.ok(widgetRule, `the Widget's <style> is in the build: ${built.match(/\.widget[^{]*\{[^}]*\}/)}`);
    assert.strictEqual(widgetRule[1], WIDGET_COLOUR_BUILT);
    assert.ok(built.includes(WIDGET_SCRIPT_MARKER), "the Widget's <script> is in the build");
  });

  await check('the pnpm-installed component built, with its <style> and its own dependency', () => {
    assert.match(built, new RegExp(`<p class="pnpm-widget[^"]*"[^>]*>${PNPM_DEP_MARKER}</p>`), 'PnpmWidget rendered its dependency');
    const rule = built.match(/\.pnpm-widget\[data-astro-cid-[a-z0-9]+\]\{color:([^}]+)\}/);
    assert.ok(rule, "the PnpmWidget's <style> is in the build");
    assert.strictEqual(rule[1], PNPM_COLOUR_BUILT);
  });

  await check("the pnpm package's own dependency's styled component built (a store package, not linked from the top)", () => {
    assert.match(built, /<span class="dep-astro[^"]*"[^>]*>dep<\/span>/, 'Dep rendered');
    const rule = built.match(/\.dep-astro\[data-astro-cid-[a-z0-9]+\]\{color:([^}]+)\}/);
    assert.ok(rule, "Dep's <style> is in the build");
    assert.strictEqual(rule[1], PNPM_DEP_COLOUR_BUILT);
  });

  await check("components re-exported from a package's JavaScript built, its own and another package's (#92)", () => {
    for (const [name, text, colour] of [['barrel', 'barrel', BARREL_COLOUR_BUILT], ['other-astro', 'other', OTHER_COLOUR_BUILT]]) {
      assert.match(built, new RegExp(`<span class="${name}[^"]*"[^>]*>${text}</span>`), `${name} rendered`);
      const rule = built.match(new RegExp(`\\.${name}\\[data-astro-cid-[a-z0-9]+\\]\\{color:([^}]+)\\}`));
      assert.ok(rule, `${name}'s <style> is in the build`);
      assert.strictEqual(rule[1], colour);
    }
  });

  await check('the live packages (and the store) are left as they were', () => {
    assert.strictEqual(livePackages(), livePackagesBefore);
  });

  await check('it was built in the git directory, and nothing is left there or in the temp directory', () => {
    const inGitDirectory = path.join(siteDir, '.git', 'astroadmin', 'worktrees');
    assert.ok(builtIn.startsWith(inGitDirectory + path.sep), builtIn);
    assert.deepStrictEqual(fs.readdirSync(inGitDirectory), []);
    // (bun, running the build, may keep a cache of its own under XDG_CACHE_HOME.)
    assert.deepStrictEqual(fs.readdirSync(checkTmpDir).filter((name) => name !== 'cache'), []);
    assert.ok(!fs.existsSync(path.join(checkTmpDir, 'cache', 'astroadmin')), 'a cache directory that would not help is not made');
    assert.strictEqual(git(siteDir, 'status', '--porcelain'), '');
    assert.strictEqual(git(siteDir, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
  });

  // The user's cache directory shares the site's top directory; the git
  // directory now does not.
  process.env.XDG_CACHE_HOME = path.join(workDir, 'cache');
  const inCache = path.join(workDir, 'cache', 'astroadmin', 'worktrees');
  git(siteDir, 'init', '-q', '--separate-git-dir', path.join(checkTmpDir, 'site.git'));
  await check('with the git directory elsewhere, the cache directory is used and the components build', async () => {
    const inCacheResult = await checkSite();
    assert.strictEqual(inCacheResult.success, true, String(inCacheResult.rawOutput).slice(-3000));
    assert.ok(builtIn.startsWith(inCache + path.sep), builtIn);
    assert.ok(built.includes(BARREL_COLOUR_BUILT) && built.includes(PNPM_DEP_COLOUR_BUILT), 'the components are in the build');
    assert.deepStrictEqual(fs.readdirSync(inCache), []);
  });

  await check('a tsconfig.json the commit does not have is not found in the live checkout', async () => {
    // Builds only under that tsconfig.
    writeFile(siteDir, 'src/decorated.ts', `function mark(target: any, key: string) {}
export class Decorated { @mark value = 1 }
`);
    writeFile(siteDir, 'src/pages/decorated.astro', `---
import { Decorated } from '../decorated.ts';
---
<p class="decorated">{new Decorated().value}</p>
`);
    const tsconfig = JSON.stringify({ compilerOptions: { experimentalDecorators: true } });
    git(siteDir, 'add', '-A');
    git(siteDir, 'commit', '-q', '-m', 'decorated');
    writeFile(siteDir, 'tsconfig.json', tsconfig);
    assert.strictEqual((await checkSite()).success, false, 'the commit alone does not build');
    git(siteDir, 'add', 'tsconfig.json');
    git(siteDir, 'commit', '-q', '-m', 'its tsconfig');
    const control = await checkSite();
    assert.strictEqual(control.success, true, `control: with it committed, it builds: ${String(control.rawOutput).slice(-2000)}`);
  });

  console.log(`\n✅ check-linked-styles: ${passed} passed`);
} catch (error) {
  console.error(error);
  console.error(`\n❌ check-linked-styles: failed after ${passed} passed`);
  process.exitCode = 1;
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.rmSync(checkTmpDir, { recursive: true, force: true });
}
