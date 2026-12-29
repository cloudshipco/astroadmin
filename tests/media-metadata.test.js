/**
 * Removing a photo's location, serial numbers and owner name (#105):
 * server/utils/media-metadata.js on every format, and on hostile files. The
 * routes that call it are in media-location.test.js.
 *
 * Every sample states the bytes its location is written as (EXIF rationals in
 * its byte order, text, base64, hex); each check first finds those bytes in
 * the input, so a sample that stopped holding a location fails rather than
 * passing. Coordinates and names are invented: 12.345678 S, 98.765432 W.
 *
 * tests/fixtures/location holds files from other people's writers:
 *   apple.jpg/.png/.heic  macOS ImageIO (what Apple's own apps write), one
 *     Display P3 image with orientation 6, GPS, serial numbers, owner, IPTC
 *     place names, artist, copyright and credit
 *   xyz.mov   ffmpeg -i ../video/clip.mp4 -c copy -metadata location="-12.3456-098.7654/" xyz.mov
 *   udta.mp4  the same to .mp4, where ffmpeg writes a binary `loci` box
 *   mdta.mp4  the same with -metadata com.apple.quicktime.location.ISO6709=... -movflags use_metadata_tags
 *   tags.webm ffmpeg -i ../video/clip.webm -c copy -metadata location=... -metadata title=Kept tags.webm
 * The rest are made here, by sharp (libexif, libheif) or by hand.
 *
 * Results are read back with sharp, and with ImageMagick's `identify` and
 * `ffprobe` where installed (it says so when they are not).
 *
 *   bun tests/media-metadata.test.js
 */

import assert from 'assert';
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import sharp from 'sharp';
import { cleanMedia, findLocation } from '../server/utils/media-metadata.js';
import { createChecker } from './helpers/check.js';

const fixtures = path.join(import.meta.dir, 'fixtures');
const fixture = (name) => fs.readFileSync(path.join(fixtures, 'location', name));
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-media-metadata-'));

const { check, skip, finish } = createChecker();

function installed(command, args) {
  try {
    execFileSync(command, args, { stdio: 'ignore' });
    return true;
  } catch {
    skip(`reading results back with ${command}`, 'not installed');
    return false;
  }
}
const hasIdentify = installed('identify', ['-version']);
const hasFfprobe = installed('ffprobe', ['-version']);
function readWith(command, args, bytes, extension) {
  const file = path.join(tempRoot, `sample${extension}`);
  fs.writeFileSync(file, bytes);
  return execFileSync(command, [...args, file], { encoding: 'latin1', stdio: ['ignore', 'pipe', 'pipe'] });
}

// --- Building blocks ---------------------------------------------------------------

function u16(value, littleEndian) {
  return Buffer.from(littleEndian ? [value & 0xff, value >> 8] : [value >> 8, value & 0xff]);
}
function u32(value, littleEndian) {
  const bytes = Buffer.alloc(4);
  if (littleEndian) bytes.writeUInt32LE(value);
  else bytes.writeUInt32BE(value);
  return bytes;
}
const text = (string) => Buffer.from(string, 'latin1');
const rationals = (littleEndian, ...numbers) => Buffer.concat(numbers.map((number) => u32(number, littleEndian)));
/** 12 deg 20 min 44.44 s, as EXIF writes it. */
const LATITUDE = (littleEndian) => rationals(littleEndian, 12, 1, 20, 1, 4444, 100);
const LONGITUDE = (littleEndian) => rationals(littleEndian, 98, 1, 45, 1, 5555, 100);

/**
 * A TIFF block from IFDs of [tag, type, count, value], the first IFD at 8 and
 * the values after the tables. A value is bytes, `{ ifd: index }` or
 * `{ offset }`; `next` maps an IFD's index to the one after it.
 */
function tiff(littleEndian, ifds, next = {}) {
  const offsets = [];
  let at = 8;
  for (const entries of ifds) {
    offsets.push(at);
    at += 2 + entries.length * 12 + 4;
  }
  const values = [];
  const tables = ifds.map((entries, index) => Buffer.concat([
    u16(entries.length, littleEndian),
    ...entries.map(([tag, type, count, value]) => {
      let field;
      if (!Buffer.isBuffer(value)) field = u32(value.ifd === undefined ? value.offset : offsets[value.ifd], littleEndian);
      else if (value.length <= 4) field = Buffer.concat([value, Buffer.alloc(4 - value.length)]);
      else {
        field = u32(at, littleEndian);
        values.push(value);
        at += value.length;
      }
      return Buffer.concat([u16(tag, littleEndian), u16(type, littleEndian), u32(count, littleEndian), field]);
    }),
    u32(next[index] === undefined ? 0 : offsets[next[index]], littleEndian),
  ]));
  return Buffer.concat([text(littleEndian ? 'II*\0' : 'MM\0*'), u32(8, littleEndian), ...tables, ...values]);
}
const gpsEntries = (le) => [
  [0, 1, 4, Buffer.from([2, 3, 0, 0])], [1, 2, 2, text('S\0')], [2, 5, 3, LATITUDE(le)], [3, 2, 2, text('W\0')], [4, 5, 3, LONGITUDE(le)],
];
/** Orientation 6, copyright, an Exif IFD with exposure, serial and owner, and GPS. */
const photoTiff = (le) => tiff(le, [
  [[0x0112, 3, 1, u16(6, le)], [0x8298, 2, 18, text('Copyright Example\0')], [0x8769, 4, 1, { ifd: 1 }], [0x8825, 4, 1, { ifd: 2 }]],
  [[0x829a, 5, 1, rationals(le, 1, 250)], [0xa430, 2, 15, text('Invented Owner\0')], [0xa431, 2, 13, text('SERIAL-55501\0')]],
  gpsEntries(le),
]);
const exifSecrets = (le) => [LATITUDE(le), LONGITUDE(le), text('Invented Owner'), text('SERIAL-55501')];

const XMP_HEADER = text('http://ns.adobe.com/xap/1.0/\0');
const xmpPacket = (attributes, elements = '') => text(`<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:aux="http://ns.adobe.com/exif/1.0/aux/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmpNote="http://ns.adobe.com/xmp/note/" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/" ${attributes}>${elements}<dc:rights>Copyright Example</dc:rights></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`);
const xmpWithPlace = xmpPacket(
  'photoshop:Credit="Example Credit" exif:GPSLatitude="12,20.740680S" exif:GPSLongitude=\'98,45.925920W\' aux:SerialNumber="SERIAL-55501"',
  '<photoshop:City>Inventedville</photoshop:City><Iptc4xmpExt:LocationShown><rdf:Bag><rdf:li rdf:parseType="Resource"><Iptc4xmpExt:Sublocation>12 Invented Street</Iptc4xmpExt:Sublocation></rdf:li></rdf:Bag></Iptc4xmpExt:LocationShown>',
);
const xmpSecrets = ['12,20.740680S', '98,45.925920W', 'SERIAL-55501', 'Inventedville', '12 Invented Street'].map(text);

const segment = (marker, data) => Buffer.concat([Buffer.from([0xff, marker]), u16(data.length + 2), data]);
/** Put segments straight after a JPEG's SOI. */
const withSegments = (jpegBytes, ...segments) => Buffer.concat([jpegBytes.subarray(0, 2), ...segments, jpegBytes.subarray(2)]);
const exifSegment = (block) => segment(0xe1, Buffer.concat([text('Exif\0\0'), block]));

