/**
 * What the commit route and Publish answer about the commit itself, over HTTP
 * through the real createServer() app:
 *
 * - The counts (`commit.summary`: changes, insertions, deletions) are the
 *   commit's own, read from git, on both routes and every time (#102).
 *   simple-git's parser of `git commit` output keeps a global regex between
 *   calls, so every other commit reported 0 deletions. Covers three commits
 *   in a row on each route, deletions only, a binary file, a rename, and the
 *   repository's first commit (no parent).
 * - The commit route with autoPush and nothing to commit says so (400), even
 *   when the branch's remote pushes elsewhere than it fetches from; with
 *   something to commit, and on Publish, that remote is still refused (409)
 *   before anything is committed (#98).
 *
 * The publish check is a trivial command; the remote is a local bare
 * repository (git.allowLocalRemote). ~4 s.
 *
 *   bun tests/git-commit-route.test.js
 */

import assert from 'assert';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const astroadminRoot = path.resolve(import.meta.dir, '..');
const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-git-commit-route-')));
const projectRoot = path.join(tempRoot, 'site');
const remoteDir = path.join(tempRoot, 'remote.git');
const otherRemoteDir = path.join(tempRoot, 'other-remote.git');

process.env.ASTROADMIN_PROJECT_ROOT = projectRoot;
process.env.GIT_ENABLED = 'true';
process.env.GIT_AUTO_PUSH = 'true';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin';
delete process.env.ADMIN_PASSWORD_HASH;
delete process.env.ASTROADMIN_CONTENT_STORE;

