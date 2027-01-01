/**
 * HEIC photos, what an iPhone saves by default, refused with a sentence that
 * says what to do (#111), through the real upload route and in
 * `mediaRefusal`, which the editor asks before it uploads (the editor itself:
 * video-picker-browser.test.js). One renamed to .jpg is caught by its `ftyp`
 * brands, and an AVIF, the other still kept in the same container, is not.
 *
 * The HEIC is real: tests/fixtures/location/apple.heic, written by macOS
 * ImageIO like `sips -s format heic in.png --out out.heic` (the same ftyp box:
 * major `heic`, compatible `mif1 MiPr miaf MiHB heic`). The AVIF is made with
 * sharp. The other brand combinations are those two files with their ftyp
 * brands rewritten in place, so they are not any camera's own output.
 *
 *   bun tests/heic-upload.test.js     (<1 s)
 */

import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { createChecker } from './helpers/check.js';
import * as mediaKinds from '../ui/media-kinds.js';

const { check, finish } = createChecker();

const HEIC_SENTENCE = 'This is an iPhone HEIC photo, which most web browsers cannot show: export it as a JPEG and upload that. '
  + 'To take JPEGs from now on, set Settings > Camera > Formats on the iPhone to Most Compatible';
const UNKNOWN_TYPE = 'File type not allowed. Allowed types: .jpg, .jpeg, .png, .gif, .webp, .svg, .avif, .mp4, .webm';

const repoRoot = path.resolve(import.meta.dir, '..');
const testRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-heic-upload-')));
const projectRoot = path.join(testRoot, 'site');
// Its own temporary folder, so the upload folders in it are this file's only.
const temporaryRoot = path.join(testRoot, 'tmp');
fs.mkdirSync(temporaryRoot);
process.env.TMPDIR = temporaryRoot;
process.env.ASTROADMIN_PROJECT_ROOT = projectRoot;
process.env.GIT_ENABLED = 'false';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'admin';
delete process.env.ADMIN_PASSWORD_HASH;
delete process.env.ASTROADMIN_CONTENT_STORE;

function writeProjectFile(relativePath, content) {
  const fullPath = path.join(projectRoot, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
}
writeProjectFile('package.json', JSON.stringify({ type: 'module' }));
fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(projectRoot, 'node_modules'), 'dir');
writeProjectFile('src/content.config.ts', 'export const collections = {};\n');

const solidImage = () => sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 200, g: 40, b: 40 } } });
const JPEG = await solidImage().jpeg().toBuffer();
const PNG = await solidImage().png().toBuffer();
const AVIF = await solidImage().avif().toBuffer();
const HEIC = fs.readFileSync(path.join(repoRoot, 'tests/fixtures/location/apple.heic'));

/** The file with its ftyp brands replaced: the major one, and every compatible one (the last repeated to fill). */
function withBrands(bytes, major, compatible) {
  const copy = Buffer.from(bytes);
  assert.equal(copy.toString('latin1', 4, 8), 'ftyp', 'starts with an ftyp box');
  copy.write(major, 8, 'latin1');
  const boxEnd = copy.readUInt32BE(0);
  for (let offset = 16, index = 0; offset < boxEnd; offset += 4, index++) {
    copy.write(compatible[Math.min(index, compatible.length - 1)], offset, 'latin1');
  }
  return copy;
}

