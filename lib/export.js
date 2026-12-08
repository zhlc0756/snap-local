'use strict';

/**
 * SnapLocal — zero-dependency batch export helpers.
 *
 * buildZip(entries)  : store-only ZIP (photos are already compressed)
 * buildPdf(entries)  : A4 PDF with each JPEG embedded as DCTDecode
 *
 * entries: [{ name, data: Buffer, mtime: number }]
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(mtime) {
  const d = new Date(mtime || Date.now());
  const year = Math.max(1980, d.getFullYear());
  const time =
    ((d.getHours() & 0x1f) << 11) |
    ((d.getMinutes() & 0x3f) << 5) |
    (Math.floor(d.getSeconds() / 2) & 0x1f);
  const date =
    (((year - 1980) & 0x7f) << 9) |
    (((d.getMonth() + 1) & 0x0f) << 5) |
    (d.getDate() & 0x1f);
  return { time, date };
}

function sanitizeEntryName(name, used) {
  const parts = String(name || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((part) =>
      part
        .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
        .replace(/^\.+/, '')
        .replace(/\.+$/, '')
        .trim()
    )
    .filter((part) => part && part !== '.' && part !== '..');
  let base = parts.join('/') || 'photo.jpg';

  // Keep names unique even on case-insensitive extraction targets.
  let candidate = base;
  let i = 2;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : '';
  while (used.has(candidate.toLowerCase())) {
    candidate = `${stem}_${i}${ext}`;
    i += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function buildZip(entries) {
  const chunks = [];
  const central = [];
  const used = new Set();
  let offset = 0;

  for (const entry of entries) {
    const name = sanitizeEntryName(entry.name, used);
    const nameBuf = Buffer.from(name, 'utf8');
    const data = entry.data;
    const crc = crc32(data);
    const { time, date } = dosDateTime(entry.mtime);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);       // version needed
    local.writeUInt16LE(0x0800, 6);   // UTF-8 filename flag
    local.writeUInt16LE(0, 8);        // store (no compression)
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    chunks.push(local, nameBuf, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);          // version made by
    cd.writeUInt16LE(20, 6);          // version needed
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);          // extra length
    cd.writeUInt16LE(0, 32);          // comment length
    cd.writeUInt16LE(0, 34);          // disk start
    cd.writeUInt16LE(0, 36);          // internal attrs
    cd.writeUInt32LE(0, 38);          // external attrs
    cd.writeUInt32LE(offset, 42);     // local header offset

    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }

  const centralSize = central.reduce((sum, buf) => sum + buf.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, ...central, eocd]);
}

/**
 * Read JPEG dimensions/components from SOF markers. Returns null for non-JPEG.
 */
