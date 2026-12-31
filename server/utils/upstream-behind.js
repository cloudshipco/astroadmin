/**
 * How far this checkout is behind its repository (#51).
 *
 * Nothing else asks: a publish fetches, but between publishes a checkout can
 * be weeks behind and look healthy. This asks the remote what its branch is
 * at, fetching the commits only when it has some that are not here, and moves
 * NO ref: not FETCH_HEAD, which a publish reads, nor the remote-tracking ref,
 * which a publish may take as the base of its rebase (knownUpstreamValues). So
 * it needs no lock and cannot get in a publish's way.
 */

import { FETCH_PROGRAMS, runGit } from './git-exec.js';

/** The remote is asked at most this often, whether or not it answered. */
export const CHECK_EVERY_MS = 15 * 60 * 1000;

/** A remote that does not answer must not keep a git process waiting. */
const REMOTE_TIMEOUT_MS = 20 * 1000;

/** @type {{key: string, askedAt: number, commit: Promise<string|null>}|null} */
let lastAsked = null;

/**
 * The commit the upstream branch is at, with its objects in this repository;
 * null when the remote has no such branch or could not be asked (logged once
 * per asking).
 */
async function upstreamCommit(projectRoot, { remote, ref }, options) {
  try {
    const listed = await runGit(projectRoot, ['ls-remote', FETCH_PROGRAMS[0], '--', remote, ref], options);
    const commit = listed.split('\n').map((line) => line.split('\t')).find(([, name]) => name === ref)?.[0];
    if (!commit) return null;
    const isHere = await runGit(projectRoot, ['cat-file', '-e', `${commit}^{commit}`]).then(() => true, () => false);
    if (!isHere) {
      await runGit(projectRoot, [
        'fetch', ...FETCH_PROGRAMS, '--quiet', '--no-tags', '--no-write-fetch-head', '--refmap=', '--no-auto-maintenance',
        '--', remote, ref,
      ], options);
    }
    return commit;
  } catch (error) {
    // Git's own words, not error.message: that quotes the command, and with it
    // the remote, which can be a URL with a token in it.
    console.error('The repository could not be asked for newer commits:', error.stderr?.trim() || (error.killed ? 'no answer in time' : error.code));
    return null;
  }
}

/**
 * How many commits that touch the site the upstream branch has and this
 * checkout does not. The remote's answer is kept for CHECK_EVERY_MS (and
 * shared by requests made meanwhile), but the count is made each time, so it
 * is 0 as soon as a publish has brought them in.
 * @param {string} projectRoot
 * @param {{remote: string, ref: string}} upstream - see findUpstream
 * @param {{allowLocalRemote?: boolean, now?: () => number}} [options]
 * @returns {Promise<number|null>} null when it is not known
 */
export async function countCommitsBehind(projectRoot, upstream, { allowLocalRemote = false, now = Date.now } = {}) {
  const key = [projectRoot, upstream.remote, upstream.ref].join('\0');
  if (lastAsked === null || lastAsked.key !== key || now() - lastAsked.askedAt >= CHECK_EVERY_MS) {
    lastAsked = { key, askedAt: now(), commit: upstreamCommit(projectRoot, upstream, { allowLocalRemote, timeout: REMOTE_TIMEOUT_MS }) };
  }
  const commit = await lastAsked.commit;
  if (commit === null) return null;
  // `-- .`: a site in a folder of its repository is not behind on the rest.
  return Number(await runGit(projectRoot, ['rev-list', '--count', `HEAD..${commit}`, '--', '.']));
}