function pngChunk(type, data) {
  const body = Buffer.concat([text(type), data]);
  return Buffer.concat([u32(data.length), body, u32(zlib.crc32(body))]);
}
/** Put chunks after a PNG's IHDR. */
const withChunks = (pngBytes, ...chunks) => Buffer.concat([pngBytes.subarray(0, 33), ...chunks, pngBytes.subarray(33)]);

const pattern = Buffer.from(Array.from({ length: 64 * 48 * 3 }, (_, index) => (index * 7919 + (index >> 3) * 31) & 0xff));
const picture = () => sharp(pattern, { raw: { width: 64, height: 48, channels: 3 } });
const jpeg = await picture().withIccProfile('p3').jpeg({ quality: 80 }).toBuffer();
const png = await picture().withIccProfile('p3').png().toBuffer();
const smallJpeg = await picture().resize(16).jpeg().toBuffer();
const plainMp4 = fs.readFileSync(path.join(fixtures, 'video/clip.mp4'));

const pixelsOf = (bytes) => sharp(bytes).raw().toBuffer();
const samePixels = async (first, second) => (await pixelsOf(first)).equals(await pixelsOf(second));

/** Clean a sample and assert the whole contract; returns the result. */
async function assertCleaned(sample, secrets, { decode = true, sameLength = true } = {}) {
  for (const secret of secrets) assert.ok(sample.includes(secret), `the sample holds ${secret.toString('latin1')}`);
  assert.equal(findLocation(sample).location, true, 'the sample is reported as holding a location');
  const original = Buffer.from(sample);
  const { status, buffer, removed } = cleanMedia(sample);
  assert.equal(status, 'cleaned');
  assert.ok(sample.equals(original), 'the input is not changed');
  assert.ok(removed.includes('location'), removed.join());
  for (const secret of secrets) assert.ok(!buffer.includes(secret), `still holds ${JSON.stringify(secret.toString('latin1'))}`);
  assert.deepEqual(findLocation(buffer), { location: false, parsed: true, kinds: [] });
  if (sameLength) assert.equal(buffer.length, sample.length);
  if (decode) {
    assert.ok(await samePixels(buffer, sample), 'the pixels are the same');
    const [before, after] = [await sharp(sample).metadata(), await sharp(buffer).metadata()];
    assert.equal(after.orientation, before.orientation, 'orientation');
    assert.deepEqual(after.icc, before.icc, 'colour profile');
  }
  return buffer;
}
function assertUntouched(sample, status = 'clean') {
  const result = cleanMedia(sample);
  assert.equal(result.status, status);
  assert.equal(result.buffer, sample, 'the very buffer given');
}

// --- Formats -----------------------------------------------------------------------

console.log('\n🧪 media metadata\n' + '='.repeat(40));

for (const extension of ['.jpg', '.png']) {
  await check(`an Apple ${extension} loses its place, serials and owner, and keeps the rest`, async () => {
    const sample = fixture(`apple${extension}`);
    const secrets = ['SERIAL-55501', 'LENS-55502', 'Invented Owner', 'Inventedville', 'Nowhereland', '12 Invented Street'].map(text);
    const cleaned = await assertCleaned(sample, secrets);
    const metadata = await sharp(cleaned).metadata();
    assert.equal(metadata.orientation, 6);
    assert.ok(metadata.icc, 'a colour profile');
    for (const kept of ['Example Artist', 'Copyright Example Ltd', 'Example Credit', 'Example Phone back camera']) {
      assert.ok(cleaned.includes(kept), `keeps ${kept}`);
    }
    if (!hasIdentify) return;
    const report = (bytes) => readWith('identify', ['-format', '%[EXIF:*]%[IPTC:2:90]'], bytes, extension);
    assert.match(report(sample), /GPSLatitude/i, 'identify reads the location in the original');
    assert.doesNotMatch(report(cleaned), /GPS|SerialNumber|OwnerName|Inventedville/i);
    assert.match(report(cleaned), /Orientation=6/);
    assert.match(report(cleaned), /LensModel=Example Phone/);
  });
}

await check('an Apple HEIC is cleaned at its item offsets', () => (
  assertCleaned(fixture('apple.heic'), [text('SERIAL-55501'), text('Invented Owner')], { decode: false })
));

/** The XMP as libvips reads it. */
async function assertXmpCleaned(sample, cleaned) {
  const [before, after] = [(await sharp(sample).metadata()).xmp, (await sharp(cleaned).metadata()).xmp];
  for (const secret of xmpSecrets) assert.ok(before.includes(secret) && !after.includes(secret), secret.toString());
  assert.equal(after.length, before.length);
}
for (const format of ['jpeg', 'png', 'webp', 'avif']) {
  const rawXmpSecrets = format === 'png' ? [] : xmpSecrets; // a PNG's is compressed
  await check(`${format}: EXIF and XMP written by sharp`, async () => {
    const sample = await picture().withIccProfile('p3').withExif({
      IFD0: { Copyright: 'Copyright Example', Orientation: '6' },
      IFD2: { BodySerialNumber: 'SERIAL-55501' },
      IFD3: { GPSLatitudeRef: 'S', GPSLatitude: '12/1 20/1 4444/100', GPSLongitudeRef: 'W', GPSLongitude: '98/1 45/1 5555/100' },
    }).withXmp(xmpWithPlace.toString('latin1'))[format]().toBuffer();
    const littleEndian = sample.includes(LATITUDE(true));
    const cleaned = await assertCleaned(sample, [LATITUDE(littleEndian), LONGITUDE(littleEndian), ...rawXmpSecrets], { sameLength: format !== 'png' });
    await assertXmpCleaned(sample, cleaned);
    const metadata = await sharp(cleaned).metadata();
    assert.ok(metadata.exif.includes('Copyright Example'));
    assert.ok(metadata.xmp.includes('photoshop:Credit="Example Credit"'));
    if (!hasIdentify || format === 'avif') return;
    const report = (bytes) => readWith('identify', ['-format', '%[EXIF:*]'], bytes, `.${format}`);
    assert.match(report(sample), /GPSLatitude/i);
    assert.doesNotMatch(report(cleaned), /GPS|SerialNumber/i);
  });
  await check(`${format}: a location only in XMP`, async () => {
    const sample = await picture().withXmp(xmpWithPlace.toString('latin1'))[format]().toBuffer();
    await assertXmpCleaned(sample, await assertCleaned(sample, rawXmpSecrets, { sameLength: format !== 'png' }));
  });
  await check(`${format}: a file with no location is untouched`, async () => {
    assertUntouched(await picture().withExif({ IFD0: { Copyright: 'Copyright Example' } })
      .withXmp(xmpPacket('photoshop:Credit="Example Credit"').toString('latin1'))[format]().toBuffer());
    assertUntouched(await picture()[format]().toBuffer());
  });
}

/** -98.7654 then -12.3456 as `loci` holds them: 16.16 fixed point. */
const LOCI_POSITION = Buffer.from('ff9d3c0ffff3a787', 'hex');
for (const [name, tagName, secret] of [
  ['udta.mp4', 'location', LOCI_POSITION],
  ['xyz.mov', 'location', text('-12.3456')],
  ['mdta.mp4', 'com.apple.quicktime.location.ISO6709', text('-12.3456')],
  ['tags.webm', 'LOCATION', text('-12.3456')],
]) {
  await check(`${name}: the location goes, the video and its title stay`, async () => {
    const sample = fixture(name);
    const cleaned = await assertCleaned(sample, [secret], { decode: false });
    if (!hasFfprobe) return;
    const extension = path.extname(name);
    const tags = (bytes) => JSON.parse(readWith('ffprobe', ['-v', 'error', '-of', 'json', '-show_entries', 'format_tags'], bytes, extension)).format.tags;
    const packets = (bytes) => readWith('ffprobe', ['-v', 'error', '-of', 'csv', '-show_packets', '-show_data_hash', 'md5'], bytes, extension);
    assert.ok(tags(sample)[tagName], 'ffprobe reads the location in the original');
    const { [tagName]: _removed, 'location-eng': _removedToo, ...others } = tags(sample);
    assert.deepEqual(tags(cleaned), others);
    assert.match(packets(sample), /packet/);
    assert.equal(packets(cleaned), packets(sample), 'every frame is the same');
  });
}

