'use strict';

/**
 * Minimal zero-dependency name-column reader for .xlsx / .csv.
 *
 * Only the first worksheet and its first column (A) are read. This is
 * intentionally small: the server stays dependency-free when packaged.
 */

const zlib = require('zlib');

const MAX_NAMES = 3000;
const MAX_ENTRY_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 2000;
const HEADER_WORDS = new Set([
  '姓名',
  '名字',
  '名称',
  '文件名',
  '学生姓名',
  '序号姓名',
  'name',
  'filename',
  'file name',
  'full name',
]);

function decodeXmlEntities(value) {
  return String(value).replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (match, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity[0] === '#') {
      const hex = entity[1] === 'x' || entity[1] === 'X';
      const code = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch (_) {}
      }
    }
    return match;
  });
}

function textOf(xml, tag) {
  const match = String(xml).match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return match ? decodeXmlEntities(match[1]) : '';
}

function readZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('不是有效的 xlsx 文件');
  }
  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;
  const LOCAL_SIG = 0x04034b50;

  let eocd = -1;
  const min = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= min; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 xlsx 文件（缺少 ZIP 结构）');

  const total = buffer.readUInt16LE(eocd + 10);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (!total || total > MAX_ZIP_ENTRIES || cdOffset >= buffer.length) {
    throw new Error('xlsx 文件结构不完整或条目过多');
  }

  const entries = new Map();
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (p + 46 > buffer.length || buffer.readUInt32LE(p) !== CD_SIG) break;
    const flags = buffer.readUInt16LE(p + 8);
    const method = buffer.readUInt16LE(p + 10);
    const compressedSize = buffer.readUInt32LE(p + 20);
    const uncompressedSize = buffer.readUInt32LE(p + 24);
    if (uncompressedSize > MAX_ENTRY_BYTES) {
      p += 46 + nameLen + extraLen + commentLen;
      continue;
    }
    const nameLen = buffer.readUInt16LE(p + 28);
    const extraLen = buffer.readUInt16LE(p + 30);
    const commentLen = buffer.readUInt16LE(p + 32);
    const localOffset = buffer.readUInt32LE(p + 42);
    const name = buffer
      .slice(p + 46, p + 46 + nameLen)
      .toString(flags & 0x800 ? 'utf8' : 'latin1')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');

    if (localOffset + 30 <= buffer.length && buffer.readUInt32LE(localOffset) === LOCAL_SIG) {
      const localNameLen = buffer.readUInt16LE(localOffset + 26);
      const localExtraLen = buffer.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd <= buffer.length) {
        const raw = buffer.slice(dataStart, dataEnd);
        let data;
        if (method === 0) {
          data = raw;
        } else if (method === 8) {
          data = zlib.inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES });
        } else {
          data = null;
        }
        if (data && data.length === uncompressedSize) {
          entries.set(name, data);
        } else if (data) {
          entries.set(name, data);
        }
      }
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  if (!entries.size) throw new Error('无法读取 xlsx 内的数据');
  return entries;
}

function parseSharedStrings(xml) {
  if (!xml) return [];
  const out = [];
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let match;
  while ((match = re.exec(xml))) {
    let body = match[1].replace(/<rPh\b[\s\S]*?<\/rPh>/gi, '');
    const parts = [];
    const tre = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let t;
    while ((t = tre.exec(body))) parts.push(decodeXmlEntities(t[1]));
    out.push(parts.join(''));
  }
  return out;
}

function resolveSheetPath(entries) {
  const workbook = entries.get('xl/workbook.xml');
  const rels = entries.get('xl/_rels/workbook.xml.rels');
  if (workbook && rels) {
    const sheetMatch = String(workbook).match(/<sheet\b[^>]*>/i);
    const idMatch = sheetMatch && sheetMatch[0].match(/\br:id="([^"]+)"/);
    if (idMatch) {
      const relRe = /<Relationship\b[^>]*>/g;
      let rel;
      while ((rel = relRe.exec(String(rels)))) {
        const tag = rel[0];
        const id = tag.match(/\bId="([^"]+)"/);
        const target = tag.match(/\bTarget="([^"]+)"/);
        if (id && target && id[1] === idMatch[1]) {
          let targetPath = target[1].replace(/\\/g, '/');
          if (targetPath.startsWith('/')) targetPath = targetPath.slice(1);
          else targetPath = `xl/${targetPath}`;
          const normalized = require('path').posix.normalize(targetPath);
          if (entries.has(normalized)) return normalized;
        }
      }
    }
  }
  if (entries.has('xl/worksheets/sheet1.xml')) return 'xl/worksheets/sheet1.xml';
  for (const name of entries.keys()) {
    if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(name)) return name;
  }
  throw new Error('xlsx 中没有找到工作表');
}

