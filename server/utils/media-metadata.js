/**
 * Private metadata in image and video files: where a photo was taken, the
 * camera's serial numbers and its owner's name (#105). Read by a bounded
 * parser of each container and removed without re-encoding.
 *
 * Every edit is IN PLACE and keeps the length (a value is blanked, an EXIF
 * entry taken out of its table, an MP4 box renamed `free`), because JPEG
 * (MPF), AVIF and MP4 hold offsets that a removed byte would break. The one
 * exception is a compressed PNG text chunk, which is written again; PNG holds
 * no offsets.
 *
 * cleanMedia walks the file three times with the same code: once to look,
 * once to edit a copy, once over the result. The copy is used only when the
 * last walk finds nothing private and everything the walks do not consider
 * private (image data, colour profile, every other EXIF tag) hashes the same.
 *
 * The walks know where private data belongs; hasLocationEvidence knows what a
 * location looks like wherever it is. It has the last word on the whole file:
 * bytes that still look like one are never reported clean.
 *
 * Best effort: it knows the forms cameras, phones, drones and common photo or
 * video software write. One disguised (a photo percent-encoded in an SVG, or
 * with its base64 written as character references) is not looked for.
 *
 * The input is hostile: every length is checked against its container, no
 * structure is followed twice, nesting is capped, and all work (bytes read,
 * entries, boxes, extents) is charged to a budget proportional to the file.
 * Memory too: parts are read one at a time, and where a list of them is
 * needed it has a limit (hold), since a part can be two bytes of the file and
 * a hundred in memory.
 *
 * Kept on purpose: orientation, ICC profile, artist, copyright, credit, and
 * everything else not named here.
 */

import crypto from 'crypto';
import zlib from 'zlib';

/** @typedef {'location'|'serial'|'owner'|'makernote'} PrivateKind */

const MAX_NESTING = 5; // a thumbnail in a photo in an XMP packet, and some
const MAX_XML_DEPTH = 500;
const MAX_BOX_DEPTH = 10;
const MAX_IFDS = 64;
const MAX_INFLATED = 32 * 1024 * 1024;
const EVIDENCE_BUDGET = 4 * 1024 * 1024;
const MAX_HELD = 65536;

/** The file is not what its structure says; never shown to an editor. */
class MediaParseError extends Error {}
const fail = (reason) => {
  throw new MediaParseError(reason);
};
// A RangeError is Buffer's own refusal of a read past the end.
const isParseError = (error) => error instanceof MediaParseError || error instanceof RangeError;

/** Add to a list of parts, up to far more than any real file has in one. */
function hold(list, part) {
  if (list.length >= MAX_HELD) fail('too many parts');
  list.push(part);
}

const latin1 = (buffer, start, end) => buffer.toString('latin1', start, end);
const startsWith = (buffer, start, end, text) => start + text.length <= end && latin1(buffer, start, start + text.length) === text;

/** One walk over one file. */
class Walk {
  constructor(length, mutate) {
    this.mutate = mutate;
    /** @type {Set<PrivateKind>} */
    this.found = new Set();
    /** A location in a part that cannot be edited. */
    this.stuckLocation = false;
    this.kept = crypto.createHash('sha1');
    this.budget = 12 * length + 4 * 1024 * 1024;
    this.evidenceBudget = { left: EVIDENCE_BUDGET };
    this.nesting = 0;
    this.inflated = 0;
    /** Set while only looking for a location in bytes nobody could parse. */
    this.shallow = false;
    /** @type {Array<{start: number, end: number, bytes: Buffer}>} PNG chunks written again */
    this.replacements = [];
  }

  charge(amount) {
    this.budget -= amount;
    if (this.budget < 0) fail('too much work for the size of the file');
  }

  /** Bytes that must come out as they went in. */
  keep(buffer, start, end) {
    this.charge(end - start + 8);
    this.kept.update(`${end - start}:`);
    this.kept.update(buffer.subarray(start, end));
  }

  /** Bytes of no known format: kept, and searched for a location. */
  keepUnknown(buffer, start, end) {
    if (start >= end) return;
    this.keep(buffer, start, end);
    this.search(buffer, start, end);
  }

  /** Look for a location in bytes that will not be edited. */
  search(buffer, start, end) {
    if (this.stuckLocation) return;
    if (hasNamedLocation(buffer, start, end) || hasLocationEvidence(buffer, start, end, this.evidenceBudget)) this.stuckLocation = true;
  }

  /** Walk without editing: a location found is one that stays. */
  readOnly(task) {
    const { found, mutate } = this;
    this.found = new Set();
    this.mutate = false;
    try {
      return task();
    } finally {
      if (this.found.has('location')) this.stuckLocation = true;
      this.found = found;
      this.mutate = mutate;
    }
  }

  /**
   * Padding every reader skips (a `free` box, a Void element): blanked when
   * it still holds a location some tool only hid there.
   */
  padding(buffer, start, end) {
    this.charge(end - start);
    if (!hasNamedLocation(buffer, start, end) && !hasLocationEvidence(buffer, start, end, this.evidenceBudget)) return;
    this.found.add('location');
    if (this.mutate) buffer.fill(0, start, end);
  }

  nested(task) {
    if (this.nesting >= MAX_NESTING) fail('nested too deeply');
    this.nesting++;
    try {
      return task();
    } finally {
      this.nesting--;
    }
  }

  /**
   * Walk a part of the file on its own terms: one that does not parse is
   * unknown bytes, and does not stop the rest being read.
   */
  part(buffer, start, end, walkPart) {
    try {
      this.nested(() => walkPart(this, buffer, start, end));
    } catch (error) {
      if (!isParseError(error) || this.budget < 0) throw error;
      this.keepUnknown(buffer, start, end);
    }
  }
}

/** Whether bytes hold no value: zeros and spaces. */
function isBlank(buffer, start, end) {
  for (let index = start; index < end; index++) {
    if (buffer[index] !== 0 && buffer[index] !== 0x20) return false;
  }
  return true;
}

/** Ranges of a file read as one buffer, and written back after an edit. */
function withGathered(walk, buffer, ranges, task) {
  walk.charge(ranges.reduce((total, [start, end]) => total + end - start, 0));
  const gathered = Buffer.concat(ranges.map(([start, end]) => buffer.subarray(start, end)));
  task(gathered);
  if (!walk.mutate) return;
  let offset = 0;
  for (const [start, end] of ranges) {
    gathered.copy(buffer, start, offset, offset + end - start);
    offset += end - start;
  }
}

// --- EXIF (TIFF) -----------------------------------------------------------

const TIFF_TYPE_SIZES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];
const RATIONAL_TYPES = new Set([5, 10]);
/** Tags whose value is another IFD (or a list of them). */
const IFD_POINTERS = new Set([0x8769 /* Exif */, 0xa005 /* Interop */, 0x014a /* SubIFDs */]);
const GPS_POINTER = 0x8825;
const MAKER_NOTE = 0x927c;
/** @type {Map<number, PrivateKind>} */
const PRIVATE_TAGS = new Map([
  [0xa430, 'owner'], // CameraOwnerName
  [0xa431, 'serial'], // BodySerialNumber
  [0xa435, 'serial'], // LensSerialNumber
  [0xc62f, 'serial'], // CameraSerialNumber
  [0xfde8, 'owner'], // OwnerName, as Adobe Camera Raw wrote it
  [0xfde9, 'serial'],
  [0xfdea, 'serial'],
  [MAKER_NOTE, 'makernote'],
  [0xc634, 'makernote'], // DNGPrivateData: a copy of the maker note
]);
// A maker note is a private format per manufacturer, and Canon, Nikon,
// Panasonic, Fujifilm and others put serial numbers, owner and place names in
// theirs, so it is removed whole. Apple's holds none of those that we know
// of, and Apple's HDR display reads it, so it stays.
const HARMLESS_MAKER_NOTE = 'Apple iOS\0';
/** GPS tags that say where: latitude, longitude, altitude, the destination's, the area's name. */
const GPS_LOCATION_TAGS = new Set([2, 4, 6, 20, 22, 28]);
const LAST_KNOWN_GPS_TAG = 31;

const isTiffHeader = (buffer, start, end) => start + 8 <= end
  && (latin1(buffer, start, start + 4) === 'II*\0' || latin1(buffer, start, start + 4) === 'MM\0*');

