/**
 * integration/library-images-plugin.js, the Vite plugin that keeps the
 * originals of public/images/ out of a build (#91), by its hooks: no build.
 * (Real builds: cms-image-packed, cms-video-packed; the publish check:
 * library-images-check.)
 *
 * - which module's imports it answers for: this package's own
 *   components/library-images.js and nothing else, whatever leads to it (a
 *   link as pnpm and npm link make, a `?query`, other letter case on a disk
 *   that ignores it), and never a site's own file of that name;
 * - when it stands aside, leaving the import to Astro: an adapter, server
 *   output, experimental.incrementalBuild, before astro:config:done, no such
 *   file, no astro to be found from the site;
 * - the temporary copy: one per source file (same bytes, names equal or
 *   differing only in case), writable from a read-only source, written over
 *   a read-only leftover, and with the same name in another checkout; made
 *   when a page renders the image, not when the module is imported; and
 *   refused when the photo was replaced since it was hashed and measured;
 * - its URL under `base`, `build.assets` and both forms of `assetsPrefix`
 *   (by the source's own extension, checked against Astro's own function),
 *   for a name with a space and non-ASCII letters;
 * - its name for a long source name: short enough for Astro's additions, and
 *   cut between characters.
 *
 *   bun tests/library-images-plugin.test.js     (<1 s)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { libraryImagesPlugin } from '../integration/library-images-plugin.js';
import { createChecker } from './helpers/check.js';

const { check, skip, finish } = createChecker();
const repoRoot = path.resolve(import.meta.dir, '..');
const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-library-images-plugin-')));
const OWN_MODULE = path.join(repoRoot, 'components/library-images.js');
const photoBytes = await sharp({ create: { width: 8, height: 6, channels: 3, background: { r: 200, g: 60, b: 40 } } }).jpeg().toBuffer();

/** A site directory with `images` (paths under public/images/) and, unless told not to, an astro. */
function makeSite(name, images, { astro = true } = {}) {
  const siteDir = path.join(workDir, name);
  fs.mkdirSync(path.join(siteDir, 'node_modules'), { recursive: true });
  if (astro) fs.symlinkSync(path.join(repoRoot, 'node_modules/astro'), path.join(siteDir, 'node_modules/astro'));
  for (const image of images) {
    const file = path.join(siteDir, 'public/images', image);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, photoBytes);
  }
  return siteDir;
}

/** The plugin as the integration makes it, for a static site at `siteDir`; `config` and `buildOutput` override. */
function pluginFor(siteDir, { config = {}, buildOutput = 'static' } = {}) {
  const { build, ...rest } = config;
  return libraryImagesPlugin(() => ({
    buildOutput,
    config: {
      root: pathToFileURL(`${siteDir}/`),
      outDir: pathToFileURL(`${siteDir}/dist/`),
      base: '/',
      build: { assets: '_astro', ...build },
      ...rest,
    },
  }));
}

/** What the plugin makes of the glob in `importer` importing `image`, as Vite writes it: a relative path. */
function resolveImage(plugin, siteDir, image, importer = OWN_MODULE) {
  const file = path.join(siteDir, 'public/images', image);
  return plugin.resolveId(path.relative(path.dirname(importer.split('?')[0]), file), importer);
}

let moduleCount = 0;
/** Import the module the plugin returns for `image`: the function that readies it. */
async function importModule(plugin, siteDir, image) {
  const id = await resolveImage(plugin, siteDir, image);
  assert.ok(id, `${image} is answered for`);
  moduleCount += 1;
  const moduleFile = path.join(workDir, `module-${moduleCount}.mjs`);
  fs.writeFileSync(moduleFile, await plugin.load(id));
  return (await import(moduleFile)).default;
}

/** ...and call it, as rendering a page does: its ImageMetadata. */
async function importImage(plugin, siteDir, image) {
  return (await importModule(plugin, siteDir, image))();
}