await check('real videos with no location are untouched', () => {
  for (const name of ['clip.mp4', 'clip.webm', 'clip.mov', 'clip.mkv', 'tone.m4a']) {
    assertUntouched(fs.readFileSync(path.join(fixtures, 'video', name)));
  }
});

// --- EXIF details ---------------------------------------------------------------------

for (const littleEndian of [true, false]) {
  await check(`EXIF, ${littleEndian ? 'little' : 'big'}-endian: values are blanked, not only unlinked`, async () => {
    const cleaned = await assertCleaned(withSegments(jpeg, exifSegment(photoTiff(littleEndian))), exifSecrets(littleEndian));
    assert.equal((await sharp(cleaned).metadata()).orientation, 6);
  });
}

await check('a GPS version tag, a date, or a position of 0/0 is not a location', () => {
  const version = [0, 1, 4, Buffer.from([2, 3, 0, 0])];
  for (const entries of [
    [version],
    [version, [29, 2, 11, text('2026:01:02\0')]],
    [version, [1, 2, 2, text('N\0')], [2, 5, 3, rationals(true, 0, 0, 0, 0, 0, 0)], [4, 5, 3, rationals(true, 0, 1, 0, 1, 0, 1)]],
  ]) {
    const sample = withSegments(jpeg, exifSegment(tiff(true, [[[0x8825, 4, 1, { ifd: 1 }]], entries])));
    assert.deepEqual(findLocation(sample), { location: false, parsed: true, kinds: [] });
    assertUntouched(sample);
  }
});

await check('a maker note goes whole, except Apple\'s; an empty owner name is left', () => {
  const withNote = (note) => withSegments(jpeg, exifSegment(tiff(true, [
    [[0x8769, 4, 1, { ifd: 1 }]], [[0x927c, 7, note.length, note], [0xa430, 2, 8, text('       \0')]],
  ])));
  const { status, removed, buffer } = cleanMedia(withNote(text('Nikon\0\x02\x10 serial 55501 Inventedville')));
  assert.deepEqual([status, removed], ['cleaned', ['makernote']]);
  assert.ok(!buffer.includes('55501'));
  assertUntouched(withNote(text('Apple iOS\0\0\x01MM\0\x01 something')));
});

await check('a thumbnail inside EXIF is cleaned of its own EXIF', async () => {
  const thumbnail = withSegments(smallJpeg, exifSegment(photoTiff(false)));
  const block = tiff(true, [
    [[0x0112, 3, 1, u16(6, true)]],
    [[0x0201, 4, 1, { offset: 56 }], [0x0202, 4, 1, u32(thumbnail.length, true)]],
  ], { 0: 1 });
  assert.equal(block.length, 56);
  const sample = withSegments(jpeg, exifSegment(Buffer.concat([block, thumbnail])));
  const cleaned = await assertCleaned(sample, exifSecrets(false));
  const at = sample.indexOf(thumbnail);
  assert.ok(await samePixels(cleaned.subarray(at, at + thumbnail.length), thumbnail));
});

// --- JPEG: other segments and what follows the image -----------------------------------------

await check('extended XMP split in the middle of a coordinate, with the MD5 that names it kept true', async () => {
  const header = text('http://ns.adobe.com/xmp/extension/\0');
  const md5 = (bytes) => crypto.createHash('md5').update(bytes).digest('hex').toUpperCase();
  const cut = xmpWithPlace.indexOf('12,20.74') + 8;
  const parts = [[0, cut], [cut, xmpWithPlace.length]];
  const guid = md5(xmpWithPlace);
  const sample = withSegments(jpeg,
    segment(0xe1, Buffer.concat([XMP_HEADER, xmpPacket(`xmpNote:HasExtendedXMP="${guid}"`)])),
    ...parts.map(([from, to]) => segment(0xe1, Buffer.concat([header, text(guid), u32(xmpWithPlace.length), u32(from), xmpWithPlace.subarray(from, to)]))));
  const cleaned = await assertCleaned(sample, [text('12,20.74'), text('0680S'), ...xmpSecrets.slice(1)]);
  const joined = Buffer.concat(parts.map(([from, to]) => {
    const at = sample.indexOf(xmpWithPlace.subarray(from, to));
    return cleaned.subarray(at, at + to - from);
  }));
  assert.ok(joined.includes('photoshop:Credit="Example Credit"'));
  const guids = cleaned.toString('latin1').match(/[0-9A-F]{32}/g);
  assert.deepEqual(guids, [md5(joined), md5(joined), md5(joined)]);
});

await check('XMP in UTF-16 is read and cleaned like any other', async () => {
  const packet = xmpPacket(
    'xmlns:pos="http://www.w3.org/2003/01/geo/wgs84_pos#" pos:lat="12.345678" pos:long="98.765432" photoshop:Credit="Example Credit"',
    '<photoshop:City>Inventedville</photoshop:City><dc:title>TITLE</dc:title>',
  ).toString('latin1').replace('TITLE', '\u0100\u3c3c\u3e00 kept'); // holding the bytes of < and >
  for (const bigEndian of [false, true]) {
    const encode = (string) => (bigEndian ? Buffer.from(string, 'utf16le').swap16() : Buffer.from(string, 'utf16le'));
    for (const before of ['\ufeff', '', '\n', '\ufeff\r\n ', ' \t\n']) {
      const sample = withSegments(jpeg, segment(0xe1, Buffer.concat([XMP_HEADER, encode(`${before}${packet}`)])));
      const cleaned = await assertCleaned(sample, ['12.345678', '98.765432', 'Inventedville'].map(encode));
      for (const kept of ['Example Credit', '\u0100\u3c3c\u3e00 kept', 'xmlns:pos=']) assert.ok(cleaned.includes(encode(kept)), kept);
    }
  }
});

await check('XMP properties as elements, under other prefixes, and an embedded photo', async () => {
  const inner = withSegments(smallJpeg, exifSegment(photoTiff(true)));
  const base64 = inner.toString('base64').replace(/(.{76})/g, '$1&#xA;');
  const packet = xmpPacket(
    'xmlns:pos="http://www.w3.org/2003/01/geo/wgs84_pos#" xmlns:drone="http://example.com/drone/" xmlns:g="http://ns.google.com/photos/1.0/image/" pos:lat="12.345678" pos:long="98.765432"',
    `<drone:GpsLatitude>-12.345679</drone:GpsLatitude><g:Data>${base64}</g:Data>`,
  );
  const cleaned = await assertCleaned(withSegments(jpeg, segment(0xe1, Buffer.concat([XMP_HEADER, packet]))), ['12.345678', '98.765432', '-12.345679'].map(text));
  const decoded = Buffer.from(/<g:Data>(.*?)<\/g:Data>/s.exec(cleaned.toString('latin1'))[1].replaceAll('&#xA;', ''), 'base64');
  assert.equal(decoded.length, inner.length);
  for (const secret of exifSecrets(true)) {
    assert.ok(inner.includes(secret), 'positive control');
    assert.ok(!decoded.includes(secret));
  }
  assert.ok(await samePixels(decoded, inner));
});

