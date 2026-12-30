/**
 * A photo's location never reaches the site's repository (#105), over HTTP
 * through the real createServer() app: an upload is cleaned before it is
 * stored, and Publish and the commit route clean media that arrived some
 * other way, before they stage it. What the parser removes from each format
 * is media-metadata.test.js; its fixtures (invented coordinates) are used here.
 *
 * What was pushed is read from the bare remote, not from the checkout.
 *
 * Also: the copy a stopped server left half written is deleted, never
 * committed, and nobody else's file is, whatever its name; and a commit about
 * to be pushed that holds an earlier version with a location is named in a
 * warning, not rewritten. What the upstream is known to have is what the
 * rebase goes by (a URL remote, another remote, an empty one, an upstream rewound).
 *
 *   bun tests/media-location.test.js
 */

import assert from 'assert';
import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import fsPromises from 'fs/promises';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { createChecker } from './helpers/check.js';

const astroadminRoot = path.resolve(import.meta.dir, '..');
const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-media-location-')));
const remoteDir = path.join(tempRoot, 'remote.git');
const repoRoot = path.join(tempRoot, 'checkout');
const projectRoot = path.join(repoRoot, 'site-a');
const uploads = path.join(projectRoot, 'public/images');

process.env.ASTROADMIN_PROJECT_ROOT = projectRoot;
process.env.GIT_ENABLED = 'true';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin';
delete process.env.ADMIN_PASSWORD_HASH;
delete process.env.ASTROADMIN_CONTENT_STORE;

const fixture = (name) => fs.readFileSync(path.join(astroadminRoot, 'tests/fixtures/location', name));
const PHOTO = fixture('apple.jpg');
const PRIVATE_TEXT = ['Inventedville', '12 Invented Street', 'SERIAL-55501', 'Invented Owner'];
const holdsPrivateText = (bytes) => PRIVATE_TEXT.some((text) => bytes.includes(text));
// A location that cannot be removed: XMP that is not well formed.
const packet = Buffer.from('http://ns.adobe.com/xap/1.0/\0<a exif:GPSLatitude="12,20.740680S" <b>');
const plainJpeg = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#336699' } }).jpeg().toBuffer();
const STUCK_PHOTO = Buffer.concat([
  plainJpeg.subarray(0, 2), Buffer.from([0xff, 0xe1, 0, packet.length + 2]), packet, plainJpeg.subarray(2),
]);

const git = (cwd, ...args) => execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf-8' }).trim();
function writeFile(root, relativePath, content) {
  const fullPath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
}

fs.mkdirSync(projectRoot, { recursive: true });
fs.symlinkSync(path.join(astroadminRoot, 'node_modules'), path.join(projectRoot, 'node_modules'), 'dir');
writeFile(projectRoot, '.gitignore', 'node_modules\n');
writeFile(projectRoot, 'package.json', JSON.stringify({ type: 'module' }));
// `images` is changed between requests, below.
writeFile(projectRoot, 'astroadmin.config.js', `export default {
  git: { enabled: true, paths: ['src/content/', 'public/images/'], allowLocalRemote: true },
  build: { check: 'true' },
  images: { get stripLocation() { return globalThis.stripLocationInTest; } },
};
`);
writeFile(projectRoot, 'src/content.config.ts', `import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';
export const collections = {
  pages: defineCollection({ loader: glob({ pattern: '**/*.md', base: './src/content/pages' }), schema: z.object({ title: z.string() }) }),
};
`);
writeFile(projectRoot, 'src/content/pages/home.md', '---\ntitle: Home\n---\n');
writeFile(projectRoot, 'public/images/published-before.jpg', PHOTO);
writeFile(projectRoot, 'other/outside-the-paths.jpg', 'x');
git(tempRoot, 'init', '-q', '--bare', '-b', 'main', remoteDir);
git(repoRoot, 'init', '-q', '-b', 'main');
git(repoRoot, 'config', 'user.name', 'Editor');
git(repoRoot, 'config', 'user.email', 'editor@example.com');
git(repoRoot, 'add', '-A');
git(repoRoot, 'commit', '-q', '-m', 'initial');
git(repoRoot, 'remote', 'add', 'origin', remoteDir);
git(repoRoot, 'push', '-q', '-u', 'origin', 'main');