try {
  const site = makeSite('site-a', ['photo.jpg']);

  await check("the package's own glob is answered for, also with a ?query on its id", async () => {
    assert.ok(await resolveImage(pluginFor(site), site, 'photo.jpg'));
    assert.ok(await resolveImage(pluginFor(site), site, 'photo.jpg', `${OWN_MODULE}?v=1`));
  });

  await check('...named through a link to the package (pnpm, npm link, preserveSymlinks)', async () => {
    const link = path.join(site, 'node_modules/astroadmin');
    fs.symlinkSync(repoRoot, link);
    assert.ok(await resolveImage(pluginFor(site), site, 'photo.jpg', path.join(link, 'components/library-images.js')));
  });

  const otherCase = path.join(repoRoot, 'Components/Library-Images.js');
  if (fs.existsSync(otherCase)) {
    await check('...named in other letter case, on this disk that ignores it', async () => {
      assert.ok(await resolveImage(pluginFor(site), site, 'photo.jpg', otherCase));
    });
  } else {
    skip('...named in other letter case', 'this disk tells the cases apart');
  }

  await check("a site's own library-images.js is left to Astro, by a relative, aliased or root path", async () => {
    const ownFile = path.join(site, 'src/lib/library-images.js');
    fs.mkdirSync(path.dirname(ownFile), { recursive: true });
    fs.copyFileSync(OWN_MODULE, ownFile); // the same text even
    const plugin = pluginFor(site);
    for (const source of ['../../public/images/photo.jpg', '@/assets/photo.jpg', '/src/assets/photo.jpg']) {
      assert.equal(await plugin.resolveId(source, ownFile), null, source);
    }
  });

  await check('an importer that is no file (a virtual module, a missing one) is left alone', async () => {
    const plugin = pluginFor(site);
    for (const importer of [undefined, '\0virtual/library-images.js', '/nowhere/components/library-images.js']) {
      assert.equal(await plugin.resolveId('../public/images/photo.jpg', importer), null, JSON.stringify(importer));
    }
  });

  await check('it stands aside for an adapter, server output, incrementalBuild and before the config is done', async () => {
    const standsAside = {
      adapter: pluginFor(site, { config: { adapter: { name: 'some-adapter' } } }),
      'server output': pluginFor(site, { buildOutput: 'server' }),
      incrementalBuild: pluginFor(site, { config: { experimental: { incrementalBuild: true } } }),
      'config not done': libraryImagesPlugin(() => undefined),
    };
    for (const [reason, plugin] of Object.entries(standsAside)) {
      assert.equal(await resolveImage(plugin, site, 'photo.jpg'), null, reason);
    }
    // Control: another experimental flag changes nothing.
    assert.ok(await resolveImage(pluginFor(site, { config: { experimental: { other: true } } }), site, 'photo.jpg'));
  });

  await check('a file that is not there, or a site with no astro to ask, is left to Astro', async () => {
    assert.equal(await resolveImage(pluginFor(site), site, 'missing.jpg'), null);
    const bare = makeSite('no-astro', ['photo.jpg'], { astro: false });
    assert.equal(await resolveImage(pluginFor(bare), bare, 'photo.jpg'), null);
  });

  const twins = ['a/Photo.jpg', 'b/photo.jpg', 'c/photo.jpg'];
  const twinSite = makeSite('twins', twins);
  for (const image of twins) fs.chmodSync(path.join(twinSite, 'public/images', image), 0o444);
  await check('files with the same bytes and name each get a copy of their own, writable from a read-only source', async () => {
    const plugin = pluginFor(twinSite);
    const images = [];
    for (const image of twins) images.push(await importImage(plugin, twinSite, image));
    // In one case: a disk that ignores case would make them one file.
    assert.equal(new Set(images.map((image) => image.fsPath.toLowerCase())).size, twins.length, images.map((image) => image.fsPath).join('\n'));
    for (const { fsPath, src } of images) {
      assert.ok(fs.readFileSync(fsPath).equals(photoBytes));
      assert.equal(fsPath, path.join(twinSite, 'dist', src));
      fs.accessSync(fsPath, fs.constants.W_OK);
    }
  });

  await check('a read-only copy an earlier build left behind is replaced', async () => {
    const plugin = pluginFor(twinSite);
    const { fsPath } = await importImage(plugin, twinSite, twins[0]);
    fs.chmodSync(fsPath, 0o444);
    await importImage(plugin, twinSite, twins[0]);
    assert.ok(fs.readFileSync(fsPath).equals(photoBytes));
  });

  await check('importing the module copies nothing: only rendering the image does', async () => {
    const lazy = makeSite('lazy', ['photo.jpg']);
    const ready = await importModule(pluginFor(lazy), lazy, 'photo.jpg');
    assert.equal(fs.existsSync(path.join(lazy, 'dist')), false);
    const { fsPath } = ready();
    assert.ok(fs.readFileSync(fsPath).equals(photoBytes));
    const { mtimeNs } = fs.statSync(fsPath, { bigint: true });
    ready();
    assert.equal(fs.statSync(fsPath, { bigint: true }).mtimeNs, mtimeNs, 'a second render does not copy it again');
    // Astro deletes the copy at the end of a build; the next build in the same
    // process gets this same module, and needs it again for a changed crop.
    fs.rmSync(fsPath);
    assert.ok(fs.readFileSync(ready().fsPath).equals(photoBytes), 'the next build has its copy');
  });

  await check('a photo replaced after it was hashed and measured is refused, and no copy is made', async () => {
    const replaced = makeSite('replaced', ['photo.jpg']);
    const ready = await importModule(pluginFor(replaced), replaced, 'photo.jpg');
    const photo = path.join(replaced, 'public/images/photo.jpg');
    fs.writeFileSync(photo, await sharp(photoBytes).negate().jpeg().toBuffer());
    assert.throws(ready, /^Error: public\/images\/photo\.jpg was replaced while the site was being built\. Build again\.$/);
    assert.equal(fs.existsSync(path.join(replaced, 'dist')), false);
    fs.writeFileSync(photo, photoBytes);
    assert.ok(fs.readFileSync(ready().fsPath).equals(photoBytes), 'control: the photo it hashed is copied');
  });

  await check('another checkout of the site gives the image the same enumerable properties, so the image cache hits', async () => {
    const elsewhere = makeSite('deeper/checkout/twins', twins);
    for (const image of twins) {
      const here = await importImage(pluginFor(twinSite), twinSite, image);
      const there = await importImage(pluginFor(elsewhere), elsewhere, image);
      assert.deepEqual({ ...there }, { ...here });
      assert.ok(!JSON.stringify(there).includes(workDir), JSON.stringify(there));
    }
  });

  await check('the URL follows base, build.assets and assetsPrefix, for a name with a space and non-ASCII letters', async () => {
    const NAME = 'été 日本.jpg';
    const named = makeSite('named', [NAME]);
    const STEM = /^(.*)\/été 日本\.[0-9a-f]{16}\.jpg$/;
    for (const [config, folder] of [
      [{}, '/_astro'],
      [{ base: '/blog' }, '/blog/_astro'],
      [{ base: '/blog/', build: { assets: 'static/x' } }, '/blog/static/x'],
      [{ base: '/blog', build: { assetsPrefix: 'https://cdn.example.com/' } }, 'https://cdn.example.com/_astro'],
      [{ build: { assetsPrefix: { jpg: 'https://jpg.example.com', fallback: 'https://cdn.example.com' } } }, 'https://jpg.example.com/_astro'],
      [{ build: { assetsPrefix: { png: 'https://png.example.com', fallback: 'https://cdn.example.com' } } }, 'https://cdn.example.com/_astro'],
    ]) {
      const { src, fsPath, width, height, format } = await importImage(pluginFor(named, { config }), named, NAME);
      assert.equal(src.match(STEM)?.[1], folder, src);
      assert.equal(fsPath, path.join(named, 'dist', config.build?.assets ?? '_astro', path.basename(src)));
      assert.deepEqual({ width, height, format }, { width: 8, height: 6, format: 'jpg' });
    }
  });

  await check("assetsPrefix is picked by the source's own extension, as Astro's getAssetsPrefix picks it", async () => {
    const { getAssetsPrefix } = await import(path.join(repoRoot, 'node_modules/astro/dist/assets/utils/getAssetsPrefix.js'));
    const names = ['one.jpg', 'two.jpeg', 'THREE.JPG', 'mislabelled.png'];
    const prefixed = makeSite('prefixed', names);
    const fallback = 'https://cdn.example.com';
    const origins = [];
    for (const assetsPrefix of [
      fallback,
      { fallback },
      { jpg: 'https://jpg.example.com', fallback },
      { jpeg: 'https://jpeg.example.com', JPG: 'https://upper.example.com', png: 'https://png.example.com', fallback },
      { jpg: '', fallback },
    ]) {
      for (const name of names) {
        const extension = path.extname(name);
        const { src } = await importImage(pluginFor(prefixed, { config: { base: '/blog', build: { assetsPrefix } } }), prefixed, name);
        assert.equal(src.slice(0, src.indexOf('/_astro/')), getAssetsPrefix(extension, assetsPrefix), `${name} ${JSON.stringify(assetsPrefix)}`);
        assert.equal(path.extname(src), extension, 'Astro picks the prefix again by this extension');
        origins.push(new URL(src).hostname.split('.')[0]);
      }
    }
    assert.deepEqual(new Set(origins), new Set(['cdn', 'jpg', 'jpeg', 'upper', 'png']), 'control: every form was picked');
  });

  await check("a long name leaves room for Astro's additions, and is cut between characters", async () => {
    // At most 255 bytes each, the longest a file name can be.
    const names = [`${'a'.repeat(251)}.jpg`, `${'日'.repeat(83)}.jpg`, `a${'é'.repeat(125)}.jpg`, `${'🌳'.repeat(62)}.jpg`];
    const long = makeSite('long', names);
    for (const name of names) {
      const { src, fsPath } = await importImage(pluginFor(long), long, name);
      const stem = path.basename(src, '.jpg');
      assert.ok(Buffer.byteLength(`${stem}_abcdefgh.webp.json`) <= 255, `${Buffer.byteLength(stem)} bytes`);
      const kept = stem.replace(/\.[0-9a-f]{16}$/, '');
      assert.ok(name.startsWith(kept) && kept.isWellFormed(), kept);
      assert.ok(Buffer.byteLength(kept) > 190, 'control: no more is cut than needed');
      assert.ok(fs.readFileSync(fsPath).equals(photoBytes));
    }
    // Names alike in every byte kept are still two files.
    const alike = [`${'b'.repeat(240)}1.jpg`, `${'b'.repeat(240)}2.jpg`];
    const alikeSite = makeSite('alike', alike);
    const copies = [];
    for (const name of alike) copies.push((await importImage(pluginFor(alikeSite), alikeSite, name)).fsPath);
    assert.notEqual(copies[0], copies[1]);
  });
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
finish();