/** @param {number} start - the TIFF header; every offset counts from here */
function walkTiff(walk, buffer, start, end) {
  if (!isTiffHeader(buffer, start, end)) fail('no TIFF header');
  const littleEndian = buffer[start] === 0x49;
  const read16 = (at) => (littleEndian ? buffer.readUInt16LE(at) : buffer.readUInt16BE(at));
  const read32 = (at) => (littleEndian ? buffer.readUInt32LE(at) : buffer.readUInt32BE(at));

  /** The entries of the IFD at an offset, or null when there is none there. */
  function readIfd(offset) {
    const at = start + offset;
    if (offset < 8 || at + 2 > end) return null;
    const count = read16(at);
    const tableEnd = at + 2 + count * 12;
    if (tableEnd > end) fail('an IFD runs past its block');
    walk.charge(count * 12 + 2);
    const entries = [];
    for (let index = 0; index < count; index++) {
      const entryAt = at + 2 + index * 12;
      const type = read16(entryAt + 2);
      const size = (TIFF_TYPE_SIZES[type] || 0) * read32(entryAt + 4);
      const inline = size <= 4;
      const valueStart = inline ? entryAt + 8 : start + read32(entryAt + 8);
      entries.push({
        at: entryAt,
        tag: read16(entryAt),
        type,
        inline,
        // Clipped to the block: an overlong value cannot reach the image.
        valueStart: Math.min(valueStart, end),
        valueEnd: Math.min(valueStart + (inline ? 4 : size), end),
        whole: inline || valueStart + size <= end,
      });
    }
    const hasNext = tableEnd + 4 <= end;
    return { at, tableEnd, hasNext, next: hasNext ? read32(tableEnd) : 0, entries };
  }

  const hasValue = ({ type, valueStart, valueEnd }) => {
    walk.charge(valueEnd - valueStart);
    if (!RATIONAL_TYPES.has(type)) return !isBlank(buffer, valueStart, valueEnd);
    // 0/0 and 0/1 are how a camera without a fix fills these in.
    for (let at = valueStart; at + 8 <= valueEnd; at += 8) {
      if (read32(at) !== 0) return true;
    }
    return false;
  };
  const isLocationEntry = (entry) => {
    if (entry.tag > LAST_KNOWN_GPS_TAG) return hasValue(entry);
    if (!GPS_LOCATION_TAGS.has(entry.tag)) return false;
    // GPSAreaInformation starts with eight bytes naming its character set.
    if (entry.tag === 28 && !entry.inline) return hasValue({ ...entry, valueStart: Math.min(entry.valueStart + 8, entry.valueEnd) });
    return hasValue(entry);
  };
  const keepEntry = (entry) => {
    walk.keep(buffer, entry.at, entry.at + 8);
    if (entry.whole) walk.keep(buffer, entry.valueStart, entry.valueEnd);
  };
  const blankValue = (entry) => {
    if (walk.mutate) buffer.fill(0, entry.valueStart, entry.valueEnd);
  };

  /** @type {Map<number, boolean>} GPS IFDs by offset: whether each says where */
  const gpsIfds = new Map();
  /** Whether the GPS IFD says where; blanked whole when it does. */
  function walkGpsIfd(offset) {
    if (gpsIfds.has(offset)) return gpsIfds.get(offset);
    const ifd = readIfd(offset);
    // A search meets bytes that are no EXIF block: only a real GPS table counts.
    const isLocation = Boolean(ifd) && ifd.entries.some(isLocationEntry)
      && (!walk.shallow || ifd.entries.every(({ tag, type }) => tag <= LAST_KNOWN_GPS_TAG && type < TIFF_TYPE_SIZES.length));
    gpsIfds.set(offset, isLocation);
    if (!isLocation) {
      if (ifd && !walk.shallow) ifd.entries.forEach(keepEntry);
      return false;
    }
    walk.found.add('location');
    if (walk.mutate) {
      ifd.entries.forEach(blankValue);
      buffer.fill(0, ifd.at, ifd.hasNext ? ifd.tableEnd + 4 : ifd.tableEnd);
    }
    return true;
  }

  /** @returns {PrivateKind|null} */
  function privateKindOf(entry) {
    const kind = PRIVATE_TAGS.get(entry.tag);
    if (kind === undefined || !hasValue(entry)) return null;
    if (entry.tag === MAKER_NOTE && startsWith(buffer, entry.valueStart, entry.valueEnd, HARMLESS_MAKER_NOTE)) return null;
    return kind;
  }

  const queue = [read32(start + 4)];
  const visited = new Set();
  while (queue.length > 0) {
    const offset = queue.shift();
    if (offset === 0 || visited.has(offset)) continue;
    if (visited.size >= MAX_IFDS) fail('too many IFDs');
    visited.add(offset);
    const ifd = readIfd(offset);
    if (!ifd) continue;
    queue.push(ifd.next);
    const removed = new Set();
    let thumbnailOffset = 0;
    let thumbnailLength = 0;
    for (const entry of ifd.entries) {
      if (entry.tag === GPS_POINTER) {
        if (walkGpsIfd(read32(entry.at + 8))) removed.add(entry);
        else if (!walk.shallow) keepEntry(entry);
        continue;
      }
      if (IFD_POINTERS.has(entry.tag) && entry.whole) {
        for (let at = entry.valueStart; at + 4 <= entry.valueEnd && queue.length <= MAX_IFDS; at += 4) queue.push(read32(at));
      }
      if (walk.shallow) continue;
      const kind = privateKindOf(entry);
      if (kind) {
        walk.found.add(kind);
        blankValue(entry);
        removed.add(entry);
        continue;
      }
      if (entry.tag === 0x0201) thumbnailOffset = read32(entry.at + 8);
      if (entry.tag === 0x0202) thumbnailLength = read32(entry.at + 8);
      const embedded = { 0x02bc: walkXml, 0x83bb: walkIptc, 0x8649: walkPhotoshop }[entry.tag];
      if (embedded && !entry.inline && entry.whole) {
        walk.keep(buffer, entry.at, entry.at + 12);
        walk.part(buffer, entry.valueStart, entry.valueEnd, embedded);
      } else {
        keepEntry(entry);
      }
    }
    const thumbnailStart = start + thumbnailOffset;
    const thumbnailEnd = Math.min(thumbnailStart + thumbnailLength, end);
    if (thumbnailOffset > 0 && startsWith(buffer, thumbnailStart, thumbnailEnd, '\xff\xd8')) {
      walk.part(buffer, thumbnailStart, thumbnailEnd, walkMedia);
    }
    if (walk.mutate && removed.size > 0) removeEntries(ifd, removed);
  }

  /** Close up an IFD's table over its removed entries; no offset changes. */
  function removeEntries(ifd, removed) {
    const remaining = ifd.entries.filter((entry) => !removed.has(entry));
    const tail = ifd.hasNext ? 4 : 0;
    const table = Buffer.alloc(ifd.tableEnd + tail - ifd.at);
    if (littleEndian) table.writeUInt16LE(remaining.length, 0);
    else table.writeUInt16BE(remaining.length, 0);
    remaining.forEach((entry, index) => buffer.copy(table, 2 + index * 12, entry.at, entry.at + 12));
    buffer.copy(table, 2 + remaining.length * 12, ifd.tableEnd, ifd.tableEnd + tail);
    table.copy(buffer, ifd.at);
  }
}

// --- IPTC and Photoshop resources --------------------------------------------

/** IPTC IIM record 2: content location code/name, city, sublocation, state, country code/name. */
const IPTC_LOCATION_DATASETS = new Set([26, 27, 90, 92, 95, 100, 101]);

function walkIptc(walk, buffer, start, end) {
  let at = start;
  while (at + 5 <= end && buffer[at] === 0x1c) {
    walk.charge(5);
    const record = buffer[at + 1];
    const dataset = buffer[at + 2];
    let length = buffer.readUInt16BE(at + 3);
    let valueStart = at + 5;
    if (length & 0x8000) {
      const lengthBytes = length & 0x7fff;
      if (lengthBytes < 1 || lengthBytes > 4 || valueStart + lengthBytes > end) fail('a bad IPTC length');
      length = buffer.readUIntBE(valueStart, lengthBytes);
      valueStart += lengthBytes;
    }
    const valueEnd = valueStart + length;
    if (valueEnd > end) fail('an IPTC value runs past its block');
    if (record === 2 && IPTC_LOCATION_DATASETS.has(dataset)) {
      if (!isBlank(buffer, valueStart, valueEnd)) {
        walk.found.add('location');
        if (walk.mutate) buffer.fill(0x20, valueStart, valueEnd);
      }
    } else {
      walk.keep(buffer, at, valueEnd);
    }
    at = valueEnd;
  }
  walk.keepUnknown(buffer, at, end); // usually a padding byte
}

/** Photoshop image resource blocks (`8BIM`), as in a JPEG's APP13. */
function walkPhotoshop(walk, buffer, start, end) {
  const md5 = (from, to) => crypto.createHash('md5').update(buffer.subarray(from, to)).digest();
  let at = start;
  let iptc = null;
  let digestAt = null;
  while (at + 12 <= end && /^(8BIM|PHUT|DCSR|AgHg|MeSa)$/.test(latin1(buffer, at, at + 4))) {
    const id = buffer.readUInt16BE(at + 4);
    const nameLength = buffer[at + 6] + 1;
    const sizeAt = at + 6 + nameLength + (nameLength % 2);
    if (sizeAt + 4 > end) fail('a truncated Photoshop resource');
    const dataStart = sizeAt + 4;
    const dataEnd = dataStart + buffer.readUInt32BE(sizeAt);
    if (dataEnd > end) fail('a Photoshop resource runs past its block');
    walk.keep(buffer, at, dataStart);
    if (id === 0x0404) {
      iptc = { start: dataStart, end: dataEnd, md5: md5(dataStart, dataEnd) };
      walk.charge(dataEnd - dataStart);
      walk.part(buffer, dataStart, dataEnd, walkIptc);
    } else if (id === 0x0425 && dataEnd - dataStart === 16) {
      digestAt = dataStart;
    } else if ((id === 0x0422 || id === 0x0423) && isTiffHeader(buffer, dataStart, dataEnd)) {
      walk.part(buffer, dataStart, dataEnd, walkTiff);
    } else if (id === 0x0424) {
      walk.part(buffer, dataStart, dataEnd, walkXml);
    } else if ((id === 0x0409 || id === 0x040c) && startsWith(buffer, dataStart + 28, dataEnd, '\xff\xd8')) {
      walk.keep(buffer, dataStart, dataStart + 28);
      walk.part(buffer, dataStart + 28, dataEnd, walkMedia);
    } else {
      walk.keepUnknown(buffer, dataStart, dataEnd);
    }
    at = Math.min(dataEnd + ((dataEnd - dataStart) % 2), end);
  }
  walk.keepUnknown(buffer, at, end);
  // The digest of the IPTC block says whether the XMP copy of it is current:
  // one that was true stays true.
  if (digestAt !== null && walk.mutate && iptc && iptc.md5.equals(buffer.subarray(digestAt, digestAt + 16))) {
    md5(iptc.start, iptc.end).copy(buffer, digestAt);
  }
}

// --- XMP, and SVG ------------------------------------------------------------

/** Namespaces whose City, State, Country and so on are where the photo was taken. */
const PLACE_NAMESPACE = /photoshop\/1\.0|Iptc4xmp|DynamicMedia/i;
const PLACE_PREFIX = /^(photoshop|Iptc4xmpCore|Iptc4xmpExt|xmpDM)$/i;
const PLACE_NAMES = new Set([
  'location', 'locationcreated', 'locationshown', 'locationid', 'locationname', 'sublocation', 'city', 'state',
  'provincestate', 'country', 'countrycode', 'countryname', 'worldregion', 'shotlocation',
]);
/** GPS properties that say nothing about where. */
const GPS_WITHOUT_LOCATION = /^gps(versionid|timestamp|datestamp|mapdatum|measuremode|satellites|status|dop|differential|hpositioningerror|processingmethod|altituderef|speedref|trackref|imgdirectionref)$/;

/**
 * What a namespaced XML name holds, or null.
 * @param {string} name - `prefix:local`
 * @param {Map<string, string>} namespaces - prefix -> URI, as declared
 * @returns {PrivateKind|null}
 */