const { createServer } = await import('../server/index.js');
const { app } = await createServer();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const headers = { 'Sec-Fetch-Site': 'same-origin', Origin: base };
async function post(route, payload) {
  const response = await fetch(`${base}${route}`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json(), cookie: response.headers.get('set-cookie') };
}
const login = await post('/api/login', { username: 'admin', password: 'admin' });
assert.equal(login.status, 200, 'login');
headers.cookie = login.cookie.split(';')[0];
async function upload(bytes, filename, query = '') {
  const form = new FormData();
  form.append('image', new Blob([bytes]), filename);
  const response = await fetch(`${base}/api/images${query}`, { method: 'POST', headers, body: form });
  return { status: response.status, body: await response.json() };
}
const publish = () => post('/api/publish', { message: 'Content update' });
/** A file's bytes as pushed. */
const pushed = (relativePath) => execFileSync('/usr/bin/git', ['cat-file', 'blob', `main:site-a/${relativePath}`], { cwd: remoteDir });
/** Whether any object in the remote, reachable or not, holds a photo's private text. */
function remoteHoldsPrivateText({ except = [] } = {}) {
  return git(remoteDir, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)').split('\n')
    .filter((line) => line.endsWith(' blob')).map((line) => line.split(' ')[0])
    .filter((id) => !except.includes(id))
    .some((id) => holdsPrivateText(execFileSync('/usr/bin/git', ['cat-file', 'blob', id], { cwd: remoteDir })));
}
const PUBLISHED_BEFORE = git(repoRoot, 'rev-parse', 'HEAD:site-a/public/images/published-before.jpg');

const historyWarning = (file) => ({
  file,
  code: 'location-in-history',
  message: `An earlier version of ${file}, which records where it was taken, stays in the site's git history.`,
});

const { check, finish } = createChecker();

console.log('\n🧪 photo locations, upload to publish\n' + '='.repeat(40));

await check('an upload is stored without its location, serials and owner, and looks the same', async () => {
  assert.ok(holdsPrivateText(PHOTO), 'positive control');
  for (const [query, folder] of [['', 'public'], ['?for=image-field', 'src/content']]) {
    const { status, body } = await upload(PHOTO, 'Kitchen.JPG', query);
    assert.equal(status, 200, JSON.stringify(body));
    const stored = fs.readFileSync(path.join(projectRoot, folder, body.image.url));
    for (const text of PRIVATE_TEXT) assert.ok(!stored.includes(text), text);
    assert.equal(body.image.size, stored.length);
    const [before, after] = [await sharp(PHOTO).metadata(), await sharp(stored).metadata()];
    assert.equal(after.orientation, 6);
    assert.deepEqual(after.icc, before.icc);
    assert.ok((await sharp(stored).raw().toBuffer()).equals(await sharp(PHOTO).raw().toBuffer()), 'the pixels');
    fs.rmSync(path.join(projectRoot, folder, body.image.url));
  }
});

await check('the other formats go through the same route', async () => {
  for (const [name, secret] of [['apple.png', 'SERIAL-55501'], ['udta.mp4', Buffer.from('ff9d3c0ffff3a787', 'hex')], ['tags.webm', '-12.3456']]) {
    assert.ok(fixture(name).includes(secret), 'positive control');
    const { status, body } = await upload(fixture(name), name);
    assert.equal(status, 200, JSON.stringify(body));
    const stored = path.join(uploads, body.image.filename);
    assert.ok(!fs.readFileSync(stored).includes(secret), name);
    fs.rmSync(stored);
  }
});

await check('a file with nothing to remove, or that cannot be read, is stored byte for byte', async () => {
  for (const bytes of [plainJpeg, Buffer.from('not really a photo')]) {
    const { status, body } = await upload(bytes, 'plain.jpg');
    assert.equal(status, 200, JSON.stringify(body));
    const stored = path.join(uploads, body.image.filename);
    assert.ok(fs.readFileSync(stored).equals(bytes));
    fs.rmSync(stored);
  }
});