await check('IPTC place names over two APP13 segments go, credit stays, and the digest follows', async () => {
  const iptc = (dataset, value) => Buffer.concat([Buffer.from([0x1c, 2, dataset]), u16(value.length), text(value)]);
  const resource = (id, data) => Buffer.concat([text('8BIM'), u16(id), Buffer.alloc(2), u32(data.length), data, Buffer.alloc(data.length % 2)]);
  const md5 = (bytes) => crypto.createHash('md5').update(bytes).digest();
  const block = (city, street, country) => Buffer.concat([iptc(90, city), iptc(92, street), iptc(101, country), iptc(110, 'Example Credit')]);
  const original = block('Inventedville', '12 Invented Street', 'Nowhereland');
  const resources = Buffer.concat([resource(0x0404, original), resource(0x0425, md5(original))]);
  const app13 = (data) => segment(0xed, Buffer.concat([text('Photoshop 3.0\0'), data]));
  const sample = withSegments(jpeg, app13(resources.subarray(0, 25)), app13(resources.subarray(25)));
  const cleaned = await assertCleaned(sample, ['Inventedv', '12 Invented Street', 'Nowhereland'].map(text).filter((secret) => sample.includes(secret)));
  for (const secret of ['Invented', 'Nowhere', 'ville']) assert.ok(!cleaned.includes(secret), secret);
  assert.ok(cleaned.includes('Example Credit'));
  const blanked = block(' '.repeat(13), ' '.repeat(18), ' '.repeat(11));
  assert.ok(sample.includes(md5(original)) && cleaned.includes(md5(blanked)), 'the digest of the new block');
});

await check('a second image and a motion photo\'s video after the JPEG are cleaned', async () => {
  const second = withSegments(jpeg, exifSegment(photoTiff(false)));
  const sample = Buffer.concat([jpeg, second, text('MotionPhoto_Data'), fixture('udta.mp4'), text('SEFHtrailer')]);
  const cleaned = await assertCleaned(sample, [...exifSecrets(false), LOCI_POSITION]);
  assert.ok(cleaned.subarray(-11).equals(text('SEFHtrailer')));
  assert.ok(await samePixels(cleaned.subarray(jpeg.length, jpeg.length + second.length), second));
});

// --- PNG text, GIF, SVG ----------------------------------------------------------------------------

await check('PNG: compressed XMP and a compressed raw EXIF profile, with good checksums', async () => {
  const xmpKeyword = text('XML:com.adobe.xmp\0');
  const profile = Buffer.concat([text('Exif\0\0'), photoTiff(false)]);
  const hex = profile.toString('hex').replace(/(.{72})/g, '$1\n');
  const sample = withChunks(png,
    pngChunk('iTXt', Buffer.concat([xmpKeyword, Buffer.from([1, 0, 0, 0]), zlib.deflateSync(xmpWithPlace)])),
    pngChunk('zTXt', Buffer.concat([text('Raw profile type exif\0\0'), zlib.deflateSync(text(`\nexif\n${String(profile.length).padStart(8)}\n${hex}\n`))])));
  const cleaned = await assertCleaned(sample, [], { sameLength: false });
  const texts = [];
  for (let at = 8; at < cleaned.length; at += 12 + cleaned.readUInt32BE(at)) {
    const end = at + 8 + cleaned.readUInt32BE(at);
    assert.equal(cleaned.readUInt32BE(end), zlib.crc32(cleaned.subarray(at + 4, end)), 'a chunk checksum');
    const type = cleaned.toString('latin1', at + 4, at + 8);
    if (type === 'iTXt') texts.push(zlib.inflateSync(cleaned.subarray(at + 8 + xmpKeyword.length + 4, end)));
    if (type === 'zTXt') {
      const inflated = zlib.inflateSync(cleaned.subarray(at + 8 + 23, end)).toString('latin1');
      texts.push(Buffer.from(inflated.replace(/^\nexif\n\s*\d+\n/, '').replace(/\s/g, ''), 'hex'));
    }
  }
  assert.deepEqual(texts.map((bytes) => bytes.length), [xmpWithPlace.length, profile.length]);
  for (const secret of xmpSecrets) assert.ok(!texts[0].includes(secret));
  for (const secret of exifSecrets(false)) assert.ok(!texts[1].includes(secret));
  assert.ok(texts[1].includes('Copyright Example'));
});

await check('PNG: a position named by its keyword goes, compressed or not, alone or beside EXIF', async () => {
  const position = { GPSLatitude: '12.345678 S', GPSLongitude: '98.765432 W', 'exif:GPSPosition': '-12.345678, -98.765432' };
  const chunkOf = (keyword, value, compressed) => (compressed
    ? pngChunk('zTXt', Buffer.concat([text(`${keyword}\0\0`), zlib.deflateSync(text(value))]))
    : pngChunk('tEXt', text(`${keyword}\0${value}`)));
  const texts = async (bytes) => Object.fromEntries((await sharp(bytes).metadata()).comments.map(({ keyword, text: value }) => [keyword, value.trim()]));
  for (const compressed of [false, true]) {
    const chunks = Object.entries(position).map(([keyword, value]) => chunkOf(keyword, value, compressed));
    for (const others of [[], [pngChunk('eXIf', photoTiff(false))]]) {
      const sample = withChunks(png, ...others, chunkOf('Comment', 'Kept', compressed), ...chunks);
      assert.deepEqual(await texts(sample), { Comment: 'Kept', ...position }, 'control: libvips reads them');
      const cleaned = await assertCleaned(sample, compressed ? [] : Object.values(position).map(text), { sameLength: !compressed });
      const after = await texts(cleaned);
      assert.equal(after.Comment, 'Kept');
      for (const keyword of Object.keys(position)) assert.ok(!after[keyword], `${keyword}: ${after[keyword]}`);
    }
    // Not a name we know, so it is not edited.
    assertUntouched(withChunks(png, chunkOf('My GPSLatitude', '12.345678', compressed)), 'location-left');
    assertUntouched(withChunks(png, chunkOf('GPS notes', 'Bought in 2019', compressed)));
  }
});

await check('GIF XMP is cleaned and the GIF still decodes', async () => {
  const gif = await picture().gif().toBuffer();
  const magic = Buffer.from([1, ...Array.from({ length: 256 }, (_, index) => 255 - index), 0]);
  const at = 13 + (gif[10] & 0x80 ? 3 * 2 ** ((gif[10] & 7) + 1) : 0);
  await assertCleaned(Buffer.concat([gif.subarray(0, at), text('\x21\xff\x0bXMP DataXMP'), xmpWithPlace, magic, gif.subarray(at)]), xmpSecrets);
});