function xmlNameKind(name, namespaces) {
  const colon = name.indexOf(':');
  if (colon < 1 || name.length > 100) return null;
  const prefix = name.slice(0, colon);
  if (prefix === 'xmlns') return null; // declares one; names nothing
  const local = name.slice(colon + 1).toLowerCase();
  if (local.startsWith('gps')) return GPS_WITHOUT_LOCATION.test(local) ? null : 'location';
  if (local === 'latitude' || local === 'longitude' || local === 'absolutealtitude') return 'location';
  if (local.endsWith('serialnumber')) return 'serial';
  if (local === 'ownername' || local === 'cameraownername') return 'owner';
  if (local === 'makernote') return 'makernote';
  const uri = namespaces.get(prefix) || '';
  if ((local === 'lat' || local === 'long' || local === 'lon') && (prefix === 'geo' || uri.includes('2003/01/geo'))) return 'location';
  if (PLACE_NAMES.has(local) && (PLACE_NAMESPACE.test(uri) || PLACE_PREFIX.test(prefix))) return 'location';
  return null;
}

/** Base64 of a JPEG, PNG, WebP or ISO media file. */
const BASE64_MEDIA = /^(\/9j\/|iVBORw|UklGR|AAAA.{4}0eX)/;
/** Where a data: URL's base64 starts, whatever type it claims. */
const DATA_URL = /;\s*base64\s*,/gi;

/**
 * An XMP packet (or an SVG) by its tags: a private property is blanked with
 * spaces, whether an attribute or an element with all its content, which
 * leaves well-formed XML of the same length. A photo embedded as base64 (an
 * XMP thumbnail, a depth photo's original, an SVG's <image>) is walked too.
 */