await check('an upload whose location cannot be removed is refused, and leaves nothing', async () => {
  const before = fs.readdirSync(uploads);
  const { status, body } = await upload(STUCK_PHOTO, 'stuck.jpg');
  assert.equal(status, 400);
  assert.deepEqual(body, {
    success: false,
    error: 'This photo records where it was taken, and that could not be removed. Export a new copy without the location, then upload that',
  });
  assert.deepEqual(fs.readdirSync(uploads), before);
});

await check('Publish cleans a photo that did not come through the upload route, before staging it', async () => {
  writeFile(projectRoot, 'public/images/copied in/café.JPG', PHOTO);
  const { status, body } = await publish();
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  assert.deepEqual(body.mediaWarnings, []);
  const published = pushed('public/images/copied in/café.JPG');
  assert.ok(!holdsPrivateText(published));
  assert.equal((await sharp(published).metadata()).orientation, 6);
  assert.ok(remoteHoldsPrivateText(), 'positive control: the photo published before is still found');
  assert.ok(!remoteHoldsPrivateText({ except: [PUBLISHED_BEFORE] }), 'nor in any other object');
  assert.equal(git(repoRoot, 'status', '--porcelain'), '', 'nothing left over');
});

await check('a photo already published and not changed is left alone', async () => {
  assert.ok(pushed('public/images/published-before.jpg').equals(PHOTO));
  assert.ok(fs.readFileSync(path.join(uploads, 'published-before.jpg')).equals(PHOTO));
});

await check('a photo in a commit not yet pushed is cleaned in a new commit', async () => {
  // Not PHOTO itself: the upstream already has those very bytes.
  writeFile(projectRoot, 'public/images/committed-by-hand.jpg', Buffer.concat([PHOTO, Buffer.from('by hand')]));
  git(projectRoot, 'add', 'public/images/committed-by-hand.jpg');
  git(projectRoot, 'commit', '-qm', 'by hand');
  const { status, body } = await publish();
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.committed, true);
  assert.ok(!holdsPrivateText(pushed('public/images/committed-by-hand.jpg')));
  assert.deepEqual(body.mediaWarnings, [historyWarning('public/images/committed-by-hand.jpg')]);
  assert.ok(git(remoteDir, 'rev-list', '--objects', 'main').includes(git(repoRoot, 'rev-parse', 'HEAD~1:site-a/public/images/committed-by-hand.jpg')), 'control: it did reach the history');
});

await check('a location in an earlier unpushed commit is warned of, though the file is since deleted', async () => {
  const commitByHand = (message) => {
    git(projectRoot, 'add', '-A', '.');
    git(projectRoot, 'commit', '-qm', message);
  };
  writeFile(projectRoot, 'public/images/café one.jpg', PHOTO.subarray(0, -1)); // bytes no other commit has
  writeFile(projectRoot, 'public/images/fine.jpg', plainJpeg);
  writeFile(repoRoot, 'elsewhere.jpg', Buffer.concat([PHOTO, Buffer.from('elsewhere')]));
  commitByHand('added');
  fs.rmSync(path.join(uploads, 'café one.jpg'));
  commitByHand('deleted');
  const committed = await post('/api/git/commit', { message: 'nothing to commit' });
  assert.ok(!committed.body.committed, JSON.stringify(committed.body));
  writeFile(projectRoot, 'src/content/pages/home.md', '---\ntitle: Edited\n---\n');
  const first = await publish();
  assert.equal(first.body.pushed, true, JSON.stringify(first.body));
  assert.deepEqual(first.body.mediaWarnings, [historyWarning('public/images/café one.jpg')]);
  writeFile(projectRoot, 'src/content/pages/home.md', '---\ntitle: Edited again\n---\n');
  const second = await publish();
  assert.equal(second.body.pushed, true, JSON.stringify(second.body));
  assert.deepEqual(second.body.mediaWarnings, [], 'pushed now: said once');
  fs.rmSync(path.join(repoRoot, 'elsewhere.jpg'));
});