await check('a photo embedded in an SVG is cleaned; a plain SVG is untouched', async () => {
  const photo = withSegments(jpeg, exifSegment(photoTiff(true)));
  const svg = (body) => text(`<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "x" "y" [ <!ENTITY a "b > c"> ]>\n<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9">${body}</svg>\n`);
  const cleaned = await assertCleaned(svg(`<image href="data:image/jpeg;base64,${photo.toString('base64')}"/>`), [], { decode: false });
  const decoded = Buffer.from(/base64,([^"]*)/.exec(cleaned.toString('latin1'))[1], 'base64');
  assert.equal(decoded.length, photo.length);
  assert.ok(!decoded.includes(LATITUDE(true)));
  assertUntouched(svg('<g latitude="1"><text>State &amp; City</text></g>'));
});

await check('a namespace whose prefix looks like a location is not one: what is left still parses', async () => {
  const document = (attributes, elements) => text('<svg xmlns="http://www.w3.org/2000/svg" xmlns:gps="urn:example:tags" xmlns:latitude="urn:example:lat" width="20" height="20">'
    + `<metadata><gps:note ${attributes}>hello</gps:note><latitude:a/>${elements}</metadata><rect width="20" height="20" fill="red"/></svg>`);
  assertUntouched(document('', ''));
  const cleaned = await assertCleaned(document('gps:latitude="12.345678"', '<gps:longitude>98.765432</gps:longitude>'), [text('12.345678'), text('98.765432')]);
  assert.ok(cleaned.includes('hello'));
});

// --- Wherever a location is ----------------------------------------------------------------------------

const isoBox = (type, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), text(type), body]);
};
const iptcValue = (dataset, value) => Buffer.concat([Buffer.from([0x1c, 2, dataset]), u16(value.length), text(value)]);
const heic = fixture('apple.heic');
const cleanHeic = cleanMedia(heic).buffer;
const mp4With = (...boxes) => Buffer.concat([plainMp4, ...boxes]);
/** The clip with a track's sample entry renamed, and its data. */
const mp4WithTrack = (type, samples) => Buffer.concat([
  Buffer.from(plainMp4.toString('latin1').replace('avc1\0\0\0\0\0\0', `${type}\0\0\0\0\0\0`), 'latin1'), isoBox('mdat', text(samples)),
]);
const svg = (body) => text(`<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9">${body}</svg>`);
const locatedPhoto = withSegments(smallJpeg, exifSegment(photoTiff(false)));

/** Every form of a location the module knows, as bytes. */
const LOCATION_FORMS = {
  'an EXIF block': photoTiff(true),
  'a photo with EXIF': locatedPhoto,
  'an XMP packet': xmpWithPlace,
  'XMP latitude under another prefix': text(' drone-dji:Latitude="12.345678" drone-dji:Longitude="98.765432" '),
  'an XMP place name': text('<photoshop:City>Inventedville</photoshop:City>'),
  'IPTC place names': Buffer.concat([iptcValue(90, 'Inventedville'), iptcValue(101, 'Nowhereland')]),
  'a (c)xyz box': isoBox('\xa9xyz', Buffer.from([0, 18, 0x15, 0xc7]), text('-12.3456-098.7654/')),
  'an ISO 6709 position': text('-12.3456-098.7654+010.000/'),
  'a loci box': isoBox('loci', Buffer.from([0, 0, 0, 0, 0x15, 0xc7, 0, 0]), LOCI_POSITION, Buffer.alloc(4), text('earth\0\0')),
};
/** Every sort of place in a file: image data, a value, a box or chunk or segment nobody knows, padding, the end. */
const CARRIERS = {
  'a JPEG comment': (form) => withSegments(jpeg, segment(0xfe, form)),
  'a JPEG segment of no known type': (form) => withSegments(jpeg, segment(0xe9, form)),
  'a JPEG quantisation table': (form) => withSegments(jpeg, segment(0xdb, form)),
  'an EXIF description': (form) => withSegments(jpeg, exifSegment(tiff(true, [[[0x010e, 2, form.length, form]]]))),
  'the end of a JPEG': (form) => Buffer.concat([jpeg, form]),
  'a PNG chunk of no known type': (form) => withChunks(png, pngChunk('juNk', form)),
  'PNG image data': (form) => withChunks(png, pngChunk('IDAT', form)),
  'compressed PNG text': (form) => withChunks(png, pngChunk('zTXt', Buffer.concat([text('Comment\0\0'), zlib.deflateSync(form)]))),
  'a GIF comment': (form) => Buffer.concat([
    text('GIF89a\x01\0\x01\0\0\0\0\x21\xfe'),
    ...Array.from({ length: Math.ceil(form.length / 255) }, (_, index) => form.subarray(index * 255, index * 255 + 255))
      .flatMap((part) => [Buffer.from([part.length]), part]),
    text('\0;'),
  ]),
  'video data': (form) => mp4With(isoBox('mdat', form)),
  'a top-level box of no known type': (form) => mp4With(isoBox('abcd', form)),
  'a free box': (form) => mp4With(isoBox('free', form)),
  'a skip box in a movie': (form) => mp4With(isoBox('moov', isoBox('skip', form))),
  'a free box in user data': (form) => mp4With(isoBox('moov', isoBox('udta', isoBox('free', form)))),
  'an unknown box in a movie': (form) => mp4With(isoBox('moov', isoBox('trak', isoBox('abcd', form)))),
  'an unknown box in a HEIC': (form) => Buffer.concat([cleanHeic, isoBox('abcd', form)]),
  'the end of a HEIC': (form) => Buffer.concat([cleanHeic, text('\0\0\0\0'), form]),
  'a WebM Void': (form) => Buffer.concat([
    Buffer.from('1a45dfa3801853806701ffffffffffffffec10', 'hex').subarray(0, -1), u32(0x10000000 + form.length), form,
  ]),
  'a WebM element of no known type': (form) => Buffer.concat([Buffer.from('1a45dfa3801853806701ffffffffffffff4242', 'hex'), u32(0x10000000 + form.length), form]),
};
await check('a file holding a location in any form, anywhere, is never called clean', () => {
  const outcomes = {};
  for (const [place, carry] of Object.entries(CARRIERS)) {
    assertUntouched(carry(text('nothing to see here, 1.25')));
    for (const [name, form] of Object.entries(LOCATION_FORMS)) {
      const sample = carry(form);
      const { status, buffer } = cleanMedia(sample);
      assert.ok(status === 'cleaned' || status === 'location-left', `${name} in ${place}: ${status}`);
      if (status === 'cleaned') assert.ok(!buffer.includes(form), `${name} in ${place} is still there`);
      assert.equal(findLocation(sample).location, true, `${name} in ${place}`);
      assert.equal(findLocation(buffer).location, status === 'location-left', `${name} in ${place}, after`);
      outcomes[status] = (outcomes[status] || 0) + 1;
    }
  }
  console.log(`   ${JSON.stringify(outcomes)}`);
  assert.ok(outcomes.cleaned > 20 && outcomes['location-left'] > 20);
});

await check('no false alarm: 600 files of random image data, 150 MB', () => {
  const seed = crypto.createHash('sha256').update('no false alarm').digest();
  const cipher = crypto.createCipheriv('aes-256-ctr', seed, Buffer.alloc(16));
  const random = (size) => cipher.update(Buffer.alloc(size));
  // As compressed data: any bytes, but in a JPEG scan each 0xff is followed by a zero.
  const scan = (bytes) => {
    for (let at = bytes.indexOf(0xff); at !== -1; at = bytes.indexOf(0xff, at + 1)) bytes[at] = 0xfe;
    return bytes;
  };
  const scanHeader = segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0]));
  const makers = [
    (bytes) => Buffer.concat([Buffer.from([0xff, 0xd8]), scanHeader, scan(bytes), Buffer.from([0xff, 0xd9])]),
    (bytes) => withChunks(png, pngChunk('IDAT', bytes)),
    (bytes) => Buffer.concat([isoBox('ftyp', text('avif\0\0\0\0avifmif1')), isoBox('mdat', bytes)]),
    (bytes) => mp4With(isoBox('mdat', bytes)),
    (bytes) => Buffer.concat([text('RIFF'), u32(bytes.length + 12, true), text('WEBPVP8 '), u32(bytes.length, true), bytes]),
    // Printable text, the likeliest to look like a form: base64 digits, signs and points.
    (bytes) => mp4With(isoBox('mdat', Buffer.from(bytes.subarray(0, 64 * 1024).toString('base64')))),
  ];
  for (let round = 0; round < 600; round++) {
    const sample = makers[round % makers.length](random(256 * 1024));
    assert.equal(cleanMedia(sample).status, 'clean', `round ${round}`);
  }
});