const git = (cwd, ...args) => execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf-8' }).trim();
function writeFile(relativePath, content) {
  const fullPath = path.join(projectRoot, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
}
const HOME = 'src/content/pages/home.md';
const page = (title) => `---\ntitle: ${title}\n---\nOne.\nTwo.\nThree.\n`;

fs.mkdirSync(projectRoot);
fs.symlinkSync(path.join(astroadminRoot, 'node_modules'), path.join(projectRoot, 'node_modules'), 'dir');
writeFile('.gitignore', 'node_modules\n');
writeFile('package.json', JSON.stringify({ type: 'module' }));
writeFile('astroadmin.config.js',
  "export default { git: { enabled: true, paths: ['src/content/'], allowLocalRemote: true }, build: { check: 'true' } };\n");
writeFile('src/content.config.ts', `import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';
export const collections = {
  pages: defineCollection({ loader: glob({ pattern: '**/*.md', base: './src/content/pages' }), schema: z.object({ title: z.string() }) }),
};
`);
writeFile(HOME, page('Home'));
git(tempRoot, 'init', '-q', '--bare', '-b', 'main', remoteDir);
git(tempRoot, 'init', '-q', '--bare', '-b', 'main', otherRemoteDir);
// No commit yet: the first is made through the route.
git(projectRoot, 'init', '-q', '-b', 'main');
git(projectRoot, 'config', 'user.name', 'Editor');
git(projectRoot, 'config', 'user.email', 'editor@example.com');

const { createServer } = await import('../server/index.js');
const { app } = await createServer();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const sameOrigin = { 'Sec-Fetch-Site': 'same-origin', Origin: base };
const login = await fetch(`${base}/api/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...sameOrigin },
  body: JSON.stringify({ username: 'admin', password: 'admin' }),
});
assert.equal(login.status, 200, 'login');
const cookie = login.headers.get('set-cookie').split(';')[0];
async function post(route, payload) {
  const response = await fetch(`${base}${route}`, {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/json', ...sameOrigin },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}
const commit = () => post('/api/git/commit', { message: 'Content commit' });
const publish = () => post('/api/publish', { message: 'Content update' });
const head = () => git(projectRoot, 'rev-parse', 'HEAD');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`✅ ${name}`);
  } catch (error) {
    failed++;
    console.error(`❌ ${name}\n   ${error.stack || error.message}`);
  }
}
/** Send, expect a commit was made, and return its counts. */
async function summaryOf(send) {
  const { status, body } = await send();
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.commit.hash.length >= 7 && head().startsWith(body.commit.hash), true, 'the commit reported is HEAD');
  return body.commit.summary;
}

try {
  console.log('\n🧪 The commit and publish routes: counts, and nothing to commit\n' + '='.repeat(40));

  await check("the repository's first commit (no parent) is counted", async () => {
    assert.deepEqual(await summaryOf(commit), { changes: 1, insertions: 6, deletions: 0 });
    assert.throws(() => git(projectRoot, 'rev-parse', '--verify', '--quiet', 'HEAD^'), 'control: it has no parent');
  });

  git(projectRoot, 'add', '-A');
  git(projectRoot, 'commit', '-qm', 'the rest of the site');
  git(projectRoot, 'remote', 'add', 'origin', remoteDir);
  git(projectRoot, 'push', '-q', '-u', 'origin', 'main');

  for (const [route, send] of [['the commit route', commit], ['publish', publish]]) {
    await check(`${route}: three commits in a row, each one line for another, report equal counts (#102)`, async () => {
      const summaries = [];
      writeFile(HOME, page('Before'));
      git(projectRoot, 'commit', '-qam', 'set up');
      for (const number of [1, 2, 3]) {
        writeFile(HOME, page(`Home (${route} ${number})`));
        summaries.push(await summaryOf(send));
        assert.match(git(projectRoot, 'show', '--shortstat', '--format=', 'HEAD'), /^1 file changed, 1 insertion\(\+\), 1 deletion\(-\)$/, 'control');
      }
      assert.deepEqual(summaries, Array(3).fill({ changes: 1, insertions: 1, deletions: 1 }));
    });
    await check(`${route}: lines only removed, a binary file, and a rename are counted`, async () => {
      writeFile(HOME, page('Short').replace('Two.\nThree.\n', ''));
      git(projectRoot, 'commit', '-qam', 'set up');
      writeFile(HOME, page('Short').replace('One.\nTwo.\nThree.\n', ''));
      assert.deepEqual(await summaryOf(send), { changes: 1, insertions: 0, deletions: 1 }, 'removed lines');
      const picture = `src/content/pages/${route.replaceAll(' ', '-')}.png`;
      writeFile(picture, Buffer.from([0x89, 0x50, 0, 1, 2, 10, 3, 0]));
      assert.deepEqual(await summaryOf(send), { changes: 1, insertions: 0, deletions: 0 }, 'a binary file');
      fs.renameSync(path.join(projectRoot, picture), path.join(projectRoot, `${picture}.renamed.png`));
      assert.deepEqual(await summaryOf(send), { changes: 1, insertions: 0, deletions: 0 }, 'a rename, as git commit counts it');
    });
  }

  await check('control: nothing to commit is a 400 with an ordinary remote', async () => {
    const { status, body } = await commit();
    assert.equal(status, 400, JSON.stringify(body));
    assert.equal(body.error, 'No configured git changes to commit');
  });

  // `git status` leaves new files out under this; the route must not.
  git(projectRoot, 'config', 'status.showUntrackedFiles', 'no');
  git(projectRoot, 'config', 'remote.origin.pushurl', otherRemoteDir);
  const headBefore = head();
  await check('nothing to commit is the answer even when the remote pushes elsewhere (#98)', async () => {
    const { status, body } = await commit();
    assert.equal(status, 400, JSON.stringify(body));
    assert.equal(body.error, 'No configured git changes to commit');
  });
  await check('publish with nothing to commit still refuses that remote', async () => {
    const { status, body } = await publish();
    assert.equal(status, 409, JSON.stringify(body));
    assert.match(body.message, /different place than it fetches/);
  });
  await check('a change outside the git paths is still nothing to commit', async () => {
    writeFile('package.json', JSON.stringify({ type: 'module', private: true }));
    assert.equal((await commit()).status, 400);
  });
  for (const [what, change] of [
    ['an edit', () => writeFile(HOME, page('Edited'))],
    ['a new file in a new folder', () => writeFile('src/content/pages/new/entry.md', page('New'))],
    ['a deletion', () => fs.rmSync(path.join(projectRoot, HOME))],
    ['a staged edit', () => { writeFile(HOME, page('Staged')); git(projectRoot, 'add', HOME); }],
  ]) {
    await check(`with ${what} to commit, the commit route refuses that remote before committing`, async () => {
      change();
      const { status, body } = await commit();
      assert.equal(status, 409, JSON.stringify(body));
      assert.match(body.message, /different place than it fetches/);
      assert.equal(body.committed, false);
      assert.equal(head(), headBefore, 'nothing committed');
      git(projectRoot, 'reset', '-q');
      git(projectRoot, 'checkout', '--', 'src/content');
      fs.rmSync(path.join(projectRoot, 'src/content/pages/new'), { recursive: true, force: true });
    });
  }
} finally {
  server.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