function readCellValue(cellAttrs, cellBody, sharedStrings) {
  const typeMatch = cellAttrs.match(/\bt="([^"]+)"/);
  const type = typeMatch ? typeMatch[1] : '';
  if (type === 'inlineStr') {
    const texts = [];
    const tre = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let t;
    while ((t = tre.exec(cellBody))) texts.push(decodeXmlEntities(t[1]));
    return texts.join('');
  }
  const valueMatch = cellBody.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i);
  if (!valueMatch) return '';
  const raw = decodeXmlEntities(valueMatch[1]).trim();
  if (type === 's') {
    const idx = Number(raw);
    return Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : '';
  }
  if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
  if (type === 'e') return '';
  return raw;
}

function parseXlsxFirstColumn(buffer) {
  const entries = readZipEntries(buffer);
  const sheetPath = resolveSheetPath(entries);
  const sharedStrings = parseSharedStrings(
    entries.has('xl/sharedStrings.xml')
      ? entries.get('xl/sharedStrings.xml').toString('utf8')
      : ''
  );
  const sheetXml = entries.get(sheetPath).toString('utf8');

  const names = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let row;
  while ((row = rowRe.exec(sheetXml)) && names.length < MAX_NAMES) {
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cell;
    let firstColumnValue = null;
    let seenA = false;
    while ((cell = cellRe.exec(row[1]))) {
      const attrs = cell[1];
      const body = cell[2] || '';
      const refMatch = attrs.match(/\br="([A-Za-z]+)\d+"/);
      const column = refMatch ? refMatch[1].toUpperCase() : '';
      if (column === 'A') {
        seenA = true;
        firstColumnValue = readCellValue(attrs, body, sharedStrings);
        break;
      }
      if (!column && !seenA) {
        // Some generators omit cell references; treat the first cell as column A.
        firstColumnValue = readCellValue(attrs, body, sharedStrings);
        break;
      }
    }
    if (firstColumnValue === null) continue;
    const value = String(firstColumnValue).replace(/\u00a0/g, ' ').trim();
    if (value) names.push(value);
  }
  return names;
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function decodeTextBuffer(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(buffer.slice(3));
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buffer.slice(2));
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(buffer.slice(2));
  }
  const utf8 = new TextDecoder('utf-8').decode(buffer);
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return new TextDecoder('gb18030').decode(buffer);
  } catch (_) {
    return utf8;
  }
}

function parseCsvFirstColumn(buffer) {
  const rows = parseCsvRows(decodeTextBuffer(buffer));
  const names = [];
  for (const row of rows) {
    if (names.length >= MAX_NAMES) break;
    const value = String(row[0] || '').replace(/\u00a0/g, ' ').trim();
    if (value) names.push(value);
  }
  return names;
}

function normalizeNames(names) {
  let list = names
    .map((name) =>
      String(name || '')
        .replace(/\u00a0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80)
    )
    .filter(Boolean);

  if (list.length > 1 && HEADER_WORDS.has(list[0].toLowerCase())) {
    list = list.slice(1);
  }

  return list.slice(0, MAX_NAMES);
}

function parseNameList(buffer, filename = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('文件内容为空');
  }
  const ext = String(filename).toLowerCase().match(/\.([a-z0-9]+)$/);
  const type = ext ? ext[1] : '';

  let names;
  if (type === 'xlsx' || type === 'xlsm') {
    names = parseXlsxFirstColumn(buffer);
  } else if (type === 'csv' || type === 'txt' || type === 'tsv') {
    names = parseCsvFirstColumn(buffer);
  } else if (type === 'xls') {
    throw new Error('暂不支持旧版 .xls，请在 Excel 中另存为 .xlsx 或 .csv 后再导入');
  } else {
    throw new Error('仅支持 .xlsx / .csv 名单文件');
  }

  const unique = normalizeNames(names);
  if (!unique.length) {
    throw new Error('第一列没有读取到姓名，请确认姓名在 A 列且文件不为空');
  }
  return unique;
}

module.exports = {
  parseNameList,
  parseXlsxFirstColumn,
  parseCsvFirstColumn,
  readZipEntries,
};