await check('a motion photo\'s video inside a HEIC box, or after its boxes, is cleaned', () => {
  for (const sample of [
    Buffer.concat([cleanHeic, isoBox('mpvd', fixture('udta.mp4'))]),
    Buffer.concat([cleanHeic, fixture('udta.mp4')]),
    Buffer.concat([cleanHeic, isoBox('sefd', text('MotionPhoto_Data'), fixture('udta.mp4'))]),
  ]) {
    assert.ok(sample.includes(LOCI_POSITION), 'positive control');
    const { status, buffer } = cleanMedia(sample);
    assert.equal(status, 'cleaned');
    assert.ok(!buffer.includes(LOCI_POSITION));
    assert.equal(buffer.length, sample.length);
  }
});

const POSITION_CAPTIONS = [
  'HOME(98.7654,-12.3456) 2026.01.02 14:11:51\nGPS(98.7654,-12.3457,16) BAROMETER:1.9',
  'F/2.8, SS 206.14, ISO 100, EV 0, GPS (98.7654, 12.3456, 16), D 24.26m, H 6.00m',
  '[iso : 110] [shutter : 1/200.0] [latitude : 12.345678] [longtitude : 98.765432] [altitude: 85.4]',
  'Longitude: 98.765432 Latitude: 12.345678',
  'LAT 12.3456 LON -98.7654',
  '30 km/h N12.3456 W98.7654',
  '12.3456\u00b0 S, 98.7654\u00b0 W',
  '12\u00b020\'44"S 98\u00b045\'55"W',
  '$GPRMC,123519,A,1220.74068,S,09845.92592,W,022.4,084.4,230394,003.1,W*6A',
  '$GNGGA,123519.00,1220.7407,N,09845.9259,E,1,08,0.9,545.4,M,46.9,M,,*47',
  '$GPRMC,123519,A,1220.74,S,09845.93,W,022.4,084.4,230394,003.1,W*6A',
  '$GPRMC,123519,A,1220,S,09845,W,022.4,084.4,230394,003.1,W*6A', '$GPRMC,123519,A,1220.7406812345,S,09845.9259212345,W,022.4,084.4,230394,003.1,W*6A',
  'GPS Coordinates: -12.345678, -98.765432', 'GPS position = 12.345678, 98.765432', 'N 12.3456 E 98.76543210987654',
  '-12.345678 S, 98.765432 W',
];
const ORDINARY_CAPTIONS = [
  'Turn on the GPS and follow the signs.', 'GPS version 2.30, from 4.50 a month', 'GPS (3.125 GHz)',
  'Pi is 3.14159, and e is 2.71828.', '3.1416, 2.7183', 'We drove home 12.500 miles, 3.250 of them on foot',
  'Lat pulldowns: 12.500 kg, then a long 15.000 kg', 'at 20.5\u00b0 North of here it is 30\u00b0', 'GPS(0.000000,0.000000,0) no fix',
  '00:00:01.000, 00:00:02.500', 'x264 psy_rd=1.00:0.00 qcomp=0.600, 0.700',
  // Numbers that are not degrees, or that nothing says are a position.
  'Animation keyframes: (640.12500, 480.25000)', 'Move the point to (12.34567, 98.76543)', 'GPS (640.125, 480.250) in pixels', 'GPS(98.7654, 120.1234)',
  '640.12500 N, 120.25000 E', '1012.3456 N, 98.7654 E', 'GPS (12.3456, 98.7654.3210)', 'Coordinates: 12.345678, 98.765432 on the grid',
  '12.3456 N, 480.2500 E', 'Lat: 640.125, Lon: 12.345', '$GPRMC,000000,V,,,,,,,230394,,*2F', '$GPGGA,000000,0000.0000,N,00000.0000,E,0,00,,,M,,M,,*66',
];
await check('a subtitle track with positions is a location; one that only talks of GPS is not', () => {
  for (const type of ['tx3g', 'text', 'sbtl']) {
    for (const caption of POSITION_CAPTIONS) {
      const sample = mp4WithTrack(type, `\0\x20Hello.\0\x40${Buffer.from(caption).toString('latin1')}`);
      assert.equal(cleanMedia(sample).status, 'location-left', caption);
      assert.equal(findLocation(sample).location, true, caption);
    }
    for (const caption of ORDINARY_CAPTIONS) assertUntouched(mp4WithTrack(type, `\0\x40${Buffer.from(caption).toString('latin1')}`));
  }
  const webm = (caption) => Buffer.concat([
    Buffer.from('1a45dfa3801853806701ffffffffffffff1f43b675', 'hex'), u32(0x10000000 + caption.length), text(caption),
  ]);
  assert.equal(cleanMedia(webm(POSITION_CAPTIONS[1])).status, 'location-left');
  assertUntouched(webm(ORDINARY_CAPTIONS[0]));
});

await check('a map drawn as an SVG is not where a photo was taken', () => {
  assertUntouched(svg('<circle data-lat="12.345678" data-lon="98.765432"/><path d="M10-12.3456-098.7654 5.12345,6.12345"/><text>GPS 12.345678, 98.765432</text>'));
});

await check('photos in an SVG are cleaned whatever their data: URL says, wherever it is', async () => {
  const base64 = locatedPhoto.toString('base64');
  /** Every photo in an SVG, one inside another SVG too. */
  const photosIn = (bytes) => [...bytes.toString('latin1').matchAll(/base64,\s*([a-z0-9+/=]+)/gi)].flatMap((match) => {
    const decoded = Buffer.from(match[1], 'base64');
    if (decoded.includes('<svg')) return photosIn(decoded);
    return decoded[0] === 0xff ? [decoded] : [];
  });
  for (const body of [
    `<image href="data:img/jpeg;base64,${base64}"/>`,
    `<image href="data:;base64,${base64}"/>`,
    `<image href="DATA:image/jpeg;charset=utf-8;BASE64, ${base64}"/>`,
    `<rect style="fill:red;background:url(data:image/png;base64,iVBORw0KGgo=), url('data:image/jpeg;base64,${base64}')"/>`,
    `<style>rect { background: url(data:image/jpeg;base64,${base64}) }</style>`,
    `<style><![CDATA[rect { background: url(data:image/jpeg;base64,${base64}) }]]></style>`,
    `<!-- data:image/jpeg;base64,${base64} -->`,
    `<image href="data:image/svg+xml;base64,${svg(`<image href="data:image/jpeg;base64,${base64}"/>`).toString('base64')}"/>`,
  ]) {
    const sample = svg(body);
    const { status, buffer } = cleanMedia(sample);
    assert.equal(status, 'cleaned', body.slice(0, 80));
    assert.equal(buffer.length, sample.length);
    assert.equal(findLocation(buffer).location, false);
    assert.deepEqual(photosIn(sample).map((photo) => photo.equals(locatedPhoto)), [true], 'control: the sample holds the photo');
    const [photo, ...others] = photosIn(buffer);
    assert.equal(others.length, 0);
    assert.equal(photo.length, locatedPhoto.length);
    for (const secret of exifSecrets(false)) assert.ok(!photo.includes(secret), body.slice(0, 80));
    assert.ok((await sharp(photo).metadata()).exif.includes('Copyright Example'), 'the rest of its EXIF');
    assert.ok(await samePixels(photo, locatedPhoto));
  }
  assertUntouched(svg(`<image href="data:img/jpeg;base64,${smallJpeg.toString('base64')}"/>`));
});

