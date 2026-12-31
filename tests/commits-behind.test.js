/**
 * How far the editor is behind its repository (#51): GET /api/git/behind over
 * HTTP, the count beneath it, and the notice's words.
 *
 * The check must leave git as it found it: no ref, FETCH_HEAD or file changes,
 * since a publish reads them to choose what to rebase. What it asks the
 * remote is counted by a `git` wrapper first on the PATH.
 *
 *   bun tests/commits-behind.test.js
 */

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChecker } from './helpers/check.js';

const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-behind-')));
const at = (...parts) => path.join(tempRoot, ...parts);
const repoRoot = at('checkout');
const projectRoot = at('checkout/site-a');
const gitLog = at('git.log');
Object.assign(process.env, { ASTROADMIN_PROJECT_ROOT: projectRoot, GIT_ENABLED: 'true', ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'admin' });
delete process.env.ADMIN_PASSWORD_HASH;
delete process.env.ASTROADMIN_CONTENT_STORE;

const REAL_GIT = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
fs.mkdirSync(at('bin'));
fs.writeFileSync(at('bin/git'), `#!/bin/sh\necho "$*" >> '${gitLog}'\nexec '${REAL_GIT}' "$@"\n`, { mode: 0o755 });
process.env.PATH = `${at('bin')}:${process.env.PATH}`;

const git = (cwd, ...args) => execFileSync(REAL_GIT, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, encoding: 'utf8' }).trim();
function write(root, relativePath, content) {
  fs.mkdirSync(path.dirname(path.join(root, relativePath)), { recursive: true });
  fs.writeFileSync(path.join(root, relativePath), content);
}
write(projectRoot, 'package.json', '{"type":"module"}');
write(projectRoot, 'astroadmin.config.js', "export default { git: { enabled: true, paths: ['src/content/'], allowLocalRemote: true } };\n");
write(projectRoot, 'src/content/pages/home.md', '---\ntitle: Home\n---\n');
git(tempRoot, 'init', '-q', '--bare', '-b', 'main', at('remote.git'));
git(repoRoot, 'init', '-q', '-b', 'main');
git(repoRoot, 'add', '-A');
git(repoRoot, 'commit', '-qm', 'initial');
git(repoRoot, 'remote', 'add', 'origin', at('remote.git'));
git(repoRoot, 'push', '-qu', 'origin', 'main');
git(tempRoot, 'clone', '-q', at('remote.git'), at('someone'));
let pushes = 0;
function someonePushes(file) {
  write(at('someone'), file, `${pushes += 1}\n`);
  git(at('someone'), 'add', '-A');
  git(at('someone'), 'commit', '-qm', `change ${pushes}`);
  git(at('someone'), 'push', '-q');
}
/** What a publish goes by: every ref, FETCH_HEAD, HEAD and the working tree. */
const gitState = () => JSON.stringify([
  git(repoRoot, 'for-each-ref'), git(repoRoot, 'rev-parse', 'HEAD'), git(repoRoot, 'status', '--porcelain'),
  fs.existsSync(path.join(repoRoot, '.git/FETCH_HEAD')),
]);
const timesAsked = () => (fs.existsSync(gitLog) ? fs.readFileSync(gitLog, 'utf8') : '').split('\n').filter((line) => / ls-remote /.test(line)).length;

const { check, finish } = createChecker();
const { countCommitsBehind, CHECK_EVERY_MS } = await import('../server/utils/upstream-behind.js');
const { behindText } = await import('../ui/behind-notice.js');
const upstream = { remote: 'origin', ref: 'refs/heads/main' };
let clock = 0;
const count = (overrides = {}) => countCommitsBehind(projectRoot, { ...upstream, ...overrides }, { allowLocalRemote: true, now: () => clock });

const { createServer } = await import('../server/index.js');
const { app } = await createServer();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

try {
  await check('commits to the site are counted, those to the rest of the repository are not, and git is left as it was', async () => {
    assert.equal(await count(), 0, 'control: up to date');
    someonePushes('site-a/src/content/pages/home.md');
    someonePushes('site-a/src/layout.astro');
    someonePushes('other/readme.md');
    const before = gitState();
    clock += CHECK_EVERY_MS;
    assert.equal(await count(), 2);
    assert.equal(gitState(), before);
  });

  await check('the remote is asked once in 15 minutes, by any number of requests', async () => {
    clock += CHECK_EVERY_MS;
    const before = timesAsked();
    await Promise.all([count(), count(), count()]);
    clock += CHECK_EVERY_MS - 1;
    await count();
    assert.equal(timesAsked(), before + 1);
    clock += 1;
    await count();
    assert.equal(timesAsked(), before + 2, 'control: then it is asked again');
  });

  await check('the count is 0 as soon as the commits are here, without asking again', async () => {
    const before = timesAsked();
    git(repoRoot, 'pull', '-q', '--ff-only');
    assert.equal(await count(), 0);
    assert.equal(timesAsked(), before);
  });

  await check('a remote that cannot be asked, or has no such branch, is "not known", and is not asked on every request', async () => {
    const errors = [];
    const consoleError = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      const before = timesAsked();
      assert.equal(await count({ remote: at('missing.git') }), null);
      assert.equal(await count({ remote: at('missing.git') }), null);
      assert.equal(timesAsked(), before + 1);
      assert.equal(errors.length, 1);
      assert.ok(!errors[0].includes('ls-remote'), `the command line can hold a token in a URL: ${errors[0]}`);
      assert.match(errors[0], /does not appear to be a git repository|not found|does not exist/, 'control: it says why');
      assert.equal(await count({ ref: 'refs/heads/none' }), null);
    } finally {
      console.error = consoleError;
    }
  });

  await check('GET /api/git/behind needs a session, and answers with the number only', async () => {
    assert.equal((await fetch(`${base}/api/git/behind`)).status, 401);
    const login = await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    const headers = { cookie: login.headers.get('set-cookie').split(';')[0] };
    const behind = async () => (await fetch(`${base}/api/git/behind`, { headers })).json();
    someonePushes('site-a/src/content/pages/home.md');
    assert.deepEqual(await behind(), { success: true, behind: 1 });
    git(repoRoot, 'checkout', '-q', '--detach');
    assert.deepEqual(await behind(), { success: true, behind: null }, 'no branch, nothing to compare with');
    git(repoRoot, 'checkout', '-q', 'main');
  });

  check('the notice speaks only when the editor is behind', () => {
    assert.equal(behindText(null), null);
    assert.equal(behindText(0), null);
    assert.equal(behindText(1), 'This site has 1 newer change from outside this editor, not shown here yet. Publishing brings it in.');
    assert.match(behindText(3), /3 newer changes .* brings them in/);
  });
} finally {
  server.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
finish();