await check('the same with a remote that is a URL, which has no @{upstream}', async () => {
  git(repoRoot, 'config', 'branch.main.remote', remoteDir);
  try {
    writeFile(projectRoot, 'public/images/by-url.jpg', PHOTO.subarray(0, -2));
    git(projectRoot, 'add', 'public/images/by-url.jpg');
    git(projectRoot, 'commit', '-qm', 'by hand');
    git(projectRoot, 'rm', '-q', 'public/images/by-url.jpg');
    const { body } = await publish();
    assert.equal(body.pushed, true, JSON.stringify(body));
    assert.deepEqual(body.mediaWarnings, [historyWarning('public/images/by-url.jpg')]);

    writeFile(projectRoot, 'public/images/by-url-kept.jpg', PHOTO.subarray(0, -3));
    git(projectRoot, 'add', 'public/images/by-url-kept.jpg');
    git(projectRoot, 'commit', '-qm', 'by hand');
    const kept = await publish();
    assert.equal(kept.body.pushed, true, JSON.stringify(kept.body));
    assert.deepEqual(kept.body.mediaWarnings, [historyWarning('public/images/by-url-kept.jpg')]);
    assert.ok(!holdsPrivateText(pushed('public/images/by-url-kept.jpg')), 'the last version is a clean one');
  } finally {
    git(repoRoot, 'config', 'branch.main.remote', 'origin');
    git(repoRoot, 'fetch', '-q', 'origin');
  }
});

await check('what another remote has is not taken for what this one has', async () => {
  // A private preview is published to first, with the cleaning switched off.
  const previewDir = path.join(tempRoot, 'preview.git');
  git(tempRoot, 'clone', '-q', '--bare', remoteDir, previewDir);
  git(repoRoot, 'remote', 'add', 'preview', previewDir);
  git(repoRoot, 'fetch', '-q', 'preview');
  git(repoRoot, 'config', 'branch.main.remote', 'preview');
  globalThis.stripLocationInTest = false;
  try {
    writeFile(projectRoot, 'public/images/previewed.jpg', PHOTO.subarray(0, -4));
    const preview = await publish();
    assert.equal(preview.body.pushed, true, JSON.stringify(preview.body));
    assert.ok(git(previewDir, 'ls-tree', '-r', '--name-only', 'main').includes('previewed.jpg'), 'control: the preview has it');
    assert.ok(!git(remoteDir, 'ls-tree', '-r', '--name-only', 'main').includes('previewed.jpg'), 'control: the site does not');
  } finally {
    globalThis.stripLocationInTest = undefined;
    git(repoRoot, 'config', 'branch.main.remote', 'origin');
  }
  const { body } = await publish();
  assert.equal(body.pushed, true, JSON.stringify(body));
  assert.ok(!holdsPrivateText(pushed('public/images/previewed.jpg')));
  assert.deepEqual(body.mediaWarnings, [historyWarning('public/images/previewed.jpg')]);
});

await check('a published photo the upstream was rewound past is not rewritten: the edit still publishes', async () => {
  const rewoundTo = git(remoteDir, 'rev-parse', 'main');
  globalThis.stripLocationInTest = false;
  writeFile(projectRoot, 'public/images/rewound.jpg', PHOTO.subarray(0, -5));
  const added = await publish();
  globalThis.stripLocationInTest = undefined;
  assert.equal(added.body.pushed, true, JSON.stringify(added.body));
  git(remoteDir, 'update-ref', 'refs/heads/main', rewoundTo);
  git(repoRoot, 'fetch', '-q', 'origin'); // so the tracking ref is behind too
  writeFile(projectRoot, 'src/content/pages/home.md', '---\ntitle: After the rewind\n---\n');
  const { status, body } = await publish();
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  assert.deepEqual(body.mediaWarnings, []);
  assert.match(pushed('src/content/pages/home.md').toString(), /After the rewind/);
  assert.ok(!git(remoteDir, 'ls-tree', '-r', '--name-only', 'main').includes('rewound.jpg'), 'and what was dropped stays dropped');
});

