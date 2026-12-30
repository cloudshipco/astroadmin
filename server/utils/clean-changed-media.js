/**
 * The second place a photo's location is removed (#105): before Publish or
 * the commit route stages anything, for files that did not come through the
 * upload route (copied in by hand, or uploaded before uploads were cleaned).
 *
 * Only media a push would newly make public is read: what differs, under the
 * configured git paths, between the working tree and what the branch's
 * upstream is known to have. The caller says what that is (Publish's rebase
 * goes by the same, api/publish.js), so a photo the upstream has, or had before
 * it was rewound, is not rewritten. Runs inside the caller's exclusive
 * checkout hold.
 * Never stops a publish: a file that cannot be cleaned is logged and named in
 * a warning. So is one whose earlier version, in a commit about to be pushed,
 * holds a location: cleaning adds a commit, and never rewrites history.
 */

import fs from 'fs/promises';
import path from 'path';
import { getConfig } from '../config.js';
import { IMAGE_EXTENSIONS, VIDEO_EXTENSIONS } from '../../ui/media-kinds.js';
import { getAllowedGitPaths } from './git-paths.js';
import { NO_DIFF_PROGRAMS, runGit } from './git-exec.js';
import { cleanMedia, findLocation } from './media-metadata.js';
import { installFile } from './partial-files.js';

// The library takes only the first two lists; a file added by hand can be more.
const MEDIA_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS, '.jfif', '.heic', '.heif', '.tif', '.tiff', '.dng', '.mov', '.m4v', '.3gp', '.mkv']);
const isMedia = (file) => MEDIA_EXTENSIONS.has(path.extname(file).toLowerCase());
const MAX_CHECKED_SIZE = 64 * 1024 * 1024;
/** Of the earlier versions about to be pushed, how much is read. */
const MAX_HISTORY_FILES = 200;
const MAX_HISTORY_BYTES = 256 * 1024 * 1024;

/**
 * What the branch's upstream has, as far as is known without asking it.
 * @typedef {object} PushedState
 * @property {boolean} isPushed - whether the branch has an upstream at all
 * @property {string[]} known - commits the upstream is known to have had
 * @property {string|null} base - the last of them the branch was on, else where the two part
 * @property {boolean} [isEmpty] - the upstream has nothing of this branch: every file is new to it
 */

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

/**
 * Site-relative paths of files that are new or changed since the base; with
 * none (no upstream, or nothing known of it), since the last commit. All of
 * them when the upstream is empty.
 */
async function changedFiles(git, gitPaths, { base, isEmpty = false }) {
  const list = async (...args) => (await git.raw([...args, '--', ...gitPaths])).split('\0').filter(Boolean);
  const untracked = await list('ls-files', '-z', '--others', '--exclude-standard');
  const head = (await git.raw(['rev-parse', '--verify', '--quiet', 'HEAD'])).trim();
  if (!head || isEmpty) return [...untracked, ...await list('ls-files', '-z', '--cached')];
  const changed = await list('diff', ...NO_DIFF_PROGRAMS, '--name-only', '-z', '--relative', '--no-renames', '--diff-filter=d', base ?? head);
  return [...new Set([...untracked, ...changed])];
}

/** @returns {Promise<MediaWarning|null>} */
async function cleanFile(projectRoot, file) {
  const filePath = path.join(projectRoot, file);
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
    await installFile(projectRoot, filePath, async (partialPath) => {
      await fs.writeFile(partialPath, buffer);
      await fs.chmod(partialPath, stats.mode);
    });
    console.log(`Removed private metadata (${removed.join(', ')}) from ${file}`);
    return null;
  } catch (error) {
    console.error(`Could not check ${file} for a location:`, error);
    return warningFor(file, 'not-checked');
  }
}

/**
 * Every version of a media file, under the git paths, in the commits the
 * upstream is not known to have, whether or not it is in the last of them.
 * @returns {Promise<Array<{id: string, file: string}>>}
 */
