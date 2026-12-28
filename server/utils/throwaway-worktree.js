/**
 * The admin's throwaway linked worktrees (the publish check's build, the
 * rebase, the filter view), and their cleanup.
 *
 * Cleanup touches only what the admin made. `git worktree prune` is never
 * run: it drops EVERY stale worktree record in the repository, including a
 * person's whose directory is on a disk that is not mounted, which they can
 * no longer repair. Instead each worktree is removed by its own path, and a
 * record the admin left behind (the process stopped before cleaning up, and
 * the directory has since gone) is recognised by where it pointed: a
 * `worktree` directory inside a temporary directory named with one of
 * WORKTREE_PREFIXES, under a directory the admin makes them in
 * (worktreeRoots). One whose directory is still there is another process's
 * check in progress (the doctor CLI) unless it is over ABANDONED_AFTER_MS
 * old: not every root is one the system sweeps. A name and an age prove
 * nothing, so such a directory goes only when it is empty or holds a worktree
 * and nothing else (isAbandonedWorktree).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

/** The temporary directory name prefixes the admin's worktrees live under. */
export const WORKTREE_PREFIXES = Object.freeze(['astroadmin-check-', 'astroadmin-rebase-', 'astroadmin-view-']);

/** Older than any check runs: such a worktree was left by a process that stopped. */
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Every directory the admin's worktrees are made in, in the order the
 * publish check tries them (checkWorktreeRoot); the others always use the
 * first. Only the system's temporary directory is known to exist.
 * @param {string} commonDir - the repository's git common directory
 * @returns {string[]}
 */
function worktreeRoots(commonDir) {
  // A relative XDG_CACHE_HOME is invalid and ignored, as its spec says.
  const xdgCache = process.env.XDG_CACHE_HOME || '';
  const userCache = path.isAbsolute(xdgCache) ? xdgCache : path.join(os.homedir(), '.cache');
  return [
    os.tmpdir(),
    path.join(userCache, 'astroadmin', 'worktrees'),
    path.join(commonDir, 'astroadmin', 'worktrees'),
  ];
}

const topDirectory = (absolutePath) => absolutePath.split(path.sep)[1];

/**
 * Where to put the publish check's worktree: a directory with the same top
 * directory as the checkout (both under /var, or both under /home), so the
 * site's Astro builds packages there as it does in the checkout.
 *
 * The worktree's node_modules is links, and Vite names a linked module by
 * its real path, in the live checkout. Astro looks up the compile metadata
 * of a component's <style> and <script> through normalizeFilename, which
 * takes an absolute path sharing no directory with the root for a
 * root-relative one and joins it onto the root; the lookup misses and the
 * build fails ("No cached compile metadata found", #89, #92).
 *
 * The git directory comes last because it is inside the checkout: a file
 * looked for by walking up (tsconfig.json) and missing from the commit is
 * then found, uncommitted, in the live checkout. It is the one place sure
 * to be writable; the site's parent directory is not used, since it can be
 * one a web server serves, and the worktree holds the site's .env files.
 * With none of them (a git directory kept elsewhere as well), it is the
 * temporary directory, where only a site using such a component fails.
 * @param {string} commonDir - the repository's git common directory
 * @param {string} realRepoTop - the checkout's real path
 * @returns {string}
 */
export function checkWorktreeRoot(commonDir, realRepoTop) {
  const roots = worktreeRoots(commonDir);
  for (const root of roots) {
    try {
      // Asked before anything is made: a cache directory elsewhere is no use.
      if (topDirectory(realpathOfNearest(root)) !== topDirectory(realRepoTop)) continue;
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      fs.accessSync(root, fs.constants.W_OK);
      return root;
    } catch {
      // not writable (a read-only home, say): the next
    }
  }
  return roots[0];
}

/** The real path of `target`, or of its nearest ancestor that exists. */
function realpathOfNearest(target) {
  return fs.existsSync(target) ? fs.realpathSync(target) : realpathOfNearest(path.dirname(target));
}

/**
 * Make a temporary directory for a worktree of `kind` (one of
 * WORKTREE_PREFIXES without its dash) in `root` and return it with the
 * worktree's path inside it. The worktree itself is added by the caller, which knows how
 * (checked out or not).
 * @param {'astroadmin-check'|'astroadmin-rebase'|'astroadmin-view'} kind
 * @param {string} [root]
 * @returns {{tempDir: string, worktreeDir: string}}
 */
export function makeWorktreeDir(kind, root = os.tmpdir()) {
  if (!WORKTREE_PREFIXES.includes(`${kind}-`)) throw new Error(`Unknown worktree kind ${kind}`);
  const tempDir = fs.mkdtempSync(path.join(root, `${kind}-`));
  return { tempDir, worktreeDir: path.join(tempDir, 'worktree') };
}

/**
 * The worktree's administrative directory (`<common dir>/worktrees/<id>`),
 * read from its `.git` file, or null.
 * @param {string} worktreeDir
 */
