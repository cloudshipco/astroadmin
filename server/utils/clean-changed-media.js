/**
 * The second place a photo's location is removed (#105): before Publish or
 * the commit route stages anything, for files that did not come through the
 * upload route (copied in by hand, or uploaded before uploads were cleaned).
 *
 * Only media a push would newly make public is read: what differs between the
 * working tree and the last commit shared with the upstream, under the
 * configured git paths. Runs inside the caller's exclusive checkout hold.
 * Never stops a publish: a file that cannot be cleaned is logged and named in
 * a warning. So is one whose earlier version, in a commit about to be pushed,
 * holds a location: cleaning adds a commit, and never rewrites history.
 *
 * It also deletes what a server that stopped half way through writing a photo
 * left in the site (partialPathFor), before that can be committed.
 */

import fs from 'fs/promises';
import path from 'path';
import { getConfig } from '../config.js';
import { IMAGE_EXTENSIONS, VIDEO_EXTENSIONS } from '../../ui/media-kinds.js';
import { getAllowedGitPaths } from './git-paths.js';
import { NO_DIFF_PROGRAMS, runGit, runGitSync } from './git-exec.js';
import { cleanMedia, findLocation } from './media-metadata.js';

// The library takes only the first two lists; a file added by hand can be more.
const MEDIA_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS, '.jfif', '.heic', '.heif', '.tif', '.tiff', '.dng', '.mov', '.m4v', '.3gp', '.mkv']);
const isMedia = (file) => MEDIA_EXTENSIONS.has(path.extname(file).toLowerCase());
const MAX_CHECKED_SIZE = 64 * 1024 * 1024;
/** Of the earlier versions about to be pushed, how much is read. */
const MAX_HISTORY_FILES = 200;
const MAX_HISTORY_BYTES = 256 * 1024 * 1024;

/**
 * Where a photo is written before it is renamed to its own name: beside it,
 * the one place sure to be on the same filesystem. Only ever there inside a
 * checkout hold, shared (`uploading`, api/images.js) or exclusive
 * (`cleaning`), so to whoever has the exclusive hold any such file was left
 * by a server that stopped.
 * @param {string} filePath
 * @param {'uploading'|'cleaning'} purpose
 */
export function partialPathFor(filePath, purpose) {
  return path.join(path.dirname(filePath), `.${path.basename(filePath)}.${purpose}`);
}
function isPartial(file) {
  const match = /^\.(.+)\.(?:uploading|cleaning)$/s.exec(path.basename(file));
  return match !== null && isMedia(match[1]);
}

/**
 * @typedef {object} MediaWarning
 * @property {string|null} file - relative to the site; null when no file could be checked
 * @property {'location-not-removed'|'not-checked'|'location-in-history'|'history-not-checked'} code
 * @property {string} message - for the editor
 */

/** @returns {MediaWarning} */
function warningFor(file, code) {
  const subject = file === null ? 'Photos and videos in this publish' : file;
  const messages = {
    'location-not-removed': `${subject} still records where it was taken, and that could not be removed.`,
    'not-checked': `${subject} could not be checked for the place a photo or video was taken.`,
    'location-in-history': `An earlier version of ${subject}, which records where it was taken, stays in the site's git history.`,
    'history-not-checked': "Some earlier versions of photos and videos, in the site's git history, could not be checked for the place they were taken.",
  };
  return { file, code, message: messages[code] };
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
  const partialPath = partialPathFor(filePath, 'cleaning');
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
    if (status === 'unparsed') {
      console.warn(`Not checked for a location (not a file we can read): ${file}`);
      return warningFor(file, 'not-checked');
    }
    if (status !== 'cleaned') return null;
    // One git ignores is not among the changed files that removePartial saw.
    await fs.rm(partialPath, { force: true });
    await fs.writeFile(partialPath, buffer, { flag: 'wx', mode: stats.mode });
    await fs.rename(partialPath, filePath);
    console.log(`Removed private metadata (${removed.join(', ')}) from ${file}`);
    return null;
  } catch (error) {
    console.error(`Could not check ${file} for a location:`, error);
    await fs.rm(partialPath, { force: true }).catch(() => {});
    return warningFor(file, 'not-checked');
  }
}

/** Delete a half-written photo. @returns {Promise<MediaWarning|null>} */
async function removePartial(projectRoot, file) {
  try {
    await fs.rm(path.join(projectRoot, file), { force: true });
    console.log(`Removed a half-written file left by a server that stopped: ${file}`);
    return null;
  } catch (error) {
    console.error(`Could not remove the half-written file ${file}:`, error);
    return warningFor(file, 'not-checked');
  }
}

/**
 * Every version of a media file, under the git paths, in the commits the
 * upstream does not have, whether or not it is in the last of them.
 * @returns {Promise<Array<{id: string, file: string}>>}
 */
