/**
 * Keeps the originals of `public/images/` out of `dist/_astro/` (#91).
 *
 * CmsImage and CmsVideo find uploads through a glob (components/
 * library-images.js), so every image in the folder is a module of the build,
 * and Astro emits each image module's original file into `_astro/`. Astro
 * deletes such an original again only when a page put it through the image
 * pipeline and nothing read its properties, so every upload no page renders
 * stayed there, camera metadata included.
 *
 * For the images that glob imports, and no others, this Vite plugin returns
 * the module itself: a function returning the same ImageMetadata, with no
 * file emitted. loadLibraryImage (components/library-images.js) calls it when
 * a page renders the image, and only then is the original copied to the place
 * Astro's image step reads it from (importing the module copies nothing: a
 * site's own chunking may import many images' modules together). That step
 * deletes the copy once the variants are made, as it does any original only
 * the pipeline used.
 *
 * - "That glob" is the one in THIS package's library-images.js, compared as a
 *   file on disk and never by name: a site may have a library-images.js of its
 *   own, and Vite may name ours by its real path or through a link (pnpm, npm
 *   link, the publish check's worktree, `resolve.preserveSymlinks`). Whatever
 *   is not recognised, or cannot be answered for, is left to Astro.
 * - The copy's name carries a 16-digit hex hash, which Vite never generates,
 *   so the delete cannot hit a file the site itself emitted: a page that
 *   imports the same image keeps its own original.
 * - The hash is of the file's path in the site and its content, so no two
 *   files share a copy: Astro deletes one as soon as ITS variants are made,
 *   and names differing only in case are one file on some disks.
 * - The bytes copied must be the bytes that were hashed and measured, or the
 *   build fails: a photo replaced in between would put its pixels in the
 *   image cache under the old photo's name, for every later build.
 * - The copy keeps the source's own extension, case and all (`.jpeg`, `.JPG`),
 *   as Astro's does: Astro picks an `assetsPrefix` by it.
 * - The copy is written, not copied, so a read-only upload does not make a
 *   read-only copy.
 * - `fsPath` is not enumerable: Astro hashes the enumerable properties into
 *   each variant's file name, and an absolute path there would miss the image
 *   cache in every other checkout (the publish check's worktree).
 *
 * Only for a static build with no adapter. A page rendered on demand, or an
 * adapter's own image service, reads the original after the build, so those
 * sites keep Astro's handling. So does `experimental.incrementalBuild`, where
 * a skipped page would never run the module.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';

const GLOB_MODULE_URL = new URL('../components/library-images.js', import.meta.url);
const GLOBBED_IMAGE = /\.(?:jpe?g|png|webp|avif)$/i;
const MODULE_PREFIX = '\0astroadmin:library-image:';
/** Not an image extension: Astro's and Vite's own asset handling match on those. */
const MODULE_SUFFIX = '.js';
/** What Rollup, and Astro's propsToFilename, replace in a file name. */
const INVALID_NAME_CHARACTERS = /[\u0000-\u001F"#$%&*+,:;<=>?[\]^`{|}\u007F]/g;

/**
 * Bytes of the source's own name kept in the copy's. File systems allow 255;
 * the rest is for our hash (17) and Astro's additions to a variant's name
 * (`_<hash>.avif`, and `.json` beside a cache entry).
 */
const MAX_NAME_BYTES = 200;

/** `build.assetsPrefix` for a file's extension (`.jpg`), by the rule of Astro's own getAssetsPrefix. */
function assetsPrefixFor(extension, assetsPrefix) {
  if (!assetsPrefix) return '';
  if (typeof assetsPrefix === 'string') return assetsPrefix;
  return assetsPrefix[extension.slice(1)] || assetsPrefix.fallback;
}

/** `name` cut to at most `maximum` bytes of UTF-8, never inside a character. */
function cutToBytes(name, maximum) {
  return new StringDecoder('utf8').write(Buffer.from(name).subarray(0, maximum));
}

/** What identifies a file whatever path, link or letter case leads to it; undefined when there is none. */
function fileIdentity(file) {
  try {
    const { dev, ino } = fs.statSync(file, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return undefined; // missing, or a virtual module's id
  }
}

/** The site's own Astro's `imageMetadata`, or undefined when it cannot be loaded. */
async function loadImageMetadata(siteRoot) {
  try {
    const utils = createRequire(path.join(siteRoot, 'package.json')).resolve('astro/assets/utils');
    return (await import(pathToFileURL(utils).href)).imageMetadata;
  } catch {
    return undefined;
  }
}

/**
 * @param {() => {config: import('astro').AstroConfig, buildOutput: string} | undefined} getResolved
 *   the arguments of `astro:config:done`, known only after the plugin is made
 * @returns {import('vite').Plugin}
 */
export function libraryImagesPlugin(getResolved) {
  const applies = () => {
    const resolved = getResolved();
    if (resolved === undefined) return false;
    const { config, buildOutput } = resolved;
    return buildOutput === 'static' && !config.adapter && !config.experimental?.incrementalBuild;
  };

  const globModuleIdentity = fileIdentity(GLOB_MODULE_URL);
  const importersChecked = new Map(); // importer id -> whether it is the glob's module
  const isGlobModule = (importer) => {
    if (!importersChecked.has(importer)) {
      const identity = fileIdentity(importer.replace(/\?.*$/s, ''));
      importersChecked.set(importer, identity !== undefined && identity === globModuleIdentity);
    }
    return importersChecked.get(importer);
  };

  let imageMetadataLoading;
  const imageMetadataFunction = (config) => (imageMetadataLoading ??= loadImageMetadata(fileURLToPath(config.root)));

  return {
    name: 'astroadmin:library-images',
    apply: 'build',
    enforce: 'pre',

    async resolveId(source, importer) {
      if (importer === undefined || !GLOBBED_IMAGE.test(source) || !isGlobModule(importer)) return null;
      if (!applies()) return null;
      // Vite writes each match as a path relative to the file with the glob.
      const file = path.resolve(path.dirname(importer), source);
      if (!fs.existsSync(file) || (await imageMetadataFunction(getResolved().config)) === undefined) return null;
      return `${MODULE_PREFIX}${file}${MODULE_SUFFIX}`;
    },

    async load(id) {
      if (!id.startsWith(MODULE_PREFIX)) return null;
      const { config } = getResolved();
      const file = id.slice(MODULE_PREFIX.length, -MODULE_SUFFIX.length);
      const bytes = fs.readFileSync(file);
      const imageMetadata = await imageMetadataFunction(config);
      const metadata = await imageMetadata(bytes, file);

      const sitePath = path.relative(fileURLToPath(config.root), file).split(path.sep).join('/');
      const hash = createHash('sha256').update(`${sitePath}\0`).update(bytes).digest('hex').slice(0, 16);
      const extension = path.extname(file);
      const baseName = cutToBytes(path.basename(file, extension).replace(INVALID_NAME_CHARACTERS, '_'), MAX_NAME_BYTES);
      const outputPath = path.posix.join(config.build.assets, `${baseName}.${hash}${extension}`);
      const prefix = assetsPrefixFor(extension, config.build.assetsPrefix) || config.base;
      const image = { src: `${prefix.replace(/\/$/, '')}/${outputPath}`, ...metadata };
      const copy = path.join(fileURLToPath(config.outDir), outputPath);

      return `import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const copy = ${JSON.stringify(copy)};
const image = Object.defineProperty(${JSON.stringify(image)}, 'fsPath', { value: copy });
let copied = false;
export default function libraryImage() {
  // Astro deletes the copy after a build, and a process may build again.
  if (copied && existsSync(copy)) return image;
  const bytes = readFileSync(${JSON.stringify(file)});
  const hash = createHash('sha256').update(${JSON.stringify(`${sitePath}\0`)}).update(bytes).digest('hex').slice(0, 16);
  if (hash !== ${JSON.stringify(hash)}) {
    throw new Error(${JSON.stringify(`${sitePath} was replaced while the site was being built. Build again.`)});
  }
  mkdirSync(${JSON.stringify(path.dirname(copy))}, { recursive: true });
  rmSync(copy, { force: true });
  writeFileSync(copy, bytes);
  copied = true;
  return image;
}
`;
    },
  };
}