await check('the first push to an empty remote checks every photo, committed or not', async () => {
  // By its name too: what "origin" had before is not what the new one has.
  const emptyDir = path.join(tempRoot, 'empty.git');
  git(tempRoot, 'init', '-q', '--bare', '-b', 'main', emptyDir);
  assert.ok(holdsPrivateText(fs.readFileSync(path.join(uploads, 'published-before.jpg'))), 'control');
  const headBefore = git(repoRoot, 'rev-parse', 'HEAD');
  git(repoRoot, 'remote', 'set-url', 'origin', emptyDir);
  try {
    writeFile(projectRoot, 'src/content/pages/home.md', '---\ntitle: First\n---\n');
    const { body } = await publish();
    assert.equal(body.pushed, true, JSON.stringify(body));
    const sent = execFileSync('/usr/bin/git', ['cat-file', 'blob', 'main:site-a/public/images/published-before.jpg'], { cwd: emptyDir });
    assert.ok(!holdsPrivateText(sent), 'what is on the new remote is clean');
    assert.ok(body.mediaWarnings.some(({ file, code }) => file === 'public/images/published-before.jpg' && code === 'location-in-history'), JSON.stringify(body.mediaWarnings));
  } finally {
    git(repoRoot, 'reset', '-q', '--hard', headBefore);
    git(repoRoot, 'remote', 'set-url', 'origin', remoteDir);
    git(repoRoot, 'fetch', '-q', 'origin');
  }
});

await check('an earlier version under a name with a line break is named, and one that cannot be read is said to be', async () => {
  const lineBreak = 'public/images/two\nlines.jpg';
  const commitThenDelete = (name, bytes) => {
    writeFile(projectRoot, name, bytes);
    git(projectRoot, 'add', '--', name);
    git(projectRoot, 'commit', '-qm', 'added');
    git(projectRoot, 'rm', '-q', '--', name);
    git(projectRoot, 'commit', '-qm', 'deleted');
  };
  commitThenDelete(lineBreak, PHOTO.subarray(0, -6));
  assert.deepEqual((await publish()).body.mediaWarnings, [historyWarning(lineBreak)]);
  commitThenDelete('public/images/unreadable.webp', 'not really a photo');
  assert.deepEqual((await publish()).body.mediaWarnings, [{
    file: null,
    code: 'history-not-checked',
    message: "Some earlier versions of photos and videos, in the site's git history, could not be checked for the place they were taken.",
  }]);
  // One in a branch merged here, and deleted there.
  git(projectRoot, 'checkout', '-q', '-b', 'side');
  commitThenDelete('public/images/on a side branch.jpg', PHOTO.subarray(0, -7));
  git(projectRoot, 'checkout', '-q', 'main');
  writeFile(projectRoot, 'src/content/pages/home.md', '---\ntitle: Beside the branch\n---\n');
  git(projectRoot, 'commit', '-qam', 'meanwhile');
  git(projectRoot, 'merge', '-q', '--no-edit', 'side');
  writeFile(projectRoot, 'src/content/pages/home.md', '---\ntitle: Merged\n---\n');
  assert.deepEqual((await post('/api/git/commit', { message: 'Edit' })).body.mediaWarnings, [historyWarning('public/images/on a side branch.jpg')]);
  assert.deepEqual((await publish()).body.mediaWarnings, [historyWarning('public/images/on a side branch.jpg')]);
});

const partialDir = path.join(projectRoot, '.astroadmin/partial');
const partialsIn = (directory) => fs.readdirSync(directory).filter((name) => /[0-9a-f]{8}-/.test(name));

await check("someone's own file is never deleted for its name", async () => {
  const mine = ['.a.jpg.cleaning', '.a.jpg.uploading', '.mine.png.cleaning', '.0b5b0f5c-7c0e-4a57-9b0e-0123456789ab.partial'];
  for (const name of mine) writeFile(projectRoot, `public/images/${name}`, 'mine');
  git(projectRoot, 'add', 'public/images/.a.jpg.cleaning');
  git(projectRoot, 'commit', '-qm', 'mine');
  writeFile(projectRoot, '.astroadmin/partial/notes.txt', 'mine');
  for (const [stripLocation, photo] of [[undefined, 'a.jpg'], [false, 'b.jpg']]) {
    globalThis.stripLocationInTest = stripLocation;
    writeFile(projectRoot, `public/images/${photo}`, PHOTO);
    const { body } = await publish();
    globalThis.stripLocationInTest = undefined;
    assert.equal(body.pushed, true, JSON.stringify(body));
    for (const name of mine) assert.equal(pushed(`public/images/${name}`).toString(), 'mine', name);
    assert.equal(fs.readFileSync(path.join(partialDir, 'notes.txt'), 'utf-8'), 'mine');
  }
  assert.ok(!holdsPrivateText(pushed('public/images/a.jpg')) && holdsPrivateText(pushed('public/images/b.jpg')), 'control: one was cleaned');
  fs.rmSync(path.join(partialDir, 'notes.txt'));
});