async function unpushedVersions(projectRoot, git, gitPaths) {
  const ask = async (...args) => (await git.raw(args).catch(() => '')).trim();
  const branch = await ask('symbolic-ref', '--quiet', 'HEAD');
  if (!branch.startsWith('refs/heads/') || !await ask('rev-parse', '--verify', '--quiet', 'HEAD^{commit}')) return [];
  if (!await ask('config', '--get', `branch.${branch.slice('refs/heads/'.length)}.remote`)) return []; // pushed nowhere
  const upstream = await ask('rev-parse', '--verify', '--quiet', '@{upstream}^{commit}');
  // The admin's own record too (api/publish.js): a branch whose remote is a
  // URL has no @{upstream}. With neither, nothing is known to be pushed.
  const objects = await runGit(projectRoot, [
    'rev-list', '--objects', 'HEAD', '--not', ...(upstream ? [upstream] : []), '--glob=refs/astroadmin/upstream/*', '--', ...gitPaths,
  ], { maxBuffer: 64 * 1024 * 1024 });
  const prefix = (await git.raw(['rev-parse', '--show-prefix'])).trim();
  const versions = [];
  for (const line of objects.split('\n')) {
    const space = line.indexOf(' ');
    const file = space === -1 ? '' : line.slice(space + 1);
    if (isMedia(file) && file.startsWith(prefix)) versions.push({ id: line.slice(0, space), file: file.slice(prefix.length) });
  }
  return versions;
}

/**
 * Warnings for the versions of files about to be pushed that say where they
 * were taken. A clean copy committed on top does not take them back.
 * @param {Set<string>} alreadyNamed - files a warning says this of as they are now
 * @returns {Promise<MediaWarning[]>}
 */
async function historyWarnings(projectRoot, git, gitPaths, alreadyNamed) {
  const versions = await unpushedVersions(projectRoot, git, gitPaths);
  if (versions.length === 0) return [];
  // `<id> <type> <size>` a line; a folder named like a photo is a tree.
  const descriptions = runGitSync(projectRoot, ['cat-file', '--batch-check'], {
    input: versions.map(({ id }) => `${id}\n`).join(''), encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024,
  }).split('\n').map((line) => line.split(' '));
  const located = new Set();
  let complete = true;
  let filesLeft = MAX_HISTORY_FILES;
  let bytesLeft = MAX_HISTORY_BYTES;
  for (const [index, { id, file }] of versions.entries()) {
    const [, type, sizeText] = descriptions[index];
    const size = Number(sizeText);
    if (type !== 'blob' || located.has(file) || alreadyNamed.has(file)) continue;
    if (size > MAX_CHECKED_SIZE || size > bytesLeft || filesLeft === 0) {
      complete = false;
      continue;
    }
    filesLeft--;
    bytesLeft -= size;
    const bytes = await runGit(projectRoot, ['cat-file', 'blob', id], { encoding: 'buffer', maxBuffer: MAX_CHECKED_SIZE + 1 });
    if (findLocation(bytes).location) located.add(file);
  }
  if (located.size > 0) console.warn(`Commits about to be pushed hold a location in: ${[...located].join(', ')}`);
  const warnings = [...located].map((file) => warningFor(file, 'location-in-history'));
  if (!complete) warnings.push(warningFor(null, 'history-not-checked'));
  return warnings;
}

/**
 * Clean every new or changed media file about to be committed.
 * @param {import('simple-git').SimpleGit} git - a client rooted in the site
 * @returns {Promise<MediaWarning[]>} one for each file that may still hold a location
 */
export async function cleanChangedMedia(git) {
  const warnings = [];
  try {
    const fullConfig = await getConfig();
    const { projectRoot } = fullConfig.paths;
    const gitPaths = getAllowedGitPaths(fullConfig);
    if (gitPaths.length === 0) return [];
    const add = (warning) => {
      if (warning) warnings.push(warning);
    };
    const files = await changedFiles(git, gitPaths);
    for (const file of files.filter(isPartial)) add(await removePartial(projectRoot, file));
    if (fullConfig.images?.stripLocation === false) return warnings;
    for (const file of files.filter(isMedia)) add(await cleanFile(projectRoot, file));
    const stuck = new Set(warnings.filter(({ code }) => code === 'location-not-removed').map(({ file }) => file));
    try {
      warnings.push(...await historyWarnings(projectRoot, git, gitPaths, stuck));
    } catch (error) {
      console.error('Could not check the commits about to be pushed for a location:', error);
      warnings.push(warningFor(null, 'history-not-checked'));
    }
    return warnings;
  } catch (error) {
    console.error('Could not check the changed media files for a location:', error);
    return [...warnings, warningFor(null, 'not-checked')];
  }
}
