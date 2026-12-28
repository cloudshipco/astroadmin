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
 * the module itself: the same ImageMetadata, with no file emitted. The module
 * runs only when a page renders the image, and then copies the original to
 * the place Astro's image step reads it from. That step deletes the copy once
 * the variants are made, as it does any original only the pipeline used.
 *
 * - The copy's name carries a 16-digit hex content hash, which Vite never
 *   generates, so the delete cannot hit a file the site itself emitted: a
 *   page that imports the same image keeps its own original.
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
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GLOB_MODULE = /\/library-images\.js(?:\?|$)/;
const GLOBBED_IMAGE = /\.(?:jpe?g|png|webp|avif)$/i;
const MODULE_PREFIX = '\0astroadmin:library-image:';
/** Not an image extension: Astro's and Vite's own asset handling match on those. */
const MODULE_SUFFIX = '.js';
/** What Rollup, and Astro's propsToFilename, replace in a file name. */
const INVALID_NAME_CHARACTERS = /[\u0000-\u001F"#$%&*+,:;<=>?[\]^`{|}\u007F]/g;

/** `build.assetsPrefix` for a file extension: one string, or one per extension with a fallback. */
function assetsPrefixFor(extension, assetsPrefix) {
  if (typeof assetsPrefix === 'string') return assetsPrefix;
  if (typeof assetsPrefix !== 'object' || assetsPrefix === null) return '';
  return assetsPrefix[extension] ?? assetsPrefix.fallback;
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

  return {
    name: 'astroadmin:library-images',
    apply: 'build',
    enforce: 'pre',

    resolveId(source, importer) {
      if (importer === undefined || !GLOB_MODULE.test(importer) || !GLOBBED_IMAGE.test(source)) return null;
      if (!applies()) return null;
      // Vite writes each match as a path relative to the file with the glob.
      const file = path.resolve(path.dirname(importer), source);
      return `${MODULE_PREFIX}${file}${MODULE_SUFFIX}`;
    },

    async load(id) {
      if (!id.startsWith(MODULE_PREFIX)) return null;
      const { config } = getResolved();
      const file = id.slice(MODULE_PREFIX.length, -MODULE_SUFFIX.length);
      const bytes = fs.readFileSync(file);
      const { imageMetadata } = await import('astro/assets/utils');
      const metadata = await imageMetadata(bytes, file);

      const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
      const baseName = path.basename(file, path.extname(file)).replace(INVALID_NAME_CHARACTERS, '_');
      const outputPath = path.posix.join(config.build.assets, `${baseName}.${hash}.${metadata.format}`);
      const prefix = assetsPrefixFor(metadata.format, config.build.assetsPrefix) || config.base;
      const image = { src: `${prefix.replace(/\/$/, '')}/${outputPath}`, ...metadata };
      const copy = path.join(fileURLToPath(config.outDir), outputPath);

      return [
        "import { copyFileSync, mkdirSync } from 'node:fs';",
        `mkdirSync(${JSON.stringify(path.dirname(copy))}, { recursive: true });`,
        `copyFileSync(${JSON.stringify(file)}, ${JSON.stringify(copy)});`,
        `export default Object.defineProperty(${JSON.stringify(image)}, 'fsPath', { value: ${JSON.stringify(copy)} });`,
      ].join('\n');
    },
  };
}