const { createServer } = await import('../server/index.js');
const { app } = await createServer();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const login = await fetch(`${base}/api/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'admin' }),
});
assert.equal(login.status, 200, 'login');
const cookie = login.headers.get('set-cookie').split(';')[0];

async function upload(bytes, filename, query = '') {
  const form = new FormData();
  form.append('image', new Blob([bytes]), filename);
  const response = await fetch(`${base}/api/images${query}`, { method: 'POST', headers: { cookie }, body: form });
  return { status: response.status, body: await response.json() };
}

/** Every file in the site's image folders. */
function storedImages() {
  return ['public/images', 'src/content/assets/images'].flatMap((folder) => {
    const directory = path.join(projectRoot, folder);
    return fs.existsSync(directory) ? fs.readdirSync(directory).map((name) => `${folder}/${name}`) : [];
  }).sort();
}

const uploadFolders = () => fs.readdirSync(temporaryRoot).filter((name) => name.startsWith('astroadmin-upload-'));

/** Refused with exactly this sentence, and nothing of the file left in the site or the temporary folder. */
async function assertRefused(bytes, filename, sentence, query = '') {
  const before = storedImages();
  const { status, body } = await upload(bytes, filename, query);
  assert.equal(status, 400, `${filename}: ${JSON.stringify(body)}`);
  assert.equal(body.error, sentence, filename);
  assert.deepEqual(storedImages(), before, `${filename} left a file in the site`);
  // The route removes its folder just after it answers.
  const deadline = Date.now() + 2000;
  while (uploadFolders().length > 0 && Date.now() < deadline) await Bun.sleep(10);
  assert.deepEqual(uploadFolders(), [], `${filename} left a temporary folder`);
}

console.log('\n🧪 HEIC uploads\n' + '='.repeat(40));

await check('a JPEG, a PNG and an AVIF upload (control)', async () => {
  for (const [bytes, name] of [[JPEG, 'photo.jpg'], [PNG, 'photo.png'], [AVIF, 'photo.avif']]) {
    const { status, body } = await upload(bytes, name);
    assert.equal(status, 200, `${name}: ${JSON.stringify(body)}`);
    assert.ok(storedImages().includes(`public/images/${body.image.filename}`), `${name} is in public/images`);
  }
});

await check('a .heic, .HEIC or .heif is refused with what to do, whatever the field', async () => {
  for (const name of ['IMG_0001.heic', 'IMG_0002.HEIC', 'IMG_0003.heif']) {
    for (const query of ['', '?kind=image', '?kind=video', '?for=image-field']) {
      await assertRefused(HEIC, name, HEIC_SENTENCE, query);
    }
  }
});

await check('any other unknown type keeps the general message (control)', async () => {
  for (const name of ['notes.txt', 'clip.mov', 'heic', 'photo.heic.txt']) {
    await assertRefused(Buffer.from('hello'), name, UNKNOWN_TYPE);
  }
});

await check('a HEIC renamed to an image extension is refused by its content', async () => {
  for (const name of ['IMG_0001.jpg', 'IMG_0001.png', 'IMG_0001.avif']) {
    await assertRefused(HEIC, name, HEIC_SENTENCE);
  }
  await assertRefused(HEIC, 'IMG_0001.jpg', HEIC_SENTENCE, '?for=image-field');
});

await check('every HEVC brand is a HEIC, and so is a general HEIF one that lists no AVIF', async () => {
  for (const major of ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs']) {
    await assertRefused(withBrands(HEIC, major, ['mif1', 'miaf']), `${major}.jpg`, HEIC_SENTENCE);
  }
  for (const major of ['mif1', 'msf1']) {
    await assertRefused(withBrands(HEIC, major, ['miaf', 'heic']), `${major}.jpg`, HEIC_SENTENCE);
  }
});

await check('an AVIF whose major brand is the general HEIF one still uploads', async () => {
  for (const [major, compatible] of [['mif1', ['mif1', 'avif']], ['msf1', ['msf1', 'avis']]]) {
    const { status, body } = await upload(withBrands(AVIF, major, compatible), `${major}.avif`);
    assert.equal(status, 200, `${major}: ${JSON.stringify(body)}`);
  }
});

await check('the editor is given the same sentence, before any size or kind refusal', () => {
  const { HEIC_PHOTO, MAX_IMAGE_SIZE, MAX_VIDEO_SIZE, mediaRefusal } = mediaKinds;
  assert.equal(HEIC_PHOTO, HEIC_SENTENCE);
  for (const name of ['IMG_0001.heic', 'IMG_0002.HEIC', 'IMG_0003.HeIf']) {
    for (const size of [1000, MAX_IMAGE_SIZE + 1, MAX_VIDEO_SIZE + 1]) {
      for (const expectedKind of [undefined, 'image', 'video']) {
        assert.equal(mediaRefusal(name, size, expectedKind), HEIC_SENTENCE, `${name} ${size} ${expectedKind}`);
      }
    }
  }
  // Controls: other names are judged as before.
  assert.equal(mediaRefusal('notes.txt', 1000, 'image'), null);
  assert.equal(mediaRefusal('heic', 1000, 'image'), null);
  assert.equal(mediaRefusal('photo.heic.jpg', 1000, 'image'), null);
  assert.equal(mediaRefusal('photo.jpg', MAX_IMAGE_SIZE + 1, 'image'), 'File too large. Maximum size is 10MB');
});

server.closeAllConnections();
await new Promise((resolve) => server.close(resolve));
fs.rmSync(testRoot, { recursive: true, force: true });
finish();
