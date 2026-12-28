/**
 * The second place a photo's location is removed (#105): before Publish or
 * the commit route stages anything, for files that did not come through the
 * upload route (copied in by hand, or uploaded before uploads were cleaned).
 *
 * Only media a push would newly make public is read: what differs between the
 * working tree and the last commit shared with the upstream, under the
 * configured git paths. Runs inside the caller's exclusive checkout hold.
 * Never stops a publish: a file that cannot be cleaned is logged and named in
 * a warning.
 */

import fs from 'fs/promises';
import path from 'path';
import { getConfig } from '../config.js';
import { IMAGE_EXTENSIONS, VIDEO_EXTENSIONS } from '../../ui/media-kinds.js';
import { getAllowedGitPaths } from './git-paths.js';
import { NO_DIFF_PROGRAMS } from './git-exec.js';
import { cleanMedia } from './media-metadata.js';

// The library takes only the first two lists; a file added by hand can be more.
const MEDIA_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS, '.jfif', '.heic', '.heif', '.mov', '.m4v']);
const MAX_CHECKED_SIZE = 64 * 1024 * 1024;

/**
 * @typedef {object} MediaWarning
 * @property {string|null} file - relative to the site; null when no file could be checked
 * @property {'location-not-removed'|'not-checked'} code
 * @property {string} message - for the editor
 */

/** @returns {MediaWarning} */
function warningFor(file, code) {
  const subject = file === null ? 'Photos and videos in this publish' : file;
  return {
    file,
    code,
    message: code === 'location-not-removed'
      ? `${subject} still records where it was taken, and that could not be removed.`
      : `${subject} could not be checked for the place a photo or video was taken.`,
  };
}

/** Site-relative paths of files that are new or changed since the last commit the upstream has. */
async function changedFiles(git, gitPaths) {
  const list = async (...args) => (await git.raw([...args, '--', ...gitPaths])).split('\0').filter(Boolean);
  const untracked = await list('ls-files', '-z', '--others', '--exclude-standard');
  const commitOf = async (...args) => (await git.raw(args).catch(() => '')).trim();
  const head = await commitOf('rev-parse', '--verify', '--quiet', 'HEAD');
  if (!head) return [...untracked, ...await list('ls-files', '-z', '--cached')];
  // With no upstream, or one sharing no history, what the last commit lacks.
  const base = await commitOf('merge-base', 'HEAD', '@{upstream}') || head;
  const changed = await list('diff', ...NO_DIFF_PROGRAMS, '--name-only', '-z', '--relative', '--no-renames', '--diff-filter=d', base);
  return [...new Set([...untracked, ...changed])];
}

/** @returns {Promise<MediaWarning|null>} */
async function cleanFile(projectRoot, file) {
  const filePath = path.join(projectRoot, file);
  const partialPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.cleaning`);
  try {
    const stats = await fs.lstat(filePath);
    if (!stats.isFile()) return null; // git stores a link, not what it points at
    if (stats.size > MAX_CHECKED_SIZE) {
      console.warn(`Not checked for a location (over ${MAX_CHECKED_SIZE} bytes): ${file}`);
      return warningFor(file, 'not-checked');
    }
    const { status, buffer, removed } = cleanMedia(await fs.readFile(filePath));
    if (status === 'location-left') {
      console.warn(`Holds a location that could not be removed: ${file}`);
      return warningFor(file, 'location-not-removed');
    }
    if (status !== 'cleaned') return null;
    // Beside it, then renamed, so the file is never half written.
    await fs.writeFile(partialPath, buffer, { flag: 'wx', mode: stats.mode });
    await fs.rename(partialPath, filePath);
    console.log(`Removed private metadata (${removed.join(', ')}) from ${file}`);
    return null;
  } catch (error) {
    console.error(`Could not check ${file} for a location:`, error);
    if (error.code !== 'EEXIST') await fs.rm(partialPath, { force: true }).catch(() => {});
    return warningFor(file, 'not-checked');
  }
}

/**
 * Clean every new or changed media file about to be committed.
 * @param {import('simple-git').SimpleGit} git - a client rooted in the site
 * @returns {Promise<MediaWarning[]>} one for each file that may still hold a location
 */
export async function cleanChangedMedia(git) {
  try {
    const fullConfig = await getConfig();
    const gitPaths = getAllowedGitPaths(fullConfig);
    if (fullConfig.images?.stripLocation === false || gitPaths.length === 0) return [];
    const files = (await changedFiles(git, gitPaths)).filter((file) => MEDIA_EXTENSIONS.has(path.extname(file).toLowerCase()));
    const warnings = [];
    for (const file of files) {
      const warning = await cleanFile(fullConfig.paths.projectRoot, file);
      if (warning) warnings.push(warning);
    }
    return warnings;
  } catch (error) {
    console.error('Could not check the changed media files for a location:', error);
    return [warningFor(null, 'not-checked')];
  }
}
