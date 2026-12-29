/**
 * The raster images an editor can put in `public/images/`, for CmsImage and
 * CmsVideo's poster: one LAZY glob, keyed `/public/images/<path>`, which Vite
 * resolves against the consuming site's root even from inside node_modules.
 * Extensions match in any case (`.JPG`; Vite 8, so Astro >= 7); dotfiles are
 * skipped. An entry is imported only when a page renders it.
 *
 * Every match is still a module of the build, and Astro emits the ORIGINAL of
 * each image module into `_astro/`, rendered or not (#91). In a build with
 * the astroadmin() integration, integration/library-images-plugin.js answers
 * for the modules THIS file imports, and nothing but optimised files is
 * emitted. That plugin finds this file at components/library-images.js in this
 * package: moving or renaming it means changing the plugin too.
 * Without the integration Astro handles them, and the originals ship.
 */
const LIBRARY_IMAGES = import.meta.glob('/public/images/**/*.{jpg,jpeg,png,webp,avif}', { caseSensitive: false });

const OPTIMISABLE = /\.(jpe?g|png|webp|avif)$/i;

/** `/images/x.jpg?v=2` as `{ path: '/images/x.jpg', suffix: '?v=2' }`: the suffix is not part of the file. */
export function splitSuffix(value) {
  const path = value.split(/[?#]/)[0];
  return { path, suffix: value.slice(path.length) };
}

/** Whether `path` (no suffix) is a local image the pipeline optimises, so one that must exist. */
export function isLibraryImagePath(path) {
  return path.startsWith('/images/') && OPTIMISABLE.test(path);
}

/** The ImageMetadata of the library image at `path`, or undefined when the glob has no such file. */
export async function loadLibraryImage(path) {
  const load = LIBRARY_IMAGES[`/public${path}`];
  if (load === undefined) return undefined;
  const image = (await load()).default;
  // The integration's plugin makes it a function that readies the original for
  // Astro's image step; without the plugin it is Astro's ImageMetadata.
  return typeof image === 'function' ? image() : image;
}