function walkXml(walk, buffer, start, blockEnd) {
  walk.charge(blockEnd - start);
  if (UTF16_START.test(latin1(buffer, start, Math.min(start + 64, blockEnd)))) return walkUtf16Xml(walk, buffer, start, blockEnd);
  let end = blockEnd;
  while (end > start && buffer[end - 1] === 0) end--; // padding
  if (buffer.subarray(start, end).includes(0)) fail('a zero in XML');
  const text = latin1(buffer, start, end);
  const namespaces = new Map();
  /** @type {Array<{name: string, start: number}>} */
  const open = [];
  /** The outermost private element being read. */
  let secret = null;
  const attributePattern = /\s*([^\s=/>"'<]+)\s*=\s*("[^"<]*"|'[^'<]*')/y;
  const skipPast = (terminator, from) => {
    const at = text.indexOf(terminator, from);
    if (at === -1) fail('unterminated XML');
    return at + terminator.length;
  };
  const blank = (from, to, kind) => {
    walk.found.add(kind);
    if (walk.mutate) buffer.fill(0x20, start + from, start + to);
  };
  const walkBase64 = (from, to) => {
    walkEncodedText(walk, buffer, start + from, start + to, { isDigit: isBase64Digit, encoding: 'base64', skipEntities: true }, walkMedia);
  };
  /** Text, an attribute's value, a comment or CDATA: XMP's bare base64, or any number of data: URLs. */
  const walkValue = (from, to) => {
    if (to - from < 64) return;
    while (from < to && /\s/.test(text[from])) from++;
    if (BASE64_MEDIA.test(text.slice(from, from + 16))) return walkBase64(from, to);
    const value = text.slice(from, to);
    for (const match of value.matchAll(DATA_URL)) {
      const dataStart = from + match.index + match[0].length;
      const dataEnd = base64End(buffer, start + dataStart, start + to) - start;
      if (dataEnd - dataStart >= 64 && text[dataEnd] !== '%') walkBase64(dataStart, dataEnd); // %2B: not all of it
    }
    return undefined;
  };

  let at = 0;
  while (at < text.length) {
    const tagStart = text.indexOf('<', at);
    const textEnd = tagStart === -1 ? text.length : tagStart;
    if (secret) {
      if (!secret.hasValue && text.slice(at, textEnd).trim() !== '') secret.hasValue = true;
    } else {
      walkValue(at, textEnd);
    }
    if (tagStart === -1) break;
    if (text.startsWith('<!--', tagStart)) {
      at = skipPast('-->', tagStart + 4);
      if (!secret) walkValue(tagStart + 4, at - 3);
    } else if (text.startsWith('<![CDATA[', tagStart)) {
      at = skipPast(']]>', tagStart + 9);
      if (!secret) walkValue(tagStart + 9, at - 3);
      if (secret && at - tagStart > 12) secret.hasValue = true;
    } else if (text[tagStart + 1] === '?') {
      at = skipPast('?>', tagStart + 2);
    } else if (text[tagStart + 1] === '!') {
      at = skipPast('>', tagStart);
      if (text.slice(tagStart, at).includes('[')) at = skipPast('>', skipPast(']', tagStart));
    } else if (text[tagStart + 1] === '/') {
      at = skipPast('>', tagStart);
      const element = open.pop();
      if (!element || element.name !== text.slice(tagStart + 2, at - 1).trim()) fail('mismatched XML tags');
      if (secret && open.length < secret.depth) {
        if (secret.hasValue) blank(element.start, at, secret.kind);
        secret = null;
      }
    } else {
      let nameEnd = tagStart + 1;
      while (nameEnd < text.length && !/[\s/><]/.test(text[nameEnd])) nameEnd++;
      const name = text.slice(tagStart + 1, nameEnd);
      if (name === '') fail('an unnamed XML tag');
      const attributes = [];
      at = nameEnd;
      for (;;) {
        attributePattern.lastIndex = at;
        const match = attributePattern.exec(text);
        if (!match) break;
        at = attributePattern.lastIndex;
        const value = match[2].slice(1, -1);
        hold(attributes, { name: match[1], value, start: at - match[0].trimStart().length, end: at });
        if (match[1].startsWith('xmlns:')) namespaces.set(match[1].slice(6), value);
        if (namespaces.size > MAX_HELD) fail('too many namespaces');
      }
      while (/\s/.test(text[at] || '')) at++;
      const selfClosing = text[at] === '/';
      if (selfClosing) at++;
      if (text[at] !== '>') fail('a malformed XML tag');
      at++;
      const hasContent = attributes.some((attribute) => attribute.value.trim() !== '' && !/^(xmlns|xml:|rdf:parseType)/.test(attribute.name));
      const kind = secret ? null : xmlNameKind(name, namespaces);
      if (secret) {
        if (hasContent) secret.hasValue = true;
      } else if (kind && !selfClosing) {
        secret = { kind, depth: open.length + 1, hasValue: hasContent };
      } else if (kind) {
        if (hasContent) blank(tagStart, at, kind);
      } else {
        for (const attribute of attributes) {
          const attributeKind = xmlNameKind(attribute.name, namespaces);
          if (attributeKind && attribute.value.trim() !== '') blank(attribute.start, attribute.end, attributeKind);
          else walkValue(attribute.end - 1 - attribute.value.length, attribute.end - 1);
        }
      }
      if (!selfClosing) {
        if (open.length >= MAX_XML_DEPTH) fail('XML nested too deeply');
        open.push({ name, start: tagStart });
      }
    }
  }
  if (open.length > 0) fail('unclosed XML tags');
  return undefined;
}

/** A byte order mark, or a < two bytes wide, after any white space. */
const UTF16_START = /^(\xff\xfe|\xfe\xff|(\s\0)*<\0|(\0\s)*\0<)/;

/** XML in UTF-16, read a byte a character; one Latin-1 lacks is read as `?`. */
function walkUtf16Xml(walk, buffer, start, end) {
  const low = buffer[start] === 0 || buffer[start] === 0xfe ? 1 : 0;
  const narrow = Buffer.alloc((end - start) >> 1);
  const read = (at) => (buffer[at + 1 - low] === 0 ? buffer[at + low] : 0x3f);
  for (let index = 0; index < narrow.length; index++) narrow[index] = read(start + index * 2);
  walk.part(narrow, 0, narrow.length, walkXml);
  if (!walk.mutate) return;
  for (let index = 0; index < narrow.length; index++) {
    const at = start + index * 2;
    if (narrow[index] === read(at)) continue;
    buffer[at + low] = narrow[index];
    buffer[at + 1 - low] = 0;
  }
}

/**
 * Text that encodes a file, with line breaks (or anything that is not a
 * digit) skipped: decoded, walked and, if that changed it, written back
 * character for character.
 */
function walkEncodedText(walk, buffer, start, end, { isDigit, encoding, skipEntities = false }, walkDecoded) {
  walk.charge((end - start) * 2);
  /** Call back with each digit's position, in order. */
  const eachDigit = (visit) => {
    for (let at = start; at < end; at++) {
      if (skipEntities && buffer[at] === 0x26) { // &#xA; between lines of base64
        const semicolon = buffer.subarray(at, Math.min(at + 8, end)).indexOf(0x3b);
        if (semicolon === -1) fail('a bare & in encoded data');
        at += semicolon;
      } else if (isDigit(buffer[at])) {
        visit(at);
      }
    }
  };
  const digits = Buffer.alloc(end - start);
  let count = 0;
  eachDigit((at) => { digits[count++] = buffer[at]; });
  const decoded = Buffer.from(digits.toString('latin1', 0, count), encoding);
  const before = walk.mutate ? Buffer.from(decoded) : decoded;
  walk.part(decoded, 0, decoded.length, walkDecoded);
  if (!walk.mutate || decoded.equals(before)) return;
  const encoded = decoded.toString(encoding).replace(/=+$/, '');
  let index = 0;
  eachDigit((at) => {
    if (index < encoded.length) buffer[at] = encoded.charCodeAt(index++);
  });
}

const isBase64Digit = (byte) => (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5a)
  || (byte >= 0x61 && byte <= 0x7a) || byte === 0x2b || byte === 0x2f;
/** Where a run of base64 ends: line breaks, padding and escapes (&#10;) belong to it. */
function base64End(buffer, start, end) {
  let at = start;
  while (at < end && (isBase64Digit(buffer[at]) || BASE64_FILLER.has(buffer[at]))) at++;
  return at;
}
const BASE64_FILLER = new Set(Buffer.from(' \t\r\n=&#;'));
const isHexDigit = (byte) => (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x46) || (byte >= 0x61 && byte <= 0x66);

// --- A metadata block of any of the above --------------------------------------

const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';
const EXTENDED_XMP_HEADER = 'http://ns.adobe.com/xmp/extension/\0';
const PHOTOSHOP_HEADER = 'Photoshop 3.0\0';
const looksLikeXml = (buffer, start, end) => /^(\xef\xbb\xbf|\xff\xfe|\xfe\xff)?[\s\0]*</.test(latin1(buffer, start, Math.min(start + 64, end)));

function walkProfile(walk, buffer, start, end) {
  if (startsWith(buffer, start, end, 'Exif\0') && isTiffHeader(buffer, start + 6, end)) return walkTiff(walk, buffer, start + 6, end);
  if (isTiffHeader(buffer, start, end)) return walkTiff(walk, buffer, start, end);
  if (startsWith(buffer, start, end, XMP_HEADER)) return walkXml(walk, buffer, start + XMP_HEADER.length, end);
  if (startsWith(buffer, start, end, PHOTOSHOP_HEADER)) return walkPhotoshop(walk, buffer, start + PHOTOSHOP_HEADER.length, end);
  if (startsWith(buffer, start, end, '8BIM')) return walkPhotoshop(walk, buffer, start, end);
  if (startsWith(buffer, start, end, '\x1c')) return walkIptc(walk, buffer, start, end);
  if (looksLikeXml(buffer, start, end)) return walkXml(walk, buffer, start, end);
  return walk.keepUnknown(buffer, start, end);
}

// --- JPEG ----------------------------------------------------------------------

const EXTENDED_XMP_PREAMBLE = EXTENDED_XMP_HEADER.length + 32 + 4 + 4;

/** @returns {number} where the image ends (after EOI, or `end`) */
function walkJpeg(walk, buffer, start, end) {
  if (!startsWith(buffer, start, end, '\xff\xd8')) fail('no JPEG start');
  const xmpPackets = [];
  /** @type {Map<string, Array<{start: number, end: number}>>} by GUID */
  const extendedXmp = new Map();
  const photoshop = [];
  /** @type {Array<Array<[number, number]>>} EXIF blocks, each as its segments */
  const exifBlocks = [];
  let at = start + 2;
  while (at < end) {
    // Decoders skip stray bytes to the next marker.
    let markerAt = buffer.indexOf(0xff, at);
    if (markerAt === -1 || markerAt > end) markerAt = end;
    if (markerAt > at) walk.keepUnknown(buffer, at, markerAt);
    at = markerAt;
    while (at < end && buffer[at] === 0xff) at++;
    if (at >= end) break;
    const marker = buffer[at++];
    walk.charge(16);
    if (marker === 0xd9) break;
    if (marker <= 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (at + 2 > end) fail('a truncated JPEG segment');
    const segmentEnd = at + buffer.readUInt16BE(at);
    if (segmentEnd < at + 2 || segmentEnd > end) fail('a JPEG segment runs past the file');
    const dataStart = at + 2;
    if (marker === 0xe1 && startsWith(buffer, dataStart, segmentEnd, EXTENDED_XMP_HEADER)) {
      if (dataStart + EXTENDED_XMP_PREAMBLE > segmentEnd) fail('truncated extended XMP');
      const guidAt = dataStart + EXTENDED_XMP_HEADER.length;
      const guid = latin1(buffer, guidAt, guidAt + 32);
      if (!extendedXmp.has(guid)) extendedXmp.set(guid, []);
      if (extendedXmp.size > MAX_IFDS) fail('too many extended XMP packets');
      hold(extendedXmp.get(guid), { start: dataStart, end: segmentEnd });
    } else if (marker === 0xe1 && startsWith(buffer, dataStart, segmentEnd, 'Exif\0') && isTiffHeader(buffer, dataStart + 6, segmentEnd)) {
      hold(exifBlocks, [[dataStart + 6, segmentEnd]]);
    } else if (marker === 0xe1 && startsWith(buffer, dataStart, segmentEnd, 'Exif\0') && exifBlocks.length > 0) {
      // No header of its own: a block over 64 KB, going on from the last segment.
      hold(exifBlocks[exifBlocks.length - 1], [Math.min(dataStart + 6, segmentEnd), segmentEnd]);
    } else if (marker === 0xe1) {
      if (startsWith(buffer, dataStart, segmentEnd, XMP_HEADER)) hold(xmpPackets, [dataStart, segmentEnd]);
      walk.part(buffer, dataStart, segmentEnd, walkProfile);
    } else if (marker === 0xed && startsWith(buffer, dataStart, segmentEnd, PHOTOSHOP_HEADER)) {
      hold(photoshop, [dataStart + PHOTOSHOP_HEADER.length, segmentEnd]);
    } else if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      walk.keepUnknown(buffer, at - 1, segmentEnd);
    } else {
      walk.keep(buffer, at - 1, segmentEnd);
    }
    at = segmentEnd;
    if (marker !== 0xda) continue;
    // Entropy-coded data, up to a marker that is not stuffing or a restart.
    const scanStart = at;
    for (;;) {
      at = buffer.indexOf(0xff, at);
      if (at === -1 || at + 1 >= end) {
        at = end; // cut short: browsers draw what there is
        break;
      }
      const following = buffer[at + 1];
      if (following !== 0x00 && !(following >= 0xd0 && following <= 0xd7)) break;
      at += 2;
    }
    walk.keep(buffer, scanStart, at);
  }

  for (const segments of exifBlocks) {
    if (segments.length === 1) walk.part(buffer, ...segments[0], walkTiff);
    else withGathered(walk, buffer, segments, (gathered) => walk.part(gathered, 0, gathered.length, walkTiff));
  }
  if (photoshop.length > 0) {
    // Resources may run on from one APP13 segment into the next.
    withGathered(walk, buffer, photoshop, (gathered) => walk.part(gathered, 0, gathered.length, walkPhotoshop));
  }
  for (const [guid, chunks] of extendedXmp) walkExtendedXmp(walk, buffer, guid, chunks, xmpPackets);
  return at;
}

/**
 * One extended XMP packet, split over segments at any byte. It is named by
 * the MD5 of its text, in every segment and in the main packet's
 * xmpNote:HasExtendedXMP, so an edited one is renamed in both.
 */
function walkExtendedXmp(walk, buffer, guid, chunks, xmpPackets) {
  const headerLength = EXTENDED_XMP_HEADER.length;
  const parts = chunks.map((chunk) => ({
    offset: buffer.readUInt32BE(chunk.start + headerLength + 36),
    start: chunk.start + EXTENDED_XMP_PREAMBLE,
    end: chunk.end,
  })).sort((first, second) => first.offset - second.offset);
  // One with a missing or repeated piece is no XML, so a location in it is
  // found by its look.
  let newGuid = guid;
  withGathered(walk, buffer, parts.map((part) => [part.start, part.end]), (gathered) => {
    const before = walk.mutate ? Buffer.from(gathered) : gathered;
    walk.part(gathered, 0, gathered.length, walkXml);
    if (!gathered.equals(before)) newGuid = crypto.createHash('md5').update(gathered).digest('hex').toUpperCase();
  });
  if (newGuid === guid) return;
  for (const chunk of chunks) buffer.write(newGuid, chunk.start + headerLength, 'latin1');
  for (const [start, end] of xmpPackets) {
    const at = buffer.subarray(start, end).indexOf(guid, 0, 'latin1');
    if (at !== -1) buffer.write(newGuid, start + at, 'latin1');
  }
}

/**
 * What follows a complete JPEG or HEIC, or fills a box of no known type: the
 * other images of an MPF file (a preview, a gain map), a motion photo's MP4,
 * a manufacturer's trailer.
 */
function walkTrailer(walk, wholeBuffer, start, end) {
  const buffer = wholeBuffer.subarray(0, end); // no search looks past the end
  let gapStart = start;
  let at = start;
  let nextJpeg = start - 1;
  let nextVideo = start - 1;
  while (at < end) {
    if (nextJpeg !== -1 && nextJpeg < at) nextJpeg = buffer.indexOf('ffd8ff', at, 'hex');
    if (nextVideo !== -1 && nextVideo < at) {
      const typeAt = buffer.indexOf('ftyp', at + 4, 'latin1');
      nextVideo = typeAt === -1 ? -1 : typeAt - 4;
    }
    const candidates = [nextJpeg, nextVideo].filter((position) => position >= at && position < end);
    if (candidates.length === 0) break;
    const candidate = Math.min(...candidates);
    let candidateEnd = candidate;
    walk.charge(1024); // runs out before a file of false starts does
    try {
      candidateEnd = walk.nested(() => (candidate === nextJpeg ? walkJpeg : walkBoxes)(walk, buffer, candidate, end));
    } catch (error) {
      if (!isParseError(error) || walk.budget < 0) throw error;
    }
    if (candidateEnd > candidate) {
      walk.keepUnknown(buffer, gapStart, candidate);
      gapStart = candidateEnd;
      at = candidateEnd;
    } else {
      at = candidate + 1;
    }
  }
  walk.keepUnknown(buffer, gapStart, end);
}

// --- PNG -----------------------------------------------------------------------

const PNG_SIGNATURE = '\x89PNG\r\n\x1a\n';
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value;
});
/** PNG's checksum (zlib.crc32 is missing from older Buns). */
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
const pngChunk = (type, data) => {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'latin1');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, data.length + 8)), data.length + 8);
  return chunk;
};

function walkPng(walk, buffer, start, end) {
  let at = start + PNG_SIGNATURE.length;
  while (at < end) {
    if (at + 12 > end) fail('a truncated PNG chunk');
    const chunkStart = at;
    const dataStart = at + 8;
    const dataEnd = dataStart + buffer.readUInt32BE(at);
    if (dataEnd + 4 > end) fail('a PNG chunk runs past the file');
    const type = latin1(buffer, at + 4, dataStart);
    at = dataEnd + 4;
    if (type === 'eXIf' || type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const before = walk.mutate ? Buffer.from(buffer.subarray(dataStart, dataEnd)) : null;
      if (type === 'eXIf') walk.part(buffer, dataStart, dataEnd, walkProfile);
      else walkPngText(walk, buffer, type, chunkStart, dataStart, dataEnd);
      if (before && !before.equals(buffer.subarray(dataStart, dataEnd))) {
        pngChunk(type, buffer.subarray(dataStart, dataEnd)).copy(buffer, chunkStart);
      }
    } else if (/^[A-Z]/.test(type) || type === 'fdAT') {
      walk.keep(buffer, chunkStart, at); // image data
    } else {
      walk.keepUnknown(buffer, chunkStart, at);
    }
    if (type === 'IEND') break;
  }
  walk.keepUnknown(buffer, at, end);
}