export function worktreeAdminDir(worktreeDir) {
  try {
    const text = fs.readFileSync(path.join(worktreeDir, '.git'), 'utf-8');
    const match = /^gitdir: (.+)$/m.exec(text);
    return match ? path.resolve(worktreeDir, match[1].trim()) : null;
  } catch {
    return null;
  }
}

/**
 * Remove a worktree the admin added, and only it: `worktree remove --force`
 * by its path; then its temporary directory, and its administrative
 * directory if git's removal left one (the directory could not be read).
 * Never throws.
 * @param {(args: string[]) => Promise<string>} runGit - git in the checkout
 * @param {{tempDir: string, worktreeDir: string}} worktree
 * @param {string|null} adminDir - from worktreeAdminDir, read once added
 */
export async function removeWorktree(runGit, { tempDir, worktreeDir }, adminDir) {
  await runGit(['worktree', 'remove', '--force', worktreeDir]).catch(() => {});
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // best effort: the record goes below whatever happens to the directory
  }
  if (adminDir && path.basename(path.dirname(adminDir)) === 'worktrees') {
    try {
      fs.rmSync(adminDir, { recursive: true, force: true });
    } catch (error) {
      console.error('Could not remove the record of a throwaway worktree:', error.message);
    }
  }
}

/**
 * Remove what a process that stopped before cleaning up left behind: the
 * admin's own worktree directories over ABANDONED_AFTER_MS old, then the
 * records of its worktrees whose directories are gone. A younger directory
 * may be another process's check in progress, and a locked record is left
 * alone with its directory, as is anything not made by the admin. Never throws.
 * @param {(args: string[]) => Promise<string>} runGit - git in the checkout
 */
export async function removeOwnStaleWorktrees(runGit) {
  try {
    const commonDir = (await runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    const roots = worktreeRoots(commonDir);
    roots.forEach(removeAbandonedDirectories);
    const recordsDir = path.join(commonDir, 'worktrees');
    if (!fs.existsSync(recordsDir)) return;
    const tempRoots = new Set([...roots, ...roots.map(realpathOrSelf)]);
    for (const id of fs.readdirSync(recordsDir)) {
      const record = path.join(recordsDir, id);
      if (fs.existsSync(path.join(record, 'locked'))) continue;
      let gitFile;
      try {
        gitFile = fs.readFileSync(path.join(record, 'gitdir'), 'utf-8').trim();
      } catch {
        continue;
      }
      const worktreeDir = path.dirname(gitFile);
      const tempDir = path.dirname(worktreeDir);
      const ours = path.basename(gitFile) === '.git'
        && path.basename(worktreeDir) === 'worktree'
        && WORKTREE_PREFIXES.some((prefix) => path.basename(tempDir).startsWith(prefix))
        && tempRoots.has(path.dirname(tempDir));
      if (!ours || fs.existsSync(worktreeDir)) continue;
      fs.rmSync(record, { recursive: true, force: true });
      console.log(`Removed the record of a throwaway worktree left behind earlier (${worktreeDir})`);
    }
  } catch (error) {
    console.error('Could not look for throwaway worktrees left behind:', error.message);
  }
}

/** Remove the admin's worktree directories in `root` that no check still uses. */
function removeAbandonedDirectories(root) {
  if (!fs.existsSync(root)) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !WORKTREE_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue;
    const directory = path.join(root, entry.name);
    try {
      // Its own time: set when the worktree was made in it, and not since.
      const stat = fs.statSync(directory, { throwIfNoEntry: false });
      if (!stat || Date.now() - stat.mtimeMs < ABANDONED_AFTER_MS) continue;
      const contents = fs.readdirSync(directory);
      if (contents.length === 0) {
        fs.rmdirSync(directory);
        continue;
      }
      if (contents.length !== 1 || contents[0] !== 'worktree' || !isAbandonedWorktree(path.join(directory, 'worktree'))) continue;
      fs.rmSync(directory, { recursive: true, force: true });
      console.log(`Removed a throwaway worktree left behind earlier (${directory})`);
    } catch (error) {
      // someone else's, in a shared temporary directory
      console.error('Could not remove a throwaway worktree left behind:', error.message);
    }
  }
}

/**
 * Whether a directory is a linked worktree that its repository knows (its
 * `.git` file names a record under `worktrees`, and that record names it
 * back) and nobody has locked. One whose repository or record is gone cannot
 * be told from a folder someone copied, and stays.
 */
function isAbandonedWorktree(worktreeDir) {
  try {
    const gitFile = path.join(worktreeDir, '.git');
    if (!fs.lstatSync(worktreeDir).isDirectory() || !fs.lstatSync(gitFile).isFile()) return false;
    const record = worktreeAdminDir(worktreeDir);
    if (!record || path.basename(path.dirname(record)) !== 'worktrees' || fs.existsSync(path.join(record, 'locked'))) return false;
    if (!fs.existsSync(path.join(record, 'commondir'))) return false;
    const namedBack = path.resolve(record, fs.readFileSync(path.join(record, 'gitdir'), 'utf-8').trim());
    return fs.realpathSync(namedBack) === fs.realpathSync(gitFile);
  } catch {
    return false; // something is missing or cannot be read
  }
}

function realpathOrSelf(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}