async function unpushedVersions(git, gitPaths, { isPushed, known }) {
  if (!isPushed || !(await git.raw(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).trim()) return [];
  const range = ['--full-history', 'HEAD', '--not', ...known, '--', ...gitPaths];
  // rev-list has the objects that are new, but cuts a name at a line break;
  // log has the names, with what a merge brought from the upstream too.
  const newObjects = new Set((await git.raw(['rev-list', '--objects', ...range])).split('\n').map((line) => line.split(' ')[0]));
  const fields = (await git.raw(['log', '--format=', '--raw', '-z', '-m', '--root', '--no-abbrev', '--no-renames', '--relative', ...NO_DIFF_PROGRAMS, ...range])).split('\0');
  const versions = new Map();
  for (let index = 0; index + 1 < fields.length; index++) {
    // `:<mode> <mode> <id> <id> <status>`, then the name. Files only: not links.
    const change = /^\s*:\d+ 100\d+ [0-9a-f]+ ([0-9a-f]+) [A-Z]/.exec(fields[index]);
    if (!/^\s*:\d+ \d+ /.test(fields[index])) continue;
    const file = fields[++index];
    if (change && isMedia(file) && newObjects.has(change[1])) versions.set(`${change[1]} ${file}`, { id: change[1], file });
  }
  return [...versions.values()];
}

/**
 * Warnings for the versions of files about to be pushed that say where they
 * were taken. A clean copy committed on top does not take them back.
 * @param {MediaWarning[]} current - what is said of the files as they are now
 * @returns {Promise<MediaWarning[]>}
 */
async function historyWarnings(projectRoot, git, gitPaths, pushedState, current) {
  const isNamed = (file, code) => current.some((warning) => warning.file === file && warning.code === code);
  const located = new Set();
  let complete = true;
  let filesLeft = MAX_HISTORY_FILES;
  let bytesLeft = MAX_HISTORY_BYTES;
  for (const { id, file } of await unpushedVersions(git, gitPaths, pushedState)) {
    if (located.has(file) || isNamed(file, 'location-not-removed')) continue;
    try {
      const size = filesLeft > 0 ? Number(await runGit(projectRoot, ['cat-file', '-s', id])) : Infinity;
      if (size > MAX_CHECKED_SIZE || size > bytesLeft) {
        complete = false;
        continue;
      }
      filesLeft--;
      bytesLeft -= size;
      const { location, parsed } = findLocation(await runGit(projectRoot, ['cat-file', 'blob', id], { encoding: 'buffer', maxBuffer: MAX_CHECKED_SIZE + 1 }));
      if (location) located.add(file);
      else if (!parsed && !isNamed(file, 'not-checked')) complete = false;
    } catch (error) {
      console.error(`Could not read an earlier version of ${file} (${id}):`, error.message);
      complete = false;
    }
  }
  if (located.size > 0) console.warn(`Commits about to be pushed hold a location in: ${[...located].join(', ')}`);
  const warnings = [...located].map((file) => warningFor(file, 'location-in-history'));
  if (!complete) warnings.push(warningFor(null, 'history-not-checked'));
  return warnings;
}

/**
 * Clean every new or changed media file about to be committed.
 * @param {import('simple-git').SimpleGit} git - a client rooted in the site
 * @param {PushedState} pushedState
 * @returns {Promise<MediaWarning[]>} one for each file that may still hold a location
 */
export async function cleanChangedMedia(git, pushedState) {
  const warnings = [];
  try {
    const fullConfig = await getConfig();
    const { projectRoot } = fullConfig.paths;
    const gitPaths = getAllowedGitPaths(fullConfig);
    if (gitPaths.length === 0 || fullConfig.images?.stripLocation === false) return [];
    for (const file of (await changedFiles(git, gitPaths, pushedState)).filter(isMedia)) {
      const warning = await cleanFile(projectRoot, file);
      if (warning) warnings.push(warning);
    }
    try {
      warnings.push(...await historyWarnings(projectRoot, git, gitPaths, pushedState, warnings));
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