function walkPngText(walk, buffer, type, chunkStart, dataStart, dataEnd) {
  const keywordLength = buffer.subarray(dataStart, Math.min(dataStart + 80, dataEnd)).indexOf(0);
  if (keywordLength === -1) return walk.keepUnknown(buffer, dataStart, dataEnd);
  const keyword = latin1(buffer, dataStart, dataStart + keywordLength);
  let textStart = dataStart + keywordLength + 1;
  let compressed = false;
  if (type === 'zTXt') {
    compressed = true;
    textStart += 1;
  } else if (type === 'iTXt') {
    compressed = buffer[textStart] === 1;
    textStart += 2;
    for (let field = 0; field < 2; field++) { // language tag, translated keyword
      const length = buffer.subarray(Math.min(textStart, dataEnd), dataEnd).indexOf(0);
      if (length === -1) return walk.keepUnknown(buffer, dataStart, dataEnd);
      textStart += length + 1;
    }
  }
  if (textStart > dataEnd) return walk.keepUnknown(buffer, dataStart, dataEnd);
  const kind = xmlNameKind(/^\w+$/.test(keyword) ? `png:${keyword}` : keyword, new Map());
  const isXmp = keyword === 'XML:com.adobe.xmp';
  const isRawProfile = keyword.startsWith('Raw profile type ');
  const isKnown = Boolean(kind) || isXmp || isRawProfile;
  if (!isKnown && !compressed) return walk.keepUnknown(buffer, dataStart, dataEnd);
  walk.keep(buffer, dataStart, textStart);

  const walkText = (text, from, to) => {
    if (kind) {
      if (isBlank(text, from, to)) return;
      walk.found.add(kind);
      if (walk.mutate) text.fill(0x20, from, to);
    } else {
      walk.part(text, from, to, isXmp ? walkXml : walkRawProfile);
    }
  };
  if (!compressed) return walkText(buffer, textStart, dataEnd);

  let text;
  try {
    text = zlib.inflateSync(buffer.subarray(textStart, dataEnd), { maxOutputLength: Math.max(MAX_INFLATED - walk.inflated, 1) });
  } catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') fail('compressed text of a size no photo has');
    return walk.keep(buffer, textStart, dataEnd); // no reader gets a location out of it either
  }
  walk.inflated += text.length;
  // Paid for by the cap above, not by the size of the compressed file.
  walk.budget += 12 * text.length;
  if (!isKnown) {
    // With its keyword, as an uncompressed one is searched.
    walk.keep(buffer, textStart, dataEnd);
    text = Buffer.concat([buffer.subarray(dataStart, dataStart + keywordLength + 1), text]);
    return walk.search(text, 0, text.length);
  }
  const before = walk.mutate ? Buffer.from(text) : text;
  walkText(text, 0, text.length);
  if (text.equals(before)) return;
  if (walk.nesting > 0) fail('an embedded PNG that would change length');
  const data = Buffer.concat([buffer.subarray(dataStart, textStart), zlib.deflateSync(text)]);
  hold(walk.replacements, { start: chunkStart, end: dataEnd + 4, bytes: pngChunk(type, data) });
}

/** ImageMagick's way of keeping a profile in PNG text: a name, a length, then hex. */
function walkRawProfile(walk, buffer, start, end) {
  const header = /^\s*[\w-]{1,20}\s+\d{1,10}\s/.exec(latin1(buffer, start, Math.min(start + 80, end)));
  if (!header) return walk.keepUnknown(buffer, start, end);
  return walkEncodedText(walk, buffer, start + header[0].length, end, { isDigit: isHexDigit, encoding: 'hex' }, walkProfile);
}

// --- WebP and GIF ----------------------------------------------------------------

function walkWebp(walk, buffer, start, end) {
  const riffEnd = start + 8 + buffer.readUInt32LE(start + 4);
  if (riffEnd > end) fail('a truncated WebP');
  let at = start + 12;
  while (at + 8 <= riffEnd) {
    const type = latin1(buffer, at, at + 4);
    const dataStart = at + 8;
    const dataEnd = dataStart + buffer.readUInt32LE(at + 4);
    if (dataEnd > riffEnd) fail('a WebP chunk runs past the file');
    if (type === 'EXIF' || type === 'XMP ') walk.part(buffer, dataStart, dataEnd, walkProfile);
    else if (/^(VP8[ LX]|ALPH|ANIM|ANMF|ICCP)$/.test(type)) walk.keep(buffer, at, dataEnd);
    else walk.keepUnknown(buffer, at, dataEnd);
    at = dataEnd + ((dataEnd - dataStart) % 2);
  }
  walk.keepUnknown(buffer, Math.min(at, end), end);
}

/**
 * A GIF by its blocks. XMP sits raw in its application extension, ending in a
 * fixed 258-byte trailer; every other extension is cut into sub-blocks of up
 * to 255 bytes (ImageMagick keeps IPTC and EXIF in such ones).
 */
function walkGif(walk, buffer, start, end) {
  const xmpHeader = '\x21\xff\x0bXMP DataXMP';
  const colourTableLength = (flags) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  let keptTo = start;
  const keepTo = (position) => {
    walk.keep(buffer, keptTo, position);
    keptTo = position;
  };
  /** The sub-blocks at a position: their data, if it is wanted, and where the zero after them ends. */
  const subBlocks = (from, isText) => {
    const ranges = [];
    let position = from;
    while (position < end && buffer[position] !== 0) {
      walk.charge(16);
      if (isText) hold(ranges, [position + 1, position + 1 + buffer[position]]);
      position += 1 + buffer[position];
    }
    return position < end ? { ranges, end: position + 1 } : null;
  };
  let at = start + 13;
  if (at <= end) at += colourTableLength(buffer[start + 10]);
  while (at + 2 < end) {
    if (startsWith(buffer, at, end, xmpHeader)) {
      const packetStart = at + xmpHeader.length;
      const packetEnd = buffer.subarray(0, end).indexOf('01fffefdfc', packetStart, 'hex');
      if (packetEnd === -1) fail('GIF metadata with no end');
      keepTo(packetStart);
      walk.part(buffer, packetStart, packetEnd, walkXml);
      keptTo = packetEnd;
      at = packetEnd + 258;
      continue;
    }
    const introducer = buffer[at];
    const isExtension = introducer === 0x21;
    if (!isExtension && introducer !== 0x2c) break;
    if (!isExtension && at + 11 > end) break;
    walk.charge(64); // for a file of nothing but empty comments
    const isText = isExtension && (buffer[at + 1] === 0xff || buffer[at + 1] === 0xfe);
    const blocks = subBlocks(isExtension ? at + 2 : at + 11 + colourTableLength(buffer[at + 9]), isText);
    if (!blocks) break;
    // An application extension's first sub-block names the application.
    const data = buffer[at + 1] === 0xff ? blocks.ranges.slice(1) : blocks.ranges;
    if (isText && data.length > 0) {
      keepTo(data[0][0]);
      withGathered(walk, buffer, data, (gathered) => walk.part(gathered, 0, gathered.length, walkProfile));
      keptTo = blocks.end;
    }
    at = blocks.end;
  }
  // The trailer byte and what follows it, or a GIF cut short.
  at = Math.min(at, end);
  keepTo(Math.max(at, keptTo));
  walk.keepUnknown(buffer, keptTo, end);
}

// --- ISO media: MP4, MOV, AVIF, HEIC -------------------------------------------------

const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'moof', 'traf', 'mvex']);
/** Boxes at the top of a file that walkBox reads, or that hold only tables. */
const KNOWN_FILE_BOXES = new Set([
  'ftyp', 'styp', 'moov', 'moof', 'meta', 'udta', 'uuid', 'free', 'skip', 'wide', 'sidx', 'ssix', 'mfra', 'pdin', 'prft', 'emsg',
]);
const XMP_UUID = 'be7acfcb97a942e89c71999491e3afac';
/** @type {Map<string, PrivateKind>} user data boxes */
const PRIVATE_BOXES = new Map([['\xa9xyz', 'location'], ['loci', 'location'], ['CAME', 'serial'], ['SNum', 'serial']]);
/** Tracks that record a position with every frame (Android, GoPro, DJI). */
const POSITION_TRACKS = new Set(['camm', 'gpmd', 'djmd']);

/** What a metadata key names (`com.apple.quicktime.location.ISO6709`, ffmpeg's `location-eng`), or null. */
function mediaKeyKind(key) {
  if (key.length > 200) return null;
  if (/(^|[^a-z])(location|gps|latitude|longitude)/i.test(key)) return 'location';
  if (/serial([^a-z]?number)?$/i.test(key)) return 'serial';
  if (/owner[^a-z]?name$/i.test(key)) return 'owner';
  return null;
}

/** The box at a position, or null when there is none. */
function readBox(buffer, at, end) {
  if (at + 8 > end) return null;
  let size = buffer.readUInt32BE(at);
  let headerLength = 8;
  if (size === 1) {
    if (at + 16 > end) return null;
    size = Number(buffer.readBigUInt64BE(at + 8));
    headerLength = 16;
  } else if (size === 0) {
    size = end - at;
  }
  if (size < headerLength) return null;
  return { type: latin1(buffer, at + 4, at + 8), at, start: at + headerLength, end: at + size };
}

/**
 * The boxes inside a box; a remainder that starts none is unknown bytes
 * (unless the caller accounts for the whole box itself).
 */
function childBoxes(walk, buffer, start, end, { keepRemainder = true } = {}) {
  const boxes = [];
  let at = start;
  while (at < end) {
    walk.charge(16);
    // QuickTime ends user data with a zero.
    const box = at + 4 <= end && buffer.readUInt32BE(at) === 0 ? null : readBox(buffer, at, end);
    if (!box) break;
    if (box.end > end) fail('a box runs past its container');
    hold(boxes, box);
    at = box.end;
  }
  if (keepRemainder) walk.keepUnknown(buffer, at, end);
  return boxes;
}

const isFreeBox = ({ type }) => type === 'free' || type === 'skip' || type === 'wide';

