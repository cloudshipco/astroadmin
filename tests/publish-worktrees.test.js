/**
 * The admin's throwaway worktrees (the filter view, the rebase, the publish
 * check) clean up only after themselves (server/utils/throwaway-worktree.js),
 * and the filter view fails closed once it exists.
 *
 * 1. A person's stale worktree record (its directory is gone: a disk not
 *    mounted, a folder moved) survives a publish that rebases and checks.
 *    `git worktree prune`, which every one of them ran, dropped it.
 * 2. A record the admin left behind (its directory under the system
 *    temporary directory, named astroadmin-view-/-rebase-/-check-, gone) is
 *    removed; a record of ours whose directory still exists (another
 *    process's check in progress) is not. No directory is deleted, however
 *    old and whatever its name, in any place the admin makes them (the
 *    temporary directory, the user's cache directory, the git directory):
 *    a sweep of those by name and age deleted a person's drafts, in this
 *    repository's worktrees and another's.
 * 3. After a publish, none of the admin's worktrees remain registered.
 * 4. Config that only linked worktrees see and that git cannot read (an
 *    includeIf on the git directory naming a broken file) refuses the
 *    publish before anything is committed: the view exists, so whether a
 *    filter is in use could not be answered, and that is not a yes.
 *
 * pushIfAstroAccepts with a trivial check, against a local bare remote
 * (git.allowLocalRemote). ~3 s.
 *
 *   bun tests/publish-worktrees.test.js
 */

import assert from 'assert';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createChecker } from './helpers/check.js';

const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-publish-worktrees-')));
const cleanEnv = () => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_') && key !== 'GIT_CONFIG_GLOBAL') delete env[key];
  return env;
};
const git = (cwd, ...args) => execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf-8', env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const writeFile = (root, relativePath, content) => {
  fs.mkdirSync(path.dirname(path.join(root, relativePath)), { recursive: true });
  fs.writeFileSync(path.join(root, relativePath), content);
};

// Not the real home's cache: this test puts old folders in it.
process.env.XDG_CACHE_HOME = path.join(tempRoot, 'cache');
const { createGitClient, pushIfAstroAccepts } = await import('../server/api/publish.js');

const { check, finish } = createChecker();

const remote = path.join(tempRoot, 'remote.git');
const checkout = path.join(tempRoot, 'checkout');
const developer = path.join(tempRoot, 'developer');
const fullConfig = { paths: { projectRoot: checkout }, build: { check: 'test -f a.md' }, doctor: { enabled: false }, git: { allowLocalRemote: true } };
git(tempRoot, 'init', '-q', '--bare', '-b', 'main', remote);
fs.mkdirSync(checkout);
git(checkout, 'init', '-q', '-b', 'main');
git(checkout, 'config', 'user.name', 'Editor');
git(checkout, 'config', 'user.email', 'editor@example.com');
writeFile(checkout, 'a.md', 'a\n');
git(checkout, 'add', '-A');
git(checkout, 'commit', '-qm', 'initial');
git(checkout, 'remote', 'add', 'origin', remote);
git(checkout, 'push', '-q', '-u', 'origin', 'main');
git(tempRoot, 'clone', '-q', remote, developer);
git(developer, 'config', 'user.name', 'Developer');
git(developer, 'config', 'user.email', 'developer@example.com');

/** Folders made in the system's temporary directory. */
const outsideTempRoot = [];
const recordsDir = path.join(checkout, '.git', 'worktrees');
const records = () => (fs.existsSync(recordsDir) ? fs.readdirSync(recordsDir).sort() : []);
const recordPointingAt = (dir) => records().find((id) => fs.readFileSync(path.join(recordsDir, id, 'gitdir'), 'utf-8').trim().startsWith(dir));

/** The developer pushes, so the next publish rebases (a rebase worktree too). */
function developerPushes(name) {
  writeFile(developer, `${name}.md`, `${name}\n`);
  git(developer, 'add', '-A');
  git(developer, 'commit', '-qm', name);
  git(developer, 'pull', '-q', '--rebase');
  git(developer, 'push', '-q');
}
async function publish(file) {
  writeFile(checkout, file, `${file}\n`);
  const client = createGitClient(fullConfig);
  return pushIfAstroAccepts(fullConfig, client, {
    commit: async () => {
      await client.add(['--', file]);
      return client.commit(file, [file]);
    },
  });
}

