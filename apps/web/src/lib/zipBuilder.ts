/**
 * Zero-dependency PKZIP archive builder (STORE / method 0) with IEEE 802.3
 * CRC-32 and UTF-8 filename flag (general purpose bit 11).
 *
 * Text files in room exports (Markdown + JSON) are typically a few KB to a few
 * hundred KB, so STORE keeps the bundle tiny with zero external dependencies
 * while producing standard `.zip` archives readable by macOS, Windows, Linux,
 * and every standard unzip tool.
 */

export interface ZipEntryInput {
  name: string;
  content: string | Uint8Array;
  modifiedAt?: Date;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

/** Normalize an archive entry path to safe relative POSIX segments without `..`. */
export function normalizeZipEntryName(raw: string): string {
  const segments = raw
    .replace(/\\/g, '/')
    .split('/')
    .map(seg => seg.trim())
    .filter(seg => seg.length > 0 && seg !== '.' && seg !== '..');
  return segments.length > 0 ? segments.join('/') : 'file.txt';
}

function dedupeZipEntryName(name: string, used: Set<string>): string {
  const lower = name.toLowerCase();
  if (!used.has(lower)) {
    used.add(lower);
    return name;
  }
  const slashIdx = name.lastIndexOf('/');
  const dir = slashIdx >= 0 ? name.slice(0, slashIdx + 1) : '';
  const base = slashIdx >= 0 ? name.slice(slashIdx + 1) : name;
  const dotIdx = base.lastIndexOf('.');
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  const ext = dotIdx > 0 ? base.slice(dotIdx) : '';
  let n = 2;
  while (true) {
    const candidate = `${dir}${stem}-${n}${ext}`;
    const candidateLower = candidate.toLowerCase();
    if (!used.has(candidateLower)) {
      used.add(candidateLower);
      return candidate;
    }
    n += 1;
  }
}

export function buildZipArchive(entries: readonly ZipEntryInput[], fallbackDate = new Date()): Uint8Array {
  const encoder = new TextEncoder();
  const usedNames = new Set<string>();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const safeName = dedupeZipEntryName(normalizeZipEntryName(entry.name), usedNames);
    const nameBytes = encoder.encode(safeName);
    const dataBytes = typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content;
    const checksum = crc32(dataBytes);
    const { dosTime, dosDate } = toDosDateTime(entry.modifiedAt ?? fallbackDate);

    // Local File Header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // local file header signature
    lv.setUint16(4, 20, true);         // version needed to extract (2.0)
    lv.setUint16(6, 0x0800, true);     // UTF-8 filename flag
    lv.setUint16(8, 0, true);          // compression method: STORE
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);         // extra field length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, dataBytes);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // central directory signature
    cv.setUint16(4, 20, true);         // version made by
    cv.setUint16(6, 20, true);         // version needed to extract
    cv.setUint16(8, 0x0800, true);     // UTF-8 filename flag
    cv.setUint16(10, 0, true);         // compression method: STORE
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);         // extra field length
    cv.setUint16(32, 0, true);         // file comment length
    cv.setUint16(34, 0, true);         // disk number start
    cv.setUint16(36, 0, true);         // internal attributes
    cv.setUint32(38, 0, true);         // external attributes
    cv.setUint32(42, offset, true);    // relative offset of local header
    centralHeader.set(nameBytes, 46);
    centralParts.push(centralHeader);

    offset += localHeader.length + dataBytes.length;
  }

  const centralSize = centralParts.reduce((sum, p) => sum + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);             // EOCD signature
  ev.setUint16(4, 0, true);                      // disk number
  ev.setUint16(6, 0, true);                      // disk with central directory
  ev.setUint16(8, centralParts.length, true);    // entries on this disk
  ev.setUint16(10, centralParts.length, true);   // total entries
  ev.setUint32(12, centralSize, true);           // size of central directory
  ev.setUint32(16, offset, true);                // offset of central directory
  ev.setUint16(20, 0, true);                     // archive comment length

  const totalLength = offset + centralSize + eocd.length;
  const output = new Uint8Array(totalLength);
  let pos = 0;
  for (const part of localParts) {
    output.set(part, pos);
    pos += part.length;
  }
  for (const part of centralParts) {
    output.set(part, pos);
    pos += part.length;
  }
  output.set(eocd, pos);
  return output;
}