/** Turn a box into free space, which every reader skips. */
function freeBox(walk, buffer, box) {
  if (!walk.mutate) return;
  buffer.write('free', box.at + 4, 'latin1');
  buffer.fill(0, box.start, box.end);
}

/** @returns {number} where the boxes end */
function walkBoxes(walk, buffer, start, end) {
  const mediaData = [];
  /** Metadata items' ranges inside the media data (AVIF, HEIC). */
  const itemRanges = [];
  let at = start;
  while (at < end) {
    walk.charge(16);
    const box = readBox(buffer, at, end);
    if (!box || !/^[\x20-\x7e\xa9]{4}$/.test(box.type)) break;
    if (box.type === 'ftyp' && at !== start) break; // another file follows
    if (box.end > end) {
      if (box.type === 'moov' || box.type === 'meta') fail('a box runs past the file');
      if (box.type !== 'mdat') break; // not a box: a manufacturer's trailer
      box.end = end; // cut short: players show what there is
    }
    if (box.type === 'mdat') hold(mediaData, [box.start, box.end]);
    else if (!KNOWN_FILE_BOXES.has(box.type)) {
      // `mpvd` (a motion photo's video in a HEIC), or a manufacturer's own.
      walk.keep(buffer, box.at, box.start);
      walk.part(buffer, box.start, box.end, walkTrailer);
    }
    else walkBox(walk, buffer, box, { fileStart: start, fileEnd: end, itemRanges, depth: 0 });
    at = box.end;
  }
  if (at === start) fail('no ISO media boxes');
  itemRanges.sort((first, second) => first[0] - second[0]);
  for (const [dataStart, dataEnd] of mediaData) {
    walk.charge(itemRanges.length * 8);
    let from = dataStart;
    for (const [itemStart, itemEnd] of itemRanges) {
      if (itemEnd <= from || itemStart >= dataEnd) continue;
      if (itemStart > from) walk.keep(buffer, from, itemStart);
      from = Math.min(itemEnd, dataEnd);
    }
    walk.keep(buffer, from, dataEnd);
    walk.charge(dataEnd - dataStart);
    if (hasPositionCaption(buffer, dataStart, dataEnd)) walk.stuckLocation = true;
  }
  return at;
}

function walkBox(walk, buffer, box, file) {
  if (file.depth > MAX_BOX_DEPTH) fail('boxes nested too deeply');
  const inside = { ...file, depth: file.depth + 1 };
  if (CONTAINER_BOXES.has(box.type)) {
    for (const child of childBoxes(walk, buffer, box.start, box.end)) walkBox(walk, buffer, child, inside);
  } else if (box.type === 'udta') {
    for (const child of childBoxes(walk, buffer, box.start, box.end)) walkUserData(walk, buffer, child, inside);
  } else if (box.type === 'meta') {
    walkMetaBox(walk, buffer, box, inside);
  } else if (box.type === 'stsd') {
    walkSampleDescriptions(walk, buffer, box);
  } else if (box.type === 'uuid' && buffer.toString('hex', box.start, Math.min(box.start + 16, box.end)) === XMP_UUID) {
    walk.part(buffer, box.start + 16, box.end, walkXml);
  } else if (box.type === 'uuid') {
    walk.keepUnknown(buffer, box.at, box.end);
  } else if (isFreeBox(box)) {
    walk.padding(buffer, box.start, box.end);
  } else {
    walk.keep(buffer, box.at, box.end);
  }
}

function walkSampleDescriptions(walk, buffer, box) {
  walk.keep(buffer, box.at, box.end);
  if (box.end - box.start < 8) return;
  for (const entry of childBoxes(walk, buffer, box.start + 8, box.end)) {
    // The positions are in the track's samples, which are not edited.
    if (POSITION_TRACKS.has(entry.type)
      || (entry.type === 'mebx' && latin1(buffer, entry.start, entry.end).includes('location.ISO6709'))) walk.stuckLocation = true;
  }
}

function walkUserData(walk, buffer, box, file) {
  const kind = PRIVATE_BOXES.get(box.type);
  if (kind) {
    // Past a length or version and a language code.
    const valueStart = kind === 'location' ? Math.min(box.start + 6, box.end) : box.start;
    if (isBlank(buffer, valueStart, box.end)) return;
    walk.found.add(kind);
    freeBox(walk, buffer, box);
  } else if (box.type === 'meta') {
    walkBox(walk, buffer, box, file);
  } else if (box.type === 'XMP_') {
    walk.part(buffer, box.start, box.end, walkXml);
  } else if (isFreeBox(box)) {
    walk.padding(buffer, box.start, box.end);
  } else {
    walk.keepUnknown(buffer, box.at, box.end);
  }
}

function walkMetaBox(walk, buffer, box, file) {
  // ISO gives `meta` a version and flags; QuickTime does not.
  const isQuickTime = startsWith(buffer, box.start + 4, box.end, 'hdlr');
  const children = childBoxes(walk, buffer, isQuickTime ? box.start : Math.min(box.start + 4, box.end), box.end);
  const child = (type) => children.find((candidate) => candidate.type === type);
  for (const childBox of children) {
    if (isFreeBox(childBox)) walk.padding(buffer, childBox.start, childBox.end);
    else if (!['ilst', 'idat', 'keys'].includes(childBox.type)) walk.keepUnknown(buffer, childBox.at, childBox.end);
  }
  if (child('ilst')) walkItemList(walk, buffer, child('ilst'), child('keys'));
  if (child('iinf') && child('iloc')) walkItems(walk, buffer, child('iinf'), child('iloc'), child('idat'), file);
  else if (child('idat')) walk.keep(buffer, child('idat').at, child('idat').end);
}

/** Apple's metadata: `ilst` items named by an index into `keys`, or by a mean/name pair. */
function walkItemList(walk, buffer, list, keysBox) {
  const keys = [];
  if (keysBox && keysBox.start + 8 <= keysBox.end) {
    walk.keep(buffer, keysBox.at, keysBox.end);
    for (const key of childBoxes(walk, buffer, keysBox.start + 8, keysBox.end)) keys.push(latin1(buffer, key.start, Math.min(key.end, key.start + 201)));
  }
  for (const item of childBoxes(walk, buffer, list.start, list.end)) {
    if (isFreeBox(item)) {
      walk.padding(buffer, item.start, item.end);
      continue;
    }
    const parts = childBoxes(walk, buffer, item.start, item.end, { keepRemainder: false });
    const nameBox = parts.find((part) => part.type === 'name');
    let key = keys[buffer.readUInt32BE(item.at + 4) - 1];
    if (key === undefined) key = item.type === '----' && nameBox ? latin1(buffer, Math.min(nameBox.start + 4, nameBox.end), nameBox.end) : item.type;
    const kind = PRIVATE_BOXES.get(key) || mediaKeyKind(key);
    const hasValue = parts.some((part) => part.type === 'data' && !isBlank(buffer, Math.min(part.start + 8, part.end), part.end));
    if (kind && hasValue) {
      walk.found.add(kind);
      freeBox(walk, buffer, item);
    } else {
      walk.keep(buffer, item.at, item.end);
    }
  }
}

/** The items of an AVIF or HEIC file: `Exif` and XMP ones by where `iloc` says they are. */
function walkItems(walk, buffer, infoBox, locationBox, dataBox, file) {
  /** @type {Map<number, 'Exif'|'XMP'>} */
  const metadataItems = new Map();
  if (infoBox.end - infoBox.start < 8) fail('a truncated item list');
  const infoStart = infoBox.start + (buffer[infoBox.start] === 0 ? 6 : 8);
  for (const entry of childBoxes(walk, buffer, infoStart, infoBox.end)) {
    if (entry.type !== 'infe' || entry.start >= entry.end) continue;
    const version = buffer[entry.start];
    if (version < 2) continue;
    const idLength = version === 2 ? 2 : 4;
    const typeAt = entry.start + 4 + idLength + 2;
    if (typeAt + 4 > entry.end) fail('a truncated item');
    const id = buffer.readUIntBE(entry.start + 4, idLength);
    const type = latin1(buffer, typeAt, typeAt + 4);
    if (type === 'Exif') metadataItems.set(id, 'Exif');
    else if (type === 'mime' && latin1(buffer, typeAt + 4, entry.end).includes('rdf+xml')) metadataItems.set(id, 'XMP');
  }

  let at = locationBox.start;
  const read = (length) => {
    if (at + length > locationBox.end) fail('a truncated item location');
    const value = length === 0 ? 0 : length === 8 ? Number(buffer.readBigUInt64BE(at)) : buffer.readUIntBE(at, length);
    at += length;
    return value;
  };
  const version = read(1);
  read(3);
  const sizes = read(2);
  const [offsetSize, lengthSize, baseSize, indexSize] = [sizes >> 12, (sizes >> 8) & 15, (sizes >> 4) & 15, version > 0 ? sizes & 15 : 0];
  if (version > 2 || [offsetSize, lengthSize, baseSize, indexSize].some((size) => ![0, 4, 8].includes(size))) fail('an item location of another version');
  const itemCount = read(version < 2 ? 2 : 4);
  for (let item = 0; item < itemCount; item++) {
    const id = read(version < 2 ? 2 : 4);
    const method = version > 0 ? read(2) & 15 : 0;
    read(2);
    const base = read(baseSize);
    const extentCount = read(2);
    const source = method === 1 && dataBox ? dataBox : { start: file.fileStart, end: file.fileEnd };
    const ranges = [];
    for (let extent = 0; extent < extentCount; extent++) {
      walk.charge(16);
      read(indexSize);
      const start = source.start + base + read(offsetSize);
      const length = read(lengthSize);
      const end = length === 0 ? source.end : start + length;
      if (method > 1) continue;
      if (start > source.end || end > source.end) fail('an item outside the file');
      ranges.push([start, end]);
    }
    const kind = metadataItems.get(id);
    if (kind && method > 1) fail('metadata stored inside another item');
    if (!kind) {
      for (const [start, end] of ranges) walk.keep(buffer, start, end);
      continue;
    }
    if (method === 0) for (const range of ranges) hold(file.itemRanges, range);
    withGathered(walk, buffer, ranges, (gathered) => {
      // An Exif item starts with how far on its TIFF header is.
      const tiffAt = kind === 'Exif' && gathered.length >= 4 ? 4 + gathered.readUInt32BE(0) : 0;
      let from = tiffAt;
      if (kind === 'Exif' && !isTiffHeader(gathered, tiffAt, gathered.length)) from = 4;
      walk.part(gathered, Math.min(from, gathered.length), gathered.length, walkProfile);
    });
  }
}