await check('EXIF over two segments, the position in the second', async () => {
  const padding = Buffer.alloc(65000, 0x41);
  const block = tiff(false, [[[0x0112, 3, 1, u16(6)], [0x010e, 2, padding.length, padding], [0x8825, 4, 1, { offset: 70000 }]]]);
  const gps = tiff(false, [gpsEntries(false)]);
  // The GPS table and its values, moved to 70000: every offset in it goes up as far.
  const moved = Buffer.from(gps);
  for (let entry = 0; entry < 5; entry++) {
    const at = 8 + 2 + entry * 12;
    if (moved.readUInt16BE(at + 2) === 5) moved.writeUInt32BE(moved.readUInt32BE(at + 8) + 70000 - 8, at + 8);
  }
  const whole = Buffer.concat([block, Buffer.alloc(70000 - block.length), moved.subarray(8)]);
  const sample = withSegments(jpeg, exifSegment(whole.subarray(0, 65000)), exifSegment(whole.subarray(65000)));
  const cleaned = await assertCleaned(sample, [LATITUDE(false), LONGITUDE(false)]);
  assert.equal((await sharp(cleaned).metadata()).orientation, 6);
});

await check('GIF: place names in IPTC, as ImageMagick stores them', async () => {
  const gif = await picture().gif().toBuffer();
  const iptc = Buffer.concat([iptcValue(90, 'Inventedville'), iptcValue(110, 'Example Credit')]);
  const resource = Buffer.concat([text('8BIM\x04\x04\0\0'), u32(iptc.length), iptc, Buffer.alloc(iptc.length % 2)]);
  const at = 13 + (gif[10] & 0x80 ? 3 * 2 ** ((gif[10] & 7) + 1) : 0);
  for (const [application, data, cut] of [
    ['MGK8BIM0000', resource, 20], ['MGK8BIM0000', resource, 25], ['MGKIPTC0000', iptc, 10], ['MGKIPTC0000', iptcValue(90, 'Inventedville'), 10],
  ]) {
    // Cut into sub-blocks, some in the middle of the name.
    const extension = Buffer.concat([
      text(`\x21\xff\x0b${application}`), Buffer.from([cut]), data.subarray(0, cut), Buffer.from([data.length - cut]), data.subarray(cut), text('\0'),
    ]);
    const cleaned = await assertCleaned(Buffer.concat([gif.subarray(0, at), extension, gif.subarray(at)]), [text('ville')]);
    assert.ok(!cleaned.includes('Inv'));
    assert.equal(cleaned.includes('Example Credit'), data.includes('Example Credit'));
  }
  assertUntouched(await sharp(pattern, { raw: { width: 64, height: 16, channels: 3, pageHeight: 8 } }).gif().toBuffer());
});

await check('TIFF: a location is reported and the file left as it is', async () => {
  assertUntouched(photoTiff(true), 'location-left');
  assertUntouched(photoTiff(false), 'location-left');
  assertUntouched(await picture().withXmp(xmpWithPlace.toString('latin1')).tiff().toBuffer(), 'location-left');
  assertUntouched(await picture().tiff().toBuffer(), 'clean');
  assertUntouched(Buffer.concat([text('II+\0\x08\0\0\0'), Buffer.alloc(100)]), 'unparsed'); // BigTIFF
});

// --- Files that cannot be cleaned ---------------------------------------------------------------------

await check('a location that cannot be removed is reported, never guessed at', () => {
  const block = photoTiff(true);
  // GPSLatitude claiming the bytes of the table holding the orientation.
  const overlapping = tiff(true, [[[0x0112, 3, 1, u16(6, true)], [0x8825, 4, 1, { ifd: 1 }]], [[2, 5, 3, { offset: 8 }]]]);
  const samples = {
    'a JPEG cut inside the segment after its EXIF': withSegments(jpeg, exifSegment(block)).subarray(0, 2 + 10 + block.length + 12),
    'a WebP whose size is wrong': Buffer.concat([text('RIFF\xff\xff\xff\x7fWEBPEXIF'), u32(block.length, true), block]),
    'malformed XMP': withSegments(jpeg, segment(0xe1, Buffer.concat([XMP_HEADER, text('<a exif:GPSLatitude="12,20S" <b>')]))),
    'a GPS value that is also something else': withSegments(jpeg, exifSegment(overlapping)),
    'a GoPro telemetry track': Buffer.from(plainMp4.toString('latin1').replace('avc1\0\0\0\0\0\0', 'gpmd\0\0\0\0\0\0'), 'latin1'),
  };
  for (const [name, sample] of Object.entries(samples)) {
    const { status, buffer } = cleanMedia(sample);
    assert.equal(status, 'location-left', name);
    assert.equal(buffer, sample, name);
    assert.equal(findLocation(sample).location, true, name);
  }
});

await check('a file we cannot read with no sign of a location is left as it is', () => {
  for (const sample of [
    Buffer.alloc(0), text('x'), text('not an image at all'), jpeg.subarray(0, 30), png.subarray(0, 60),
    Buffer.concat([text('RIFF\xff\xff\xff\x7fWEBPVP8 '), Buffer.alloc(40)]),
  ]) assertUntouched(sample, 'unparsed');
});

// --- Hostile input --------------------------------------------------------------------------------

await check('hostile EXIF: cycles, overlong counts and offsets past the end', () => {
  const samples = {
    'an IFD that is its own next': tiff(true, [[[0x0112, 3, 1, u16(6, true)]]], { 0: 0 }),
    'an Exif IFD pointing back': tiff(true, [[[0x8769, 4, 1, { offset: 8 }], [0x014a, 4, 1, { offset: 8 }]]]),
    'a count of 65535': Buffer.concat([text('II*\0'), u32(8, true), u16(65535, true), Buffer.alloc(24)]),
    'a value of 4 GB': tiff(true, [[[0x010e, 2, 0xffffffff, { offset: 8 }]]]),
    'a first IFD past the end': Buffer.concat([text('II*\0'), u32(0xfffffff0, true)]),
    'GPS past the end': tiff(true, [[[0x8825, 4, 1, { offset: 0xfffffff0 }]]]),
  };
  for (const [name, block] of Object.entries(samples)) {
    assert.equal(cleanMedia(withSegments(jpeg, exifSegment(block))).status, 'clean', name);
  }
});