await check('a server killed while writing a photo leaves nothing for a build, and nothing that is committed', async () => {
  // Killed at the rename into place; `otherFilesystem`: at the one from the copy beside it.
  const killedWriting = (filename, otherFilesystem) => spawnSync(process.execPath, ['-e', `
    const { default: fs } = await import('fs/promises');
    const { installFile } = await import(${JSON.stringify(path.join(astroadminRoot, 'server/utils/partial-files.js'))});
    let renames = 0;
    fs.rename = async () => {
      if (${otherFilesystem} && ++renames === 1) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      process.kill(process.pid, 'SIGKILL');
      await new Promise(() => {});
    };
    await installFile(${JSON.stringify(projectRoot)}, ${JSON.stringify(path.join(uploads, filename))}, (partialPath) => fs.writeFile(partialPath, 'half a photo'));`]).signal;
  const before = fs.readdirSync(uploads);
  assert.equal(killedWriting('killed.jpg', false), 'SIGKILL');
  assert.deepEqual(fs.readdirSync(uploads), before, 'nothing in the folder that is built and deployed');
  assert.equal(partialsIn(partialDir).length, 1, 'control: it was being written');
  assert.equal(killedWriting('killed.jpg', true), 'SIGKILL');
  const [beside, ...others] = fs.readdirSync(uploads).filter((name) => !before.includes(name));
  assert.match(beside, /^\.[0-9a-f-]{36}\.partial$/, 'control: the copy beside it, where no other place will do');
  assert.deepEqual(others, []);
  assert.equal(git(repoRoot, 'status', '--porcelain'), `?? site-a/public/images/${beside}`, 'git ignores the rest');

  writeFile(projectRoot, 'src/content/pages/home.md', '---\ntitle: After the crash\n---\n');
  const { body } = await publish();
  assert.equal(body.pushed, true, JSON.stringify(body));
  assert.deepEqual(partialsIn(partialDir), []);
  assert.deepEqual(fs.readdirSync(uploads), before);
  assert.ok(!git(remoteDir, 'log', '--name-only', '--format=', 'main').includes(beside), 'never committed');
});

await check('an upload to a folder on another filesystem is stored whole', async () => {
  const { rename } = fsPromises;
  let refused = 0;
  fsPromises.rename = async (from, to) => {
    if (path.dirname(from) !== path.dirname(to)) {
      refused++;
      throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
    }
    return rename(from, to);
  };
  try {
    const { status, body } = await upload(plainJpeg, 'mounted.jpg');
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(refused, 1, 'control');
    const stored = path.join(uploads, body.image.filename);
    assert.ok(fs.readFileSync(stored).equals(plainJpeg));
    fs.rmSync(stored);
    assert.deepEqual([...partialsIn(partialDir), ...git(repoRoot, 'status', '--porcelain')], []);
  } finally {
    fsPromises.rename = rename;
  }
});

await check('a site root that cannot be written to, or a linked staging folder, does not stop an upload or a publish', async () => {
  const outside = path.join(tempRoot, 'outside');
  fs.mkdirSync(outside);
  const cases = {
    'read-only': () => fs.chmodSync(projectRoot, 0o555),
    linked: () => { fs.mkdirSync(path.dirname(partialDir)); fs.symlinkSync(outside, partialDir); },
    'linked above': () => fs.symlinkSync(outside, path.dirname(partialDir)),
  };
  for (const [name, arrange] of Object.entries(cases)) {
    fs.rmSync(path.dirname(partialDir), { recursive: true, force: true });
    arrange();
    const partialsBefore = partialsIn(uploads);
    try {
      const { status, body } = await upload(PHOTO, `${name}.jpg`);
      assert.equal(status, 200, `${name}: ${JSON.stringify(body)}`);
      const stored = path.join(uploads, body.image.filename);
      assert.ok(!holdsPrivateText(fs.readFileSync(stored)));
      fs.rmSync(stored);
      const copied = `public/images/copied-${name.replace(' ', '-')}.jpg`;
      writeFile(projectRoot, copied, Buffer.concat([PHOTO, Buffer.from(name)]));
      const published = await publish();
      assert.equal(published.body.pushed, true, JSON.stringify(published.body));
      assert.deepEqual(published.body.mediaWarnings, []);
      assert.ok(!holdsPrivateText(pushed(copied)));
      assert.deepEqual(partialsIn(uploads), partialsBefore, 'no copy left beside it');
      assert.deepEqual(fs.readdirSync(outside), [], 'nothing through the link');
    } finally {
      fs.chmodSync(projectRoot, 0o755);
      fs.rmSync(path.dirname(partialDir), { recursive: true, force: true });
    }
  }
});

