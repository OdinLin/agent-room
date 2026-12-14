import { describe, expect, it } from 'vitest';
import { buildZipArchive, crc32, normalizeZipEntryName } from './zipBuilder.js';

function parseStoreZip(zip: Uint8Array): Map<string, string> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const decoder = new TextDecoder();
  const files = new Map<string, string>();
  let offset = 0;
  while (offset + 4 <= zip.length && view.getUint32(offset, true) === 0x04034b50) {
    const flags = view.getUint16(offset + 6, true);
    expect(flags & 0x0800).toBe(0x0800);
    const method = view.getUint16(offset + 8, true);
    expect(method).toBe(0);
    const storedCrc = view.getUint32(offset + 14, true);
    const compSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = decoder.decode(zip.subarray(nameStart, nameStart + nameLen));
    const data = zip.subarray(dataStart, dataStart + compSize);
    expect(crc32(data)).toBe(storedCrc);
    files.set(name, decoder.decode(data));
    offset = dataStart + compSize;
  }
  // Central directory starts immediately after local records
  expect(view.getUint32(offset, true)).toBe(0x02014b50);
  // EOCD at the tail of the buffer
  const eocdOffset = zip.length - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  expect(view.getUint16(eocdOffset + 10, true)).toBe(files.size);
  expect(view.getUint32(eocdOffset + 16, true)).toBe(offset);
  return files;
}

describe('zipBuilder', () => {
  it('computes standard IEEE 802.3 CRC-32 checksums', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('builds a valid PKZIP archive with ASCII and Unicode filenames/content', () => {
    const zip = buildZipArchive([
      { name: 'README.md', content: '# Room Export\n' },
      { name: 'notes/会议纪要.md', content: '决策：本周上线 🚀\n' },
    ], new Date('2026-12-14T10:00:00Z'));

    const extracted = parseStoreZip(zip);
    expect(extracted.get('README.md')).toBe('# Room Export\n');
    expect(extracted.get('notes/会议纪要.md')).toBe('决策：本周上线 🚀\n');
  });

  it('strips path traversal segments and disambiguates duplicate names', () => {
    expect(normalizeZipEntryName('/../../etc/passwd')).toBe('etc/passwd');
    expect(normalizeZipEntryName('..\\..\\secret.json')).toBe('secret.json');
    expect(normalizeZipEntryName('///')).toBe('file.txt');

    const zip = buildZipArchive([
      { name: '../report.md', content: 'first' },
      { name: 'report.md', content: 'second' },
    ]);
    const extracted = parseStoreZip(zip);
    expect(extracted.get('report.md')).toBe('first');
    expect(extracted.get('report-2.md')).toBe('second');
  });
});