await check('20 MB of each worst case ends quickly', () => {
  const MB = 1024 * 1024;
  const filled = (bytes, size = 20 * MB) => Buffer.alloc(size, Buffer.isBuffer(bytes) ? bytes : text(bytes));
  const box = (type, ...parts) => {
    const body = Buffer.concat(parts);
    return Buffer.concat([u32(body.length + 8), text(type), body]);
  };
  const ftyp = box('ftyp', text('avif\0\0\0\0avifmif1'));
  const manyExtents = box('meta', Buffer.alloc(4),
    box('iinf', Buffer.alloc(4), u16(1), box('infe', Buffer.from([2, 0, 0, 0]), u16(1), u16(0), text('Exif\0'))),
    box('iloc', Buffer.alloc(4), Buffer.from([0, 0]), u16(65535), filled(Buffer.from([0, 1, 0, 0, 0xff, 0xff]), 65535 * 6)));
  const samples = {
    'JPEG starts': Buffer.concat([jpeg, filled('\xff\xd8\xff')]),
    'JPEG scans': Buffer.concat([jpeg, filled('\xff\xd8\xff\xda\0\x02a')]),
    'JPEG segments': Buffer.concat([jpeg.subarray(0, 2), filled('\xff\xe1\0\x02')]),
    'TIFF headers': filled('II*\0\x08\0\0\0'),
    'TIFF headers in every segment': Buffer.concat([jpeg.subarray(0, 2), filled(segment(0xe5, filled('II*\0\x08\0\0\0', 65528)))]),
    'video starts': Buffer.concat([jpeg, filled('\0\0\0\x09ftypx')]),
    'empty boxes': Buffer.concat([ftyp, filled('\0\0\0\x08free')]),
    'empty extents': Buffer.concat([ftyp, manyExtents, filled('\0\0\0\x08mdat')]),
    'nested boxes': Buffer.concat([ftyp, ...Array.from({ length: 5000 }, (_, index) => Buffer.concat([u32((5000 - index) * 8), text('moov')]))]),
    'XML namespaces': Buffer.concat([text('<a '), filled('xmlns:')]),
    'XML attributes': Buffer.concat([text('<a '), filled('b="c" '), text('/>')]),
    'XML nesting': filled('<a>'),
    'XML spaces': Buffer.concat([text('<a'), filled(' ')]),
    'WebM elements': Buffer.concat([Buffer.from('1a45dfa38018538067ff', 'hex'), filled('\xec\x80')]),
    'PNG chunks': Buffer.concat([png.subarray(0, 33), filled(pngChunk('tEXt', text('a\0b')))]),
    'unknown boxes': Buffer.concat([ftyp, filled('\0\0\0\x18abcdxxxxxxxxxxxxxxxx')]),
    'free boxes with something in them': Buffer.concat([ftyp, filled('\0\0\0\x18freexxxxxxxxxxxxxxxx')]),
    'numbers in video data': Buffer.concat([ftyp, text('\0\0\0\0mdat'), filled('0.000,0.000 ')]),
    'loci boxes': Buffer.concat([ftyp, text('\0\0\0\0mdat'), filled('\0\0\x01\0loci\0\0\0\0')]),
    'IPTC starts': Buffer.concat([ftyp, text('\0\0\0\0mdat'), filled('\x1c\x02\x5a\x07\xd0')]),
    'GIF comments': Buffer.concat([text('GIF89a\x01\0\x01\0\0\0\0'), filled('\x21\xfe\x01a\0')]),
    'data: URLs': Buffer.concat([text('<svg a="'), filled(';base64,AAAA'), text('"/>')]),
    'data: URLs in data: URLs': text(`<svg a="data:;base64,${text(`<svg a="data:;base64,${filled('/9j/;base64,', 4 * MB).toString('base64')}"/>`).toString('base64')}"/>`),
    'quoted photo starts': Buffer.concat([ftyp, text('\0\0\0\0mdat'), filled('"/9j/')]),
    'a PNG text bomb': withChunks(png, pngChunk('zTXt', Buffer.concat([text('Raw profile type exif\0\0'), zlib.deflateSync(Buffer.alloc(200 * MB))]))),
  };
  for (const [name, sample] of Object.entries(samples)) {
    const startedAt = process.cpuUsage(); // not the clock: the machine may be busy
    const { status } = cleanMedia(sample);
    const { user, system } = process.cpuUsage(startedAt);
    const elapsed = Math.round((user + system) / 1000);
    console.log(`   ${name}: ${status}, ${elapsed} ms`);
    assert.ok(elapsed < 6000, `${name} took ${elapsed} ms`);
  }
});

await check('a file of tiny parts is read in memory of the order of its size', () => {
  const size = 20 * 1024 * 1024;
  const ftyp = isoBox('ftyp', text('avif\0\0\0\0avifmif1'));
  const element = (id, length) => Buffer.concat([Buffer.from(id, 'hex'), u32(0x10000000 + length)]);
  // [what comes before, the part repeated]: a list of them all took 0.5 to 2 GB.
  const samples = {
    'WebM elements': [Buffer.from('1a45dfa38018538067ff', 'hex'), text('\xec\x80')],
    'WebM tag parts': [Buffer.concat([
      Buffer.from('1a45dfa3801853806701ffffffffffffff', 'hex'), element('1254c367', size + 12), element('7373', size + 6), element('67c8', size),
    ]), text('\xec\x80')],
    'GIF comment sub-blocks': [text('GIF89a\x01\0\x01\0\0\0\0\x21\xfe'), text('\x01a')],
    'GIF image sub-blocks': [text('GIF89a\x01\0\x01\0\0\0\0\x2c\0\0\0\0\x01\0\x01\0\0\x02'), text('\x01a')],
    'boxes in a movie': [Buffer.concat([ftyp, u32(size + 8), text('moov')]), text('\0\0\0\x08free')],
    'media data boxes': [ftyp, text('\0\0\0\x08mdat')],
    'XML attributes': [text('<a '), text('b="c" ')],
  };
  // Each in its own process: this one's memory holds what the checks above left.
  const script = `
    const { cleanMedia } = await import(${JSON.stringify(path.join(import.meta.dir, '../server/utils/media-metadata.js'))});
    const [before, part] = process.argv.slice(-2).map((hex) => Buffer.from(hex, 'hex'));
    const sample = Buffer.concat([before, Buffer.alloc(${size}, part)]);
    const peak = () => process.resourceUsage().maxRSS / (process.platform === 'darwin' ? 1024 * 1024 : 1024);
    const start = peak();
    const { status } = cleanMedia(sample);
    console.log(JSON.stringify({ status, grew: Math.round(peak() - start) }));`;
  const taken = Object.entries(samples).map(([name, parts]) => {
    const { status, grew } = JSON.parse(execFileSync(process.execPath, ['-e', script, ...parts.map((part) => part.toString('hex'))], { encoding: 'utf-8' }));
    console.log(`   ${name}: ${status}, ${grew} MB`);
    return [name, grew];
  });
  assert.deepEqual(taken.filter(([, grew]) => !(grew < 300)), []);
});

await check('6,000 damaged files: never an exception, never a half-cleaned file', () => {
  let state = 105;
  const random = (limit) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % limit;
  };
  const sources = [
    ...['apple.jpg', 'apple.png', 'apple.heic', 'udta.mp4', 'xyz.mov', 'mdta.mp4', 'tags.webm'].map(fixture),
    withSegments(jpeg, exifSegment(photoTiff(true)), segment(0xe1, Buffer.concat([XMP_HEADER, xmpWithPlace]))),
    Buffer.concat([cleanHeic, isoBox('mpvd', fixture('udta.mp4'))]),
    svg(`<image href="data:img/jpeg;base64,${locatedPhoto.toString('base64')}"/>`),
    CARRIERS['a GIF comment'](iptcValue(90, 'Inventedville')),
    photoTiff(true),
  ];
  const statuses = {};
  for (let round = 0; round < 6000; round++) {
    let sample = Buffer.from(sources[round % sources.length]);
    if (round % 5 === 0) sample = sample.subarray(0, random(sample.length));
    else for (let edits = 1 + random(6); edits > 0; edits--) sample[random(sample.length)] = [0, 0xff, 0x7f, random(256)][random(4)];
    const { status, buffer } = cleanMedia(sample);
    statuses[status] = (statuses[status] || 0) + 1;
    if (status === 'cleaned') {
      assert.equal(findLocation(buffer).location, false);
      assert.equal(buffer.length, sample.length);
    } else {
      assert.equal(buffer, sample);
    }
  }
  console.log(`   ${JSON.stringify(statuses)}`);
  assert.ok(statuses.cleaned > 1000 && statuses['location-left'] > 50 && statuses.unparsed > 50, 'the damage reached every outcome');
});

fs.rmSync(tempRoot, { recursive: true, force: true });
finish();