await check('a TIFF with a location, and a photo we cannot read, are published with a warning', async () => {
  const packetLength = Buffer.alloc(4);
  const xmp = Buffer.from('<x photoshop:City="Inventedville"/>');
  packetLength.writeUInt32LE(xmp.length);
  const tiff = Buffer.concat([
    Buffer.from('49492a0008000000' + '0100' + 'bc020100', 'hex'), packetLength, Buffer.from('1a00000000000000', 'hex'), xmp,
  ]);
  writeFile(projectRoot, 'public/images/scan.TIFF', tiff);
  writeFile(projectRoot, 'public/images/plain.tif', await sharp(plainJpeg).tiff().toBuffer());
  writeFile(projectRoot, 'public/images/broken.webp', 'not really a photo');
  const { status, body } = await publish();
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.mediaWarnings.map(({ file, code }) => [file, code]).sort(), [
    ['public/images/broken.webp', 'not-checked'], ['public/images/scan.TIFF', 'location-not-removed'],
  ]);
  assert.ok(pushed('public/images/scan.TIFF').equals(tiff));
});

await check('one that cannot be cleaned is published, with a warning naming it', async () => {
  writeFile(projectRoot, 'public/images/stuck.jpg', STUCK_PHOTO);
  const { status, body } = await publish();
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.pushed, true);
  assert.deepEqual(body.mediaWarnings, [{
    file: 'public/images/stuck.jpg',
    code: 'location-not-removed',
    message: 'public/images/stuck.jpg still records where it was taken, and that could not be removed.',
  }]);
  assert.ok(!JSON.stringify(body).includes(tempRoot), 'no server path');
  assert.ok(pushed('public/images/stuck.jpg').equals(STUCK_PHOTO), 'published as it was');
});

await check('the commit route cleans too; a link and a file outside the git paths are not touched', async () => {
  const outside = path.join(tempRoot, 'outside.jpg');
  fs.writeFileSync(outside, PHOTO);
  fs.symlinkSync(outside, path.join(uploads, 'link.jpg'));
  writeFile(projectRoot, 'other/outside-the-paths.jpg', PHOTO);
  writeFile(projectRoot, 'public/images/for-commit.jpg', PHOTO);
  writeFile(projectRoot, 'public/images/stuck-in-commit.jpg', STUCK_PHOTO);
  const { status, body } = await post('/api/git/commit', { message: 'Content commit' });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.mediaWarnings.map(({ file, code }) => [file, code]), [['public/images/stuck-in-commit.jpg', 'location-not-removed']]);
  assert.ok(!holdsPrivateText(execFileSync('/usr/bin/git', ['cat-file', 'blob', 'HEAD:site-a/public/images/for-commit.jpg'], { cwd: repoRoot })));
  assert.ok(fs.readFileSync(outside).equals(PHOTO));
  assert.ok(fs.readFileSync(path.join(projectRoot, 'other/outside-the-paths.jpg')).equals(PHOTO));
});

await check('images.stripLocation: false keeps everything, at upload and at publish', async () => {
  globalThis.stripLocationInTest = false;
  try {
    const { status, body } = await upload(PHOTO, 'keep.jpg');
    assert.equal(status, 200, JSON.stringify(body));
    writeFile(projectRoot, 'public/images/keep-too.jpg', PHOTO);
    const published = await publish();
    assert.equal(published.status, 200, JSON.stringify(published.body));
    assert.ok(pushed(`public/images/${body.image.filename}`).equals(PHOTO));
    assert.ok(pushed('public/images/keep-too.jpg').equals(PHOTO));
  } finally {
    globalThis.stripLocationInTest = undefined;
  }
});

server.close();
fs.rmSync(tempRoot, { recursive: true, force: true });
finish();
process.exit();