// --- WebM -------------------------------------------------------------------------

const EBML_MAGIC = '\x1a\x45\xdf\xa3';
const EBML = {
  SEGMENT: 0x18538067, CLUSTER: 0x1f43b675, TAGS: 0x1254c367, TAG: 0x7373, SIMPLE_TAG: 0x67c8, TAG_NAME: 0x45a3,
  TAG_STRING: 0x4487, TAG_BINARY: 0x4485, ATTACHMENTS: 0x1941a469, ATTACHED_FILE: 0x61a7, FILE_DATA: 0x465c,
  CRC: 0xbf, VOID: 0xec,
};
const TOP_LEVEL_EBML = new Set([EBML.CLUSTER, EBML.TAGS, EBML.ATTACHMENTS, 0x114d9b74, 0x1549a966, 0x1654ae6b, 0x1c53bb6b, 0x1043a770]);
/** Padding, and a checksum that may be dropped with what it covered: nothing to keep. */
function isEbmlFiller(walk, buffer, { id, start, end }) {
  if (id === EBML.VOID) walk.padding(buffer, start, end);
  return id === EBML.CRC || id === EBML.VOID;
}

function readElement(buffer, at, end) {
  const idLength = Math.clz32(buffer[at]) - 23;
  if (idLength > 4 || at + idLength >= end) fail('a bad EBML id');
  const sizeAt = at + idLength;
  const sizeLength = Math.clz32(buffer[sizeAt]) - 23;
  if (sizeLength > 8 || sizeAt + sizeLength > end) fail('a bad EBML size');
  let size = buffer[sizeAt] & (0xff >> sizeLength);
  let unknown = size === (0xff >> sizeLength);
  for (let index = 1; index < sizeLength; index++) {
    size = size * 256 + buffer[sizeAt + index];
    if (buffer[sizeAt + index] !== 0xff) unknown = false;
  }
  const start = sizeAt + sizeLength;
  if (!unknown && start + size > end) fail('an EBML element runs past its container');
  return { id: buffer.readUIntBE(at, idLength), at, start, end: unknown ? end : start + size, unknown };
}

/** The elements inside one, read one at a time. */
function* elementsIn(walk, buffer, start, end) {
  for (let at = start; at < end;) {
    walk.charge(64); // no real file is made of two-byte elements
    const element = readElement(buffer, at, end);
    if (element.unknown && element.id === EBML.CLUSTER) {
      // A live recording's cluster ends where the next top-level element starts.
      let inside = element.start;
      while (inside < end) {
        walk.charge(64);
        const child = readElement(buffer, inside, end);
        if (TOP_LEVEL_EBML.has(child.id)) break;
        if (child.unknown) fail('an EBML element of unknown size');
        inside = child.end;
      }
      element.end = inside;
    } else if (element.unknown && element.id !== EBML.SEGMENT) {
      fail('an EBML element of unknown size');
    }
    yield element;
    at = element.end;
  }
}

/** Turn an element into Void, which every reader skips. */
function voidElement(walk, buffer, { at, end }) {
  if (!walk.mutate) return;
  const length = end - at;
  buffer.fill(0, at, end);
  buffer[at] = EBML.VOID;
  if (length >= 9) {
    buffer.writeUInt32BE(0x01000000, at + 1);
    buffer.writeUInt32BE(length - 9, at + 5);
  } else {
    buffer[at + 1] = 0x80 | (length - 2);
  }
}

function walkWebm(walk, buffer, start, end) {
  for (const top of elementsIn(walk, buffer, start, end)) {
    if (top.id !== EBML.SEGMENT) {
      walk.keep(buffer, top.at, top.end);
      continue;
    }
    for (const element of elementsIn(walk, buffer, top.start, top.end)) {
      if (element.id === EBML.TAGS) {
        for (const tag of elementsIn(walk, buffer, element.start, element.end)) {
          if (tag.id === EBML.TAG) walkTag(walk, buffer, tag, [element, tag], 0);
          else if (!isEbmlFiller(walk, buffer, tag)) walk.keep(buffer, tag.at, tag.end);
        }
      } else if (element.id === EBML.ATTACHMENTS) {
        walkAttachments(walk, buffer, element);
      } else if (!isEbmlFiller(walk, buffer, element)) {
        walk.keep(buffer, element.at, element.end);
        if (element.id === EBML.CLUSTER && hasPositionCaption(buffer, element.start, element.end)) walk.stuckLocation = true;
      }
    }
  }
}

/** @param {object[]} containers - the elements around this one, whose checksums an edit breaks */
function walkTag(walk, buffer, parent, containers, depth) {
  if (depth > MAX_BOX_DEPTH) fail('tags nested too deeply');
  for (const element of elementsIn(walk, buffer, parent.start, parent.end)) {
    if (isEbmlFiller(walk, buffer, element)) continue;
    if (element.id !== EBML.SIMPLE_TAG) {
      walk.keep(buffer, element.at, element.end);
      continue;
    }
    let kind = null;
    let hasValue = false;
    for (const part of elementsIn(walk, buffer, element.start, element.end)) {
      if (part.id === EBML.TAG_NAME) {
        kind ??= mediaKeyKind(latin1(buffer, part.start, Math.min(part.end, part.start + 201)).replace(/\0+$/, ''));
      } else if ([EBML.TAG_STRING, EBML.TAG_BINARY, EBML.SIMPLE_TAG].includes(part.id)) {
        hasValue ||= !isBlank(buffer, part.start, part.end);
      }
    }
    if (kind && hasValue) {
      walk.found.add(kind);
      voidElement(walk, buffer, element);
      for (const container of containers) {
        const first = readElement(buffer, container.start, container.end); // where a checksum must be
        if (first.id === EBML.CRC) voidElement(walk, buffer, first);
      }
    } else {
      walkTag(walk, buffer, element, [...containers, element], depth + 1);
    }
  }
}

function walkAttachments(walk, buffer, attachments) {
  for (const file of elementsIn(walk, buffer, attachments.start, attachments.end)) {
    if (file.id !== EBML.ATTACHED_FILE) continue;
    for (const part of elementsIn(walk, buffer, file.start, file.end)) {
      if (part.id === EBML.FILE_DATA) walk.part(buffer, part.start, part.end, walkMedia);
      else walk.keep(buffer, part.at, part.end);
    }
  }
}

// --- Any file -----------------------------------------------------------------------

/** Walk a file by what its first bytes say it is, whatever its name. */
function walkMedia(walk, buffer, start, end) {
  if (startsWith(buffer, start, end, '\xff\xd8\xff')) return walkTrailer(walk, buffer, walkJpeg(walk, buffer, start, end), end);
  if (startsWith(buffer, start, end, PNG_SIGNATURE)) return walkPng(walk, buffer, start, end);
  if (startsWith(buffer, start, end, 'RIFF') && startsWith(buffer, start + 8, end, 'WEBP')) return walkWebp(walk, buffer, start, end);
  if (startsWith(buffer, start, end, 'GIF8')) return walkGif(walk, buffer, start, end);
  if (startsWith(buffer, start + 4, end, 'ftyp')) return walkTrailer(walk, buffer, walkBoxes(walk, buffer, start, end), end);
  if (startsWith(buffer, start, end, EBML_MAGIC)) return walkWebm(walk, buffer, start, end);
  // Its image data is not accounted for here, so a TIFF is not edited.
  if (isTiffHeader(buffer, start, end)) return walk.readOnly(() => walkTiff(walk, buffer, start, end));
  if (looksLikeXml(buffer, start, end)) return walkXml(walk, buffer, start, end);
  return fail('not a format we know');
}

// --- What a location looks like, wherever it is ----------------------------------------

/** A property's name is enough in bytes nobody could parse. */
const LOCATION_NAME = new RegExp([
  'GPSLatitude', 'GPSLongitude', 'GPSCoordinates', 'geo:lat', 'location.ISO6709',
  'Iptc4xmpExt:Location', 'Iptc4xmpCore:Location', 'photoshop:City',
].map((name) => name.replaceAll('.', '\\.')).join('|'), 'i');

/** Whether bytes that could not be parsed as their format name a location. */
const hasNamedLocation = (buffer, start, end) => end - start >= 8 && LOCATION_NAME.test(latin1(buffer, start, end));

/** Anywhere else, and in a cleaned file, a name counts only with its value. */
const LOCATED_TEXT = new RegExp([
  '(?:GPSLatitude|GPSLongitude|GPSCoordinates|GPSPosition)[^a-z0-9<]{1,10}\\d',
  ':(?:gps)?(?:latitude|longt?itude)\\s*(?:=\\s*["\']|>)\\s*[+-]?\\d',
  'geo:(?:lat|long?)\\s*(?:=\\s*["\']|>)\\s*[+-]?\\d',
  `(?:${[
    'photoshop:City', 'photoshop:State', 'photoshop:Country', ...['Ext', 'Core'].flatMap((schema) => [
      'City', 'Sublocation', 'ProvinceState', 'CountryName', 'LocationName', 'Location',
    ].map((name) => `Iptc4xmp${schema}:${name}`)),
  ].join('|')})\\s*(?:=\\s*["']\\s*[^\\s"']|>\\s*[^\\s<])`,
  '\\xa9xyz[\\s\\S]{4}[+-]\\d', // MP4's place
  // ISO 6709, as phones write it: +12.3456-098.7654/
  '[+-]\\d{2,6}\\.\\d{3,9}[+-]\\d{3,7}\\.\\d{3,9}(?:[+-]\\d{1,6}(?:\\.\\d{1,9})?)?(?:CRS\\w{1,20})?/',
].join('|'), 'i');

/** 3GPP's `loci` box: a place name, then the position in binary. */
function hasLociBox(buffer, start, end) {
  const block = buffer.subarray(start, end);
  for (let at = block.indexOf('loci\0\0\0\0', 4, 'latin1'); at !== -1; at = block.indexOf('loci\0\0\0\0', at + 8, 'latin1')) {
    const boxEnd = at - 4 + block.readUInt32BE(at - 4);
    if (boxEnd >= at + 16 && boxEnd <= at + 300 && boxEnd <= block.length && !isBlank(block, at + 10, boxEnd)) return true;
  }
  return false;
}