try {
  console.log('\n🧪 Throwaway worktrees clean up only after themselves\n' + '='.repeat(40));

  // A person's worktree whose directory has gone (git calls it prunable).
  const foreignDir = path.join(tempRoot, 'elsewhere', 'feature');
  git(checkout, 'worktree', 'add', '-q', '--detach', foreignDir, 'HEAD');
  fs.rmSync(path.dirname(foreignDir), { recursive: true, force: true });
  // One the admin left behind (a process that stopped before cleaning up),
  // its directory since swept from the temporary directory.
  const leftover = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'astroadmin-rebase-')));
  git(checkout, 'worktree', 'add', '-q', '--detach', path.join(leftover, 'worktree'), 'HEAD');
  fs.rmSync(leftover, { recursive: true, force: true });
  // One of ours whose directory still exists: another process's, in use.
  const inUse = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'astroadmin-check-')));
  git(checkout, 'worktree', 'add', '-q', '--detach', path.join(inUse, 'worktree'), 'HEAD');

  // Two days old, under the admin's names, in each place it makes worktrees:
  // a branch-attached worktree holding a draft, of this repository and of
  // another, and a plain folder and an empty one.
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const old = [fs.realpathSync(os.tmpdir()), path.join(process.env.XDG_CACHE_HOME, 'astroadmin', 'worktrees'), path.join(checkout, '.git', 'astroadmin', 'worktrees')].flatMap((root, index) => {
    fs.mkdirSync(root, { recursive: true });
    const [ours, theirs, plain, empty] = ['check', 'rebase', 'view', 'check'].map((kind) => fs.mkdtempSync(path.join(root, `astroadmin-${kind}-`)));
    for (const [directory, repository] of [[ours, checkout], [theirs, developer]]) {
      git(repository, 'worktree', 'add', '-q', '-b', `draft-${index}`, path.join(directory, 'worktree'), 'HEAD');
      writeFile(directory, 'worktree/draft.md', 'mine');
    }
    writeFile(plain, 'worktree/draft.md', 'mine');
    for (const directory of [ours, theirs, plain, empty]) fs.utimesSync(directory, twoDaysAgo, twoDaysAgo);
    return [{ directory: ours, isRecorded: true }, { directory: theirs }, { directory: plain }, { directory: empty, isEmpty: true }];
  });
  outsideTempRoot.push(leftover, inUse, ...old.map(({ directory }) => directory));

  await check('control: the records are registered before the publish', async () => {
    assert.ok(recordPointingAt(foreignDir), records().join(', '));
    assert.ok(recordPointingAt(leftover), records().join(', '));
    assert.ok(recordPointingAt(inUse), records().join(', '));
    assert.equal(records().length, 6, records().join(', '));
  });

  developerPushes('developer');
  const before = records();
  const outcome = await publish('edit.md');

  await check('control: the publish rebased, checked and pushed', async () => {
    assert.equal(outcome.pushed, true, JSON.stringify(outcome));
    assert.equal(git(remote, 'show', 'main:edit.md'), 'edit.md');
    assert.equal(git(remote, 'show', 'main:developer.md'), 'developer');
  });

  await check("a person's stale worktree record survives the publish", async () => {
    assert.ok(recordPointingAt(foreignDir), `gone: ${before.join(', ')} -> ${records().join(', ')}`);
  });

  await check("the record of the admin's own leftover worktree is removed", async () => {
    assert.equal(recordPointingAt(leftover), undefined, records().join(', '));
  });

  await check("a worktree of the admin's still on disk is left alone (another process may be using it)", async () => {
    assert.ok(fs.existsSync(path.join(inUse, 'worktree', 'a.md')));
    assert.ok(recordPointingAt(inUse), records().join(', '));
  });

  await check('an old directory is never deleted for its name: a draft in it survives', async () => {
    for (const { directory, isRecorded, isEmpty } of old) {
      assert.ok(fs.existsSync(directory), directory);
      if (!isEmpty) assert.equal(fs.readFileSync(path.join(directory, 'worktree', 'draft.md'), 'utf-8'), 'mine');
      if (isRecorded) assert.ok(recordPointingAt(directory), records().join(', '));
    }
  });

  await check('none of the worktrees the publish added is still registered', async () => {
    const listing = git(checkout, 'worktree', 'list', '--porcelain');
    const ours = listing.split('\n').filter((line) => line.startsWith('worktree ') && /astroadmin-(view|rebase|check)-/.test(line) && ![inUse, ...old.map(({ directory }) => directory)].some((directory) => line.includes(path.basename(directory))));
    assert.deepEqual(ours, []);
    assert.equal(records().length, 5, records().join(', '));
  });
  for (const { directory, isRecorded } of old) if (isRecorded) git(checkout, 'worktree', 'remove', '--force', path.join(directory, 'worktree'));
  git(checkout, 'worktree', 'remove', '--force', path.join(inUse, 'worktree'));
  fs.rmSync(inUse, { recursive: true, force: true });

  // Config only linked worktrees see, which git cannot read.
  const brokenInclude = path.join(tempRoot, 'worktree-only.config');
  writeFile(tempRoot, 'worktree-only.config', '[broken\n');
  git(checkout, 'config', 'includeIf.gitdir:**/worktrees/**.path', brokenInclude);
  await check("control: the checkout itself reads its config (only linked worktrees see the broken file)", async () => {
    assert.equal(git(checkout, 'config', 'user.name'), 'Editor');
  });
  await check('config only linked worktrees see and git cannot read refuses the publish before anything is committed', async () => {
    developerPushes('developer-2');
    const headBefore = git(checkout, 'rev-parse', 'HEAD');
    const remoteBefore = git(remote, 'rev-parse', 'main');
    let outcome2 = null;
    let thrown = null;
    try {
      outcome2 = await publish('refused.md');
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown || outcome2?.blocked, `refused: ${JSON.stringify(outcome2)}`);
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), headBefore, 'nothing committed');
    assert.equal(git(remote, 'rev-parse', 'main'), remoteBefore, 'nothing pushed');
    assert.deepEqual(records(), [recordPointingAt(foreignDir)], `no worktree of ours left: ${records().join(', ')}`);
  });
  git(checkout, 'config', '--unset', 'includeIf.gitdir:**/worktrees/**.path');

} catch (error) {
  await check('the file ran to its end', () => { throw error; });
} finally {
  for (const directory of [tempRoot, ...outsideTempRoot]) fs.rmSync(directory, { recursive: true, force: true });
}
finish();