function readExifOrientation(buf, start, end) {
  if (start + 6 > end) return 1;
  if (buf.toString('latin1', start, start + 4) !== 'Exif') return 1;
  const tiff = start + 6;
  if (tiff + 8 > end) return 1;
  const order = buf.toString('latin1', tiff, tiff + 2);
  const le = order === 'II';
  if (!le && order !== 'MM') return 1;

  const u16 = (at) => {
    if (at + 2 > end) return 0;
    return le ? buf.readUInt16LE(at) : buf.readUInt16BE(at);
  };
  const u32 = (at) => {
    if (at + 4 > end) return 0;
    return le ? buf.readUInt32LE(at) : buf.readUInt32BE(at);
  };

  if (u16(tiff + 2) !== 42) return 1;
  const ifd0 = tiff + u32(tiff + 4);
  if (ifd0 + 2 > end) return 1;
  const count = u16(ifd0);
  for (let i = 0; i < count; i++) {
    const entry = ifd0 + 2 + i * 12;
    if (entry + 12 > end) break;
    if (u16(entry) === 0x0112) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

function readJpegInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;

  let orientation = 1;
  let p = 2;
  while (p + 9 < buf.length) {
    if (buf[p] !== 0xff) {
      p += 1;
      continue;
    }
    let marker = buf[p + 1];
    // Padding / standalone markers.
    while (marker === 0xff && p + 2 < buf.length) {
      p += 1;
      marker = buf[p + 1];
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      p += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;

    const len = buf.readUInt16BE(p + 2);
    if (len < 2) break;

    if (marker === 0xe1 && orientation === 1) {
      orientation = readExifOrientation(buf, p + 4, Math.min(buf.length, p + 2 + len));
    }

    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      const height = buf.readUInt16BE(p + 5);
      const width = buf.readUInt16BE(p + 7);
      const components = buf[p + 9];
      if (!width || !height) return null;
      return {
        width,
        height,
        components: components === 1 ? 1 : 3,
        orientation,
      };
    }
    p += 2 + len;
  }
  return null;
}

function buildPdf(entries) {
  const A4_W = 595.28;
  const A4_H = 841.89;
  const MARGIN = 18;

  const images = [];
  const skipped = [];
  for (const entry of entries) {
    const info = readJpegInfo(entry.data);
    if (!info) {
      skipped.push(entry.name);
      continue;
    }
    images.push({ ...entry, ...info });
  }
  if (!images.length) {
    return { buffer: null, skipped, included: 0 };
  }

  const pageCount = images.length;
  const objects = new Array(2 + pageCount * 3);

  // 1: Catalog, 2: Pages (filled after page numbers are known)
  const pageNumbers = [];
  for (let i = 0; i < pageCount; i++) {
    pageNumbers.push(3 + i * 3 + 2); // image=3+i*3, content=4+i*3, page=5+i*3
  }
  objects[0] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1');
  objects[1] = Buffer.from(
    `<< /Type /Pages /Count ${pageCount} /Kids [${pageNumbers
      .map((n) => `${n} 0 R`)
      .join(' ')}] >>`,
    'latin1'
  );

  for (let i = 0; i < pageCount; i++) {
    const img = images[i];
    const imgNum = 3 + i * 3;
    const contentNum = 4 + i * 3;
    const pageNum = 5 + i * 3;

    const orientation = img.orientation || 1;
    const swapped = orientation >= 5 && orientation <= 8;
    const displayW = swapped ? img.height : img.width;
    const displayH = swapped ? img.width : img.height;

    const landscape = displayW > displayH;
    const pageW = landscape ? A4_H : A4_W;
    const pageH = landscape ? A4_W : A4_H;
    const availW = pageW - MARGIN * 2;
    const availH = pageH - MARGIN * 2;
    const scale = Math.min(availW / displayW, availH / displayH);
    const drawW = displayW * scale;
    const drawH = displayH * scale;
    const x = (pageW - drawW) / 2;
    const y = (pageH - drawH) / 2;

    // Map the image unit square through EXIF orientation 1-8.
    const matrices = {
      1: [drawW, 0, 0, drawH, x, y],
      2: [-drawW, 0, 0, drawH, x + drawW, y],
      3: [-drawW, 0, 0, -drawH, x + drawW, y + drawH],
      4: [drawW, 0, 0, -drawH, x, y + drawH],
      5: [0, drawH, drawW, 0, x, y],
      6: [0, -drawH, drawW, 0, x, y + drawH],
      7: [0, -drawH, -drawW, 0, x + drawW, y + drawH],
      8: [0, drawH, -drawW, 0, x + drawW, y],
    };
    const m = matrices[orientation] || matrices[1];

    const colorSpace = img.components === 1 ? '/DeviceGray' : '/DeviceRGB';
    const imgHead = Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} ` +
        `/ColorSpace ${colorSpace} /BitsPerComponent 8 /Filter /DCTDecode ` +
        `/Length ${img.data.length} >>\nstream\n`,
      'latin1'
    );
    objects[imgNum - 1] = Buffer.concat([
      imgHead,
      img.data,
      Buffer.from('\nendstream', 'latin1'),
    ]);

    const matrix = m.map((n) => n.toFixed(2)).join(' ');
    const content = Buffer.from(
      `q\n${matrix} cm\n/Im0 Do\nQ\n`,
      'latin1'
    );
    objects[contentNum - 1] = Buffer.concat([
      Buffer.from(`<< /Length ${content.length} >>\nstream\n`, 'latin1'),
      content,
      Buffer.from('endstream', 'latin1'),
    ]);

    objects[pageNum - 1] = Buffer.from(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] ` +
        `/Resources << /XObject << /Im0 ${imgNum} 0 R >> >> ` +
        `/Contents ${contentNum} 0 R >>`,
      'latin1'
    );
  }

  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  let offset = chunks[0].length;
  const offsets = [];

  for (let i = 0; i < objects.length; i++) {
    const body = objects[i];
    offsets.push(offset);
    const head = Buffer.from(`${i + 1} 0 obj\n`, 'latin1');
    const tail = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(head, body, tail);
    offset += head.length + body.length + tail.length;
  }

  const xrefStart = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    xref += `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  xref +=
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n` +
    `startxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));

  return {
    buffer: Buffer.concat(chunks),
    skipped,
    included: images.length,
  };
}

module.exports = {
  crc32,
  buildZip,
  buildPdf,
  readJpegInfo,
};
