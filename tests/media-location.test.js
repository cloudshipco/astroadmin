/**
 * A photo's location never reaches the site's repository (#105), over HTTP
 * through the real createServer() app: an upload is cleaned before it is
 * stored, and Publish and the commit route clean media that arrived some
 * other way, before they stage it. What the parser removes from each format
 * is media-metadata.test.js; its fixtures (invented coordinates) are used here.
 *
 * What was pushed is read from the bare remote, not from the checkout.
 *
 * Also: the hidden copies a stopped server left beside a photo are deleted,
 * never committed; and a commit about to be pushed that holds an earlier
 * version with a location is named in a warning, not rewritten.
 *
 *   bun tests/media-location.test.js
 */

import assert from 'assert';
import { execFileSync } from 'child_process';
import fs from 'fs';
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
// A location that cannot be removed: UTF-16 XMP, which nothing here edits.
const packet = Buffer.concat([
  Buffer.from('http://ns.adobe.com/xap/1.0/\0'),
  Buffer.from('<a exif:GPSLatitude="12,20.740680S"/>', 'utf16le'),
]);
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
  } finally {
    git(repoRoot, 'config', 'branch.main.remote', 'origin');
    git(repoRoot, 'fetch', '-q', 'origin');
  }
});

await check('what a server that stopped half way left beside a photo is deleted, not committed', async () => {
  const leftovers = ['.new.jpg.cleaning', '.new.jpg.uploading', '.kitchen-1700000000000.jpg.uploading', '.gone.webp.cleaning'];
  const stopHere = () => {
    writeFile(projectRoot, 'public/images/new.jpg', PHOTO);
    for (const name of leftovers) writeFile(projectRoot, `public/images/${name}`, PHOTO.subarray(0, 3000));
  };
  // Not ours: another ending, no photo's name, or no leading dot.
  const others = ['.notes.cleaning', 'cleaning.jpg.txt', '.hidden.jpg.bak', 'drop.jpg.uploading'];
  for (const name of others) writeFile(projectRoot, `public/images/${name}`, 'kept');
  stopHere();
  const { status, body } = await publish();
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.mediaWarnings, []);
  assert.ok(!holdsPrivateText(pushed('public/images/new.jpg')));
  const published = git(remoteDir, 'ls-tree', '-r', '--name-only', 'main');
  for (const name of leftovers) {
    assert.ok(!published.includes(name), `${name} was published`);
    assert.ok(!fs.existsSync(path.join(uploads, name)), name);
  }
  for (const name of others) assert.ok(published.includes(`public/images/${name}`), name);

  // With cleaning switched off, and where git ignores them.
  globalThis.stripLocationInTest = false;
  try {
    for (const name of leftovers) writeFile(projectRoot, `public/images/${name}`, 'half');
    writeFile(projectRoot, 'src/content/pages/home.md', '---\ntitle: Switched off\n---\n');
    const switchedOff = await post('/api/git/commit', { message: 'Content commit' });
    assert.equal(switchedOff.status, 200, JSON.stringify(switchedOff.body));
    assert.deepEqual(fs.readdirSync(uploads).filter((name) => leftovers.includes(name)), []);
  } finally {
    globalThis.stripLocationInTest = undefined;
  }
  fs.writeFileSync(path.join(repoRoot, '.git/info/exclude'), '*.cleaning\n');
  stopHere();
  writeFile(projectRoot, 'public/images/new.jpg', Buffer.concat([PHOTO, Buffer.from('again')]));
  const ignored = await publish();
  assert.deepEqual(ignored.body.mediaWarnings, []);
  assert.ok(pushed('public/images/new.jpg').includes('again') && !holdsPrivateText(pushed('public/images/new.jpg')));
  fs.rmSync(path.join(repoRoot, '.git/info/exclude'));
  fs.rmSync(path.join(uploads, '.gone.webp.cleaning'));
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