/**
 * IPTC place names: at least two IPTC values in a row, one of them a place.
 * One alone is five bytes and any text, which image data holds by chance.
 */
function hasIptcPlace(buffer, start, end) {
  let at = start;
  for (;;) {
    at = buffer.indexOf('\x1c\x02', at, 'latin1');
    if (at === -1 || at + 5 > end) return false;
    let count = 0;
    let hasPlace = false;
    while (at + 5 <= end && buffer[at] === 0x1c && buffer[at + 1] >= 1 && buffer[at + 1] <= 9) {
      const valueStart = at + 5;
      const valueEnd = valueStart + buffer.readUInt16BE(at + 3);
      if (valueEnd > end || valueEnd > valueStart + 2000) break;
      count++;
      if (buffer[at + 1] === 2 && IPTC_LOCATION_DATASETS.has(buffer[at + 2]) && !isBlank(buffer, valueStart, valueEnd)
        && !buffer.subarray(valueStart, valueEnd).some((byte) => byte < 0x20)) hasPlace = true;
      at = valueEnd;
    }
    if (hasPlace && count > 1) return true;
    if (count === 0) at += 2;
  }
}

/**
 * Whether bytes hold a location in any form this module knows, whatever the
 * file's structure says about them. It must not see one in image data: every
 * form is long enough not to turn up by chance.
 * @param {{left: number}} [budget] - shared by a walk's calls
 */
function hasLocationEvidence(buffer, start, end, budget = { left: EVIDENCE_BUDGET }) {
  if (end - start < 8) return false;
  return LOCATED_TEXT.test(latin1(buffer, start, end))
    || hasLociBox(buffer, start, end)
    || hasIptcPlace(buffer.subarray(0, end), start, end)
    || hasExifPosition(buffer, start, end, budget);
}

/** An EXIF block with a position. */
function hasExifPosition(buffer, start, end, budget) {
  const block = buffer.subarray(start, end);
  const search = new Walk(0, false);
  search.shallow = true;
  search.budget = budget.left;
  try {
    for (const header of ['II*\0', 'MM\0*']) {
      for (let at = block.indexOf(header, 0, 'latin1'); at !== -1; at = block.indexOf(header, at + 4, 'latin1')) {
        try {
          search.charge(64);
          walkTiff(search, block, at, block.length);
        } catch (error) {
          if (!isParseError(error)) throw error;
          if (search.budget < 0) return true; // no photo has this many: assume the worst
        }
        if (search.found.has('location')) return true;
      }
    }
    return false;
  } finally {
    budget.left = search.budget;
  }
}

const looksLocated = (buffer) => hasNamedLocation(buffer, 0, buffer.length) || hasLocationEvidence(buffer, 0, buffer.length);

// Drones and dash cams write the position as subtitles, in the video's data:
// GPS(98.7654,-12.3456,16), [latitude: 12.3456] [longitude: 98.7654], N12.3456 W98.7654.
// The word GPS alone, or one number after it, is not a position; nor are two
// numbers with nothing to say that they are one. A number counts whole, never
// the end of a longer one (the 40.125 in 640.125).
const DEGREES = '(?<![\\d.])[+-]?\\d{1,3}\\.\\d{3,}(?!\\.?\\d)';
const BETWEEN = '[\\s,;/|]{1,4}';
const LATITUDE_FIELD = `\\blat(?:itude)?[^\\w\\n]{1,6}${DEGREES}`;
const LONGITUDE_FIELD = `\\b(?:lng|long?|longt?itude)[^\\w\\n]{1,6}${DEGREES}`;
const DEGREE_SIGN = '\\xc2?\\xb0\\s?';
const POSITION_CAPTION = new RegExp([
  `(?:GPS|HOME)(?:\\s(?:coordinates?|coords?|position|location))?[\\s:=(\\[]{0,6}(?:[NSEW]\\s?:?\\s?)?${DEGREES}\\s?[NSEW]?${BETWEEN}(?:[NSEW]\\s?:?\\s?)?${DEGREES}`,
  `${LATITUDE_FIELD}[\\s\\S]{1,40}?${LONGITUDE_FIELD}`,
  `${LONGITUDE_FIELD}[\\s\\S]{1,40}?${LATITUDE_FIELD}`,
  `\\b[NS]\\s?:?\\s?${DEGREES}(?:${DEGREE_SIGN})?${BETWEEN}[EW]\\s?:?\\s?${DEGREES}`,
  `\\b[EW]\\s?:?\\s?${DEGREES}(?:${DEGREE_SIGN})?${BETWEEN}[NS]\\s?:?\\s?${DEGREES}`,
  `${DEGREES}(?:${DEGREE_SIGN})?\\s?[NS]${BETWEEN}${DEGREES}(?:${DEGREE_SIGN})?\\s?[EW]\\b`,
  // Degrees, minutes and seconds: 12 20'44"S 98 45'55"W, with degree signs
  `\\d${DEGREE_SIGN}\\d{1,2}[^\\w\\n]{1,4}(?:\\d{1,2}(?:\\.\\d{1,6})?[^\\w\\n]{1,4})?[NS][^\\w\\n]{1,4}\\d{1,3}${DEGREE_SIGN}\\d`,
  // NMEA, as a GPS receiver writes it: 1220.74068,S,09845.92592,W
  '(?<![\\d.])\\d{4}(?:\\.\\d+)?,[NS],\\d{5}(?:\\.\\d+)?,[EW]',
].join('|'), 'gi');

/** In every caption above, and hardly ever in video: only text around one is read closely. */
const DEGREES_START = /\d\.\d{3}|\xb0\s?\d|\d,[NS],\d/gi;
const CAPTION_REACH = 120;
const MAX_CAPTION_TEXT = 2 * 1024 * 1024;

/** Whether a caption's two numbers can be degrees, either first. 0.000, 0.000 is a receiver with no fix. */
function isOnEarth(caption) {
  if (!/[1-9]/.test(caption)) return false;
  if (/,[NS],/i.test(caption)) return true; // NMEA: degrees and minutes in one
  const numbers = caption.match(/\d+(?:\.\d+)?/g).map(Number);
  const pair = [numbers[0], numbers.at(-1)];
  return Math.min(...pair) <= 90 && Math.max(...pair) <= 180;
}

/** Whether a video's data holds a subtitle that says where. */
function hasPositionCaption(buffer, start, end) {
  const text = latin1(buffer, start, end);
  const saysWhere = (from, to) => {
    for (const [caption] of text.slice(from, to).matchAll(POSITION_CAPTION)) {
      if (isOnEarth(caption)) return true;
    }
    return false;
  };
  let from = 0;
  let to = 0;
  let read = 0;
  for (const { index } of text.matchAll(DEGREES_START)) {
    if (index - CAPTION_REACH > to) {
      if (saysWhere(from, to)) return true;
      from = index - CAPTION_REACH;
      read += 2 * CAPTION_REACH;
    } else {
      read += index + CAPTION_REACH - to;
    }
    to = index + CAPTION_REACH;
    if (read > MAX_CAPTION_TEXT) return true; // no video has this many numbers: assume the worst
  }
  return saysWhere(from, to);
}

/** @returns {{found: Set<PrivateKind>, stuckLocation: boolean, kept: string, output: Buffer}|null} null when it cannot be parsed */
function walkFile(buffer, mutate) {
  const walk = new Walk(buffer.length, mutate);
  try {
    walkMedia(walk, buffer, 0, buffer.length);
  } catch (error) {
    if (!isParseError(error)) throw error;
    return null;
  }
  let output = buffer;
  if (walk.replacements.length > 0) {
    const parts = [];
    let at = 0;
    for (const { start, end, bytes } of walk.replacements) {
      parts.push(buffer.subarray(at, start), bytes);
      at = end;
    }
    output = Buffer.concat([...parts, buffer.subarray(at)]);
  }
  return { found: walk.found, stuckLocation: walk.stuckLocation, kept: walk.kept.digest('hex'), output };
}

/**
 * Whether a file says where it was taken. Reads only.
 * @param {Buffer} buffer - the whole file
 * @returns {{location: boolean, parsed: boolean, kinds: PrivateKind[]}}
 *   `kinds` is everything private in a file that parsed; when it did not,
 *   `location` is whether its bytes look as if they hold one
 */
export function findLocation(buffer) {
  const walk = walkFile(buffer, false);
  if (!walk) return { location: looksLocated(buffer), parsed: false, kinds: [] };
  return { location: walk.found.has('location') || walk.stuckLocation || hasLocationEvidence(buffer, 0, buffer.length), parsed: true, kinds: [...walk.found].sort() };
}

/**
 * The file without its location, serial numbers and owner name.
 *
 * - `clean`: nothing to remove; `buffer` is the one given.
 * - `cleaned`: `buffer` is a new, checked copy.
 * - `unparsed`: not a file we can read, but nothing in it looks like a
 *   location; `buffer` is the one given.
 * - `location-left`: it holds a location that could not be removed safely;
 *   `buffer` is the one given.
 * @param {Buffer} buffer - the whole file; never changed
 * @returns {{status: 'clean'|'cleaned'|'unparsed'|'location-left', buffer: Buffer, removed: PrivateKind[]}}
 */
export function cleanMedia(buffer) {
  const before = walkFile(buffer, false);
  if (!before) {
    const status = looksLocated(buffer) ? 'location-left' : 'unparsed';
    return { status, buffer, removed: [] };
  }
  if (before.stuckLocation) return { status: 'location-left', buffer, removed: [] };
  if (before.found.size === 0) {
    return { status: hasLocationEvidence(buffer, 0, buffer.length) ? 'location-left' : 'clean', buffer, removed: [] };
  }
  const edited = walkFile(Buffer.from(buffer), true);
  const after = edited && walkFile(edited.output, false);
  const isChecked = after && after.found.size === 0 && !after.stuckLocation && after.kept === before.kept;
  if (isChecked && hasLocationEvidence(edited.output, 0, edited.output.length)) return { status: 'location-left', buffer, removed: [] };
  if (isChecked) {
    return { status: 'cleaned', buffer: edited.output, removed: [...before.found].sort() };
  }
  return { status: before.found.has('location') ? 'location-left' : 'unparsed', buffer, removed: [] };
}
