'use strict';

/**
 * Safe file storage, timestamp naming, subfolder management, directory browsing,
 * atomic file writes, and multipart/binary upload parsing.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

const IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.gif', '.bmp', '.avif', '.jxl', '.tif', '.tiff',
]);

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'image/jxl': '.jxl',
  'image/tiff': '.tif',
};

const EXT_TO_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.jxl': 'image/jxl',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * Detect actual image type from magic bytes to ensure non-image payloads cannot be written.
 */
function detectImageExtFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  // GIF: GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return '.gif';
  // WebP: RIFF....WEBP
  if (
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return '.webp';
  }
  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d) return '.bmp';
  // TIFF: II*\0 or MM\0*
  if (
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
    (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)
  ) {
    return '.tif';
  }
  // JPEG XL (naked codestream or container)
  if (
    (buf[0] === 0xff && buf[1] === 0x0a) ||
    (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x00 && buf[3] === 0x0c &&
      buf.toString('ascii', 4, 8) === 'JXL ')
  ) {
    return '.jxl';
  }
  // ISO BMFF (HEIC / HEIF / AVIF): check major & compatible brands in ftyp box
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const boxLen = Math.min(buf.readUInt32BE(0) || 32, buf.length, 64);
    const ftypHeader = buf.toString('ascii', 8, boxLen).toLowerCase();
    if (ftypHeader.includes('avif') || ftypHeader.includes('avis')) return '.avif';
    if (
      ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'mif2', 'msf1'].some((b) =>
        ftypHeader.includes(b)
      )
    ) {
      return '.heic';
    }
  }
  return null;
}

/**
 * Sanitize a single filename or folder segment across Windows, macOS, and Linux.
 */
function sanitizeSegment(raw, maxLen = 80) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw
    .trim()
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_')
    .replace(/\.+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || s === '.' || s === '..') return '';
  if (WINDOWS_RESERVED_RE.test(s)) s = `_${s}`;
  if (s.length > maxLen) s = s.slice(0, maxLen).trim().replace(/\.+$/g, '');
  return s;
}

/**
 * Sanitize a relative subfolder name (supports single level or clean nested a/b).
 */
function sanitizeSubfolder(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const parts = raw
    .replace(/\\/g, '/')
    .split('/')
    .map((p) => sanitizeSegment(p, 50))
    .filter(Boolean);
  if (parts.length > 3) parts.length = 3;
  return parts.join('/');
}

/**
 * Resolve a relative path strictly inside baseDir; throws if traversal attempted.
 */
function resolveInside(baseDir, relPath) {
  const absBase = path.resolve(baseDir);
  const cleaned = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const absTarget = path.resolve(absBase, cleaned);
  if (absTarget !== absBase && !absTarget.startsWith(absBase + path.sep)) {
    throw new Error('非法路径访问');
  }
  return absTarget;
}

function formatTimestamp(date = new Date(), pattern = 'compact') {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const Y = date.getFullYear();
  const M = pad(date.getMonth() + 1);
  const D = pad(date.getDate());
  const h = pad(date.getHours());
  const m = pad(date.getMinutes());
  const s = pad(date.getSeconds());

  if (pattern === 'dashed') {
    return `${Y}-${M}-${D}_${h}-${m}-${s}`;
  }
  if (pattern === 'date_seq') {
    return `${Y}${M}${D}_${h}${m}${s}`;
  }
  return `${Y}${M}${D}_${h}${m}${s}`;
}

function buildBaseFilename({
  customName,
  namingPattern = 'IMG_compact',
  filenamePrefix = 'IMG',
  seqNumber = 1,
  seqDigits = 3,
  date = new Date(),
}) {
  if (customName && String(customName).trim()) {
    // Strip known image extension if user typed one
    let raw = String(customName).trim();
    const ext = path.extname(raw).toLowerCase();
    if (IMAGE_EXTENSIONS.has(ext)) {
      raw = raw.slice(0, -ext.length);
    }
    const clean = sanitizeSegment(raw, 90);
    if (clean) return clean;
  }

  const cleanPrefix = sanitizeSegment(filenamePrefix, 30);
  if (namingPattern === 'prefix_seq') {
    const digits = Math.min(8, Math.max(1, Number(seqDigits) || 3));
    const start = Math.max(0, Number.isFinite(Number(seqNumber)) ? Math.trunc(Number(seqNumber)) : 0);
    return `${cleanPrefix || 'IMG'}${String(start).padStart(digits, '0')}`;
  }
  if (namingPattern === 'dashed') {
    const ts = formatTimestamp(date, 'dashed');
    return cleanPrefix && cleanPrefix !== 'IMG' ? `${cleanPrefix}_${ts}` : ts;
  }
  if (namingPattern === 'prefix_compact') {
    const ts = formatTimestamp(date, 'compact');
    return `${cleanPrefix || 'PHOTO'}_${ts}`;
  }
  // Default: IMG_YYYYMMDD_HHmmss
  const prefix = cleanPrefix || 'IMG';
  return `${prefix}_${formatTimestamp(date, 'compact')}`;
}

/**
 * Find the next free sequence number for prefix+number naming.
 * Checks all extensions so IMG001.png also blocks IMG001.jpg.
 */
function pickSequenceNumber(targetDir, prefix, preferred, start, digits) {
  const cleanPrefix = sanitizeSegment(prefix, 30) || 'IMG';
  const width = Math.min(8, Math.max(1, Number(digits) || 3));
  const minStart = Math.max(0, Number(start) || 0);
  let value = Math.max(minStart, Number.isFinite(Number(preferred)) ? Math.trunc(Number(preferred)) : minStart);
  if (value < 0) value = minStart;

  let existing = new Set();
  try {
    existing = new Set(fs.readdirSync(targetDir));
  } catch (_) {}

  for (let i = 0; i < 100000; i++) {
    const base = `${cleanPrefix}${String(value).padStart(width, '0')}`;
    const taken = [...existing].some((name) => name === base || name.startsWith(`${base}.`));
    if (!taken) return value;
    value += 1;
  }
  return value;
}

/**
 * Pick a non-colliding filename inside targetDir (e.g. IMG_20261118_120000_1.jpg).
 */
function pickUniqueFilename(targetDir, baseName, ext) {
  let candidate = `${baseName}${ext}`;
  let counter = 1;
  while (fs.existsSync(path.join(targetDir, candidate))) {
    candidate = `${baseName}_${counter}${ext}`;
    counter++;
    if (counter > 9999) {
      candidate = `${baseName}_${Date.now()}${ext}`;
      break;
    }
  }
  return candidate;
}

/**
 * Expand ~/ and relative paths (relative to projectRoot).
 */
function resolveSaveDir(inputPath, projectRoot) {
  let p = String(inputPath || './photos').trim();
  if (!p) p = './photos';
  if (p === '~') {
    p = os.homedir();
  } else if (p.startsWith('~/') || p.startsWith('~\\')) {
    p = path.join(os.homedir(), p.slice(2));
  }
  return path.isAbsolute(p) ? path.normalize(p) : path.resolve(projectRoot, p);
}

/**
 * Verify directory exists (creating if requested) and has read/write permissions.
 */
function ensureWritableDir(dirPath, { create = true } = {}) {
  try {
    if (!fs.existsSync(dirPath)) {
      if (!create) return { ok: false, error: '目录不存在' };
      fs.mkdirSync(dirPath, { recursive: true });
    }
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) {
      return { ok: false, error: '该路径不是文件夹' };
    }
    // Real write test via temp probe file
    const probe = path.join(dirPath, `.snaplocal-probe-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `无法写入目录: ${err.message}` };
  }
}

/**
 * Atomically save an image buffer into saveDir[/subfolder]/<name>.<ext>.
 */
function savePhoto({
  buffer,
  mimeType,
  originalName,
  customName,
  subfolder,
  saveDir,
  namingPattern,
  filenamePrefix,
  seqNumber,
  seqDigits,
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('未接收到有效的图片数据');
  }

  const magicExt = detectImageExtFromBuffer(buffer);
  if (!magicExt) {
    throw new Error('不支持的文件格式，仅允许保存图片文件');
  }

  // Prefer detected magic extension; fallback to mime/originalName only if consistent
  let ext = magicExt;
  if (!ext && mimeType && MIME_TO_EXT[mimeType.toLowerCase()]) {
    ext = MIME_TO_EXT[mimeType.toLowerCase()];
  }
  if (originalName) {
    const origExt = path.extname(originalName).toLowerCase();
    if (origExt === '.jpeg' && ext === '.jpg') ext = '.jpg';
    if (origExt === '.heif' && ext === '.heic') ext = '.heif';
  }

  const cleanSub = sanitizeSubfolder(subfolder);
  const targetDir = cleanSub ? resolveInside(saveDir, cleanSub) : path.resolve(saveDir);
  fs.mkdirSync(targetDir, { recursive: true });

  const baseName = buildBaseFilename({
    customName,
    namingPattern,
    filenamePrefix,
    seqNumber,
    seqDigits,
    date: new Date(),
  });

  const fileName = pickUniqueFilename(targetDir, baseName, ext);
  const finalPath = path.join(targetDir, fileName);
  const tmpPath = path.join(targetDir, `.tmp-${crypto.randomBytes(6).toString('hex')}`);

  try {
    fs.writeFileSync(tmpPath, buffer);
    fs.renameSync(tmpPath, finalPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {}
    throw new Error(`保存文件失败: ${err.message}`);
  }

  const stat = fs.statSync(finalPath);
  const relPath = cleanSub ? `${cleanSub}/${fileName}` : fileName;

  return {
    name: fileName,
    subfolder: cleanSub,
    relPath,
    fullPath: finalPath,
    size: stat.size,
    mtime: stat.mtimeMs,
    createdAt: new Date(stat.mtimeMs).toISOString(),
    mime: EXT_TO_MIME[ext] || 'image/jpeg',
    url: `/api/photo-file?path=${encodeURIComponent(relPath)}`,
  };
}

/**
 * List first-level subfolders inside saveDir.
 */
function listSubfolders(saveDir) {
  const absBase = path.resolve(saveDir);
  if (!fs.existsSync(absBase)) return [];
  const entries = fs.readdirSync(absBase, { withFileTypes: true });
  const folders = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    let photoCount = 0;
    try {
      const subItems = fs.readdirSync(path.join(absBase, e.name), { withFileTypes: true });
      for (const item of subItems) {
        if (item.isFile() && !item.name.startsWith('.')) {
          const ext = path.extname(item.name).toLowerCase();
          if (IMAGE_EXTENSIONS.has(ext)) photoCount++;
        }
      }
    } catch (_) {}
    folders.push({ name: e.name, count: photoCount });
  }
  folders.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  return folders;
}

/**
 * List saved photos in saveDir (and first-level subfolders), sorted newest first.
 */
function listPhotos(saveDir, { filterSubfolder = null, limit = 500 } = {}) {
  const absBase = path.resolve(saveDir);
  if (!fs.existsSync(absBase)) {
    return { photos: [], totalCount: 0, totalSize: 0 };
  }

  const all = [];
  let totalSize = 0;

  const scanDir = (dirPath, subName) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const fullPath = path.join(dirPath, e.name);
      if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (!IMAGE_EXTENSIONS.has(ext)) continue;
        try {
          const stat = fs.statSync(fullPath);
          const relPath = subName ? `${subName}/${e.name}` : e.name;
          totalSize += stat.size;
          all.push({
            name: e.name,
            subfolder: subName,
            relPath,
            size: stat.size,
            mtime: stat.mtimeMs,
            createdAt: new Date(stat.mtimeMs).toISOString(),
            mime: EXT_TO_MIME[ext] || 'application/octet-stream',
            url: `/api/photo-file?path=${encodeURIComponent(relPath)}&v=${Math.floor(stat.mtimeMs)}`,
          });
        } catch (_) {}
      }
    }
  };

  if (filterSubfolder === '__root__') {
    scanDir(absBase, '');
  } else if (filterSubfolder && filterSubfolder !== '__all__') {
    const clean = sanitizeSubfolder(filterSubfolder);
    if (clean) {
      const target = resolveInside(absBase, clean);
      if (fs.existsSync(target)) scanDir(target, clean);
    }
  } else {
    scanDir(absBase, '');
    try {
      const top = fs.readdirSync(absBase, { withFileTypes: true });
      for (const e of top) {
        if (e.isDirectory() && !e.name.startsWith('.')) {
          scanDir(path.join(absBase, e.name), e.name);
        }
      }
    } catch (_) {}
  }

  all.sort((a, b) => b.mtime - a.mtime);
  return {
    photos: all.slice(0, limit),
    totalCount: all.length,
    totalSize,
  };
}

function renamePhoto(saveDir, relPath, newNameRaw) {
  const absOld = resolveInside(saveDir, relPath);
  if (!fs.existsSync(absOld) || !fs.statSync(absOld).isFile()) {
    throw new Error('原文件不存在');
  }
  const ext = path.extname(absOld).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(ext)) {
    throw new Error('不允许操作非图片文件');
  }

  let input = String(newNameRaw || '').trim();
  const inputExt = path.extname(input).toLowerCase();
  if (inputExt === ext || IMAGE_EXTENSIONS.has(inputExt)) {
    input = input.slice(0, -inputExt.length);
  }
  const cleanBase = sanitizeSegment(input, 90);
  if (!cleanBase) {
    throw new Error('请输入有效的文件名');
  }

  const dir = path.dirname(absOld);
  const newFileName = `${cleanBase}${ext}`;
  const absNew = path.join(dir, newFileName);

  if (absNew === absOld) {
    const stat = fs.statSync(absOld);
    return {
      name: path.basename(absOld),
      relPath,
      size: stat.size,
      mtime: stat.mtimeMs,
      url: `/api/photo-file?path=${encodeURIComponent(relPath)}&v=${Math.floor(stat.mtimeMs)}`,
    };
  }
  if (fs.existsSync(absNew)) {
    throw new Error(`同名文件 "${newFileName}" 已存在`);
  }

  fs.renameSync(absOld, absNew);
  const stat = fs.statSync(absNew);
  const newRel = path.relative(path.resolve(saveDir), absNew).split(path.sep).join('/');
  const sub = path.dirname(newRel) === '.' ? '' : path.dirname(newRel);

  return {
    name: newFileName,
    subfolder: sub,
    relPath: newRel,
    oldRelPath: relPath,
    size: stat.size,
    mtime: stat.mtimeMs,
    createdAt: new Date(stat.mtimeMs).toISOString(),
    mime: EXT_TO_MIME[ext] || 'image/jpeg',
    url: `/api/photo-file?path=${encodeURIComponent(newRel)}&v=${Math.floor(stat.mtimeMs)}`,
  };
}

function deletePhoto(saveDir, relPath) {
  const absTarget = resolveInside(saveDir, relPath);
  if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) {
    throw new Error('文件不存在或已被删除');
  }
  const ext = path.extname(absTarget).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(ext)) {
    throw new Error('不允许删除非图片文件');
  }
  fs.unlinkSync(absTarget);
  return { relPath };
}

/**
 * Cross-platform local directory listing for the folder-picker modal.
 */
function browseLocalDirectory(targetPath) {
  const home = os.homedir();
  let current = targetPath ? path.resolve(expandTilde(targetPath)) : home;
  if (!fs.existsSync(current) || !fs.statSync(current).isDirectory()) {
    current = home;
  }

  const parsed = path.parse(current);
  const parent = current === parsed.root ? null : path.dirname(current);

  // Common quick-access locations
  const shortcuts = [{ label: '用户主目录', path: home }];
  for (const [label, sub] of [
    ['桌面', 'Desktop'],
    ['图片', 'Pictures'],
    ['下载', 'Downloads'],
    ['文档', 'Documents'],
  ]) {
    const p = path.join(home, sub);
    if (fs.existsSync(p)) shortcuts.push({ label, path: p });
  }

  // Windows drive letters
  const drives = [];
  if (process.platform === 'win32') {
    for (let code = 67; code <= 90; code++) {
      const drive = `${String.fromCharCode(code)}:\\`;
      try {
        if (fs.existsSync(drive)) drives.push(drive);
      } catch (_) {}
    }
  }

  const dirs = [];
  let readError = null;
  try {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      let isDir = e.isDirectory();
      if (!isDir && e.isSymbolicLink()) {
        try {
          isDir = fs.statSync(path.join(current, e.name)).isDirectory();
        } catch (_) {}
      }
      if (isDir) {
        dirs.push({
          name: e.name,
          path: path.join(current, e.name),
        });
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  } catch (err) {
    readError = `无法读取部分内容: ${err.message}`;
  }

  let writable = false;
  try {
    fs.accessSync(current, fs.constants.W_OK);
    writable = true;
  } catch (_) {}

  return {
    current,
    parent,
    writable,
    dirs,
    drives,
    shortcuts,
    platform: process.platform,
    readError,
  };
}

function expandTilde(p) {
  const s = String(p || '').trim();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

/**
 * Open folder in OS native file manager (Explorer / Finder / xdg-open).
 */
function openInFileManager(dirPath) {
  return new Promise((resolve) => {
    const abs = path.resolve(dirPath);
    if (!fs.existsSync(abs)) {
      return resolve({ ok: false, error: '文件夹不存在' });
    }
    let cmd;
    let args;
    if (process.platform === 'win32') {
      cmd = 'explorer.exe';
      args = [abs];
    } else if (process.platform === 'darwin') {
      cmd = 'open';
      args = [abs];
    } else {
      if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        return resolve({
          ok: false,
          error: `当前运行环境无桌面图形界面，保存路径为: ${abs}（在你本机 Windows/macOS 运行时可直接打开文件夹）`,
        });
      }
      cmd = 'xdg-open';
      args = [abs];
    }

    execFile(cmd, args, { timeout: 5000, windowsHide: true }, (err) => {
      // Note: Windows explorer.exe often exits with code 1 even when opening the window successfully
      if (err && process.platform !== 'win32') {
        return resolve({ ok: false, error: `无法打开资源管理器: ${err.message}` });
      }
      resolve({ ok: true, path: abs });
    });
  });
}

/**
 * Parse multipart/form-data from a raw Buffer safely (preserves exact binary bytes).
 */
function parseMultipart(bodyBuf, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType || '');
  if (!match) throw new Error('无效的 multipart boundary');
  const boundary = match[1] || match[2];
  const delim = Buffer.from(`--${boundary}`);
  const crlfCrlf = Buffer.from('\r\n\r\n');

  const fields = {};
  const files = [];

  let pos = bodyBuf.indexOf(delim);
  if (pos === -1) throw new Error('未找到 multipart 起始边界');

  while (pos !== -1) {
    pos += delim.length;
    // Final boundary ends with '--'
    if (bodyBuf[pos] === 0x2d && bodyBuf[pos + 1] === 0x2d) break;
    // Skip leading CRLF
    if (bodyBuf[pos] === 0x0d && bodyBuf[pos + 1] === 0x0a) pos += 2;

    const nextDelim = bodyBuf.indexOf(delim, pos);
    if (nextDelim === -1) break;

    const headerEnd = bodyBuf.indexOf(crlfCrlf, pos);
    if (headerEnd === -1 || headerEnd > nextDelim) {
      pos = nextDelim;
      continue;
    }

    const headerText = bodyBuf.subarray(pos, headerEnd).toString('utf8');
    const dataStart = headerEnd + 4;
    // Strip trailing CRLF before next boundary
    let dataEnd = nextDelim;
    if (bodyBuf[dataEnd - 2] === 0x0d && bodyBuf[dataEnd - 1] === 0x0a) {
      dataEnd -= 2;
    }
    const partData = bodyBuf.subarray(dataStart, dataEnd);

    const nameMatch = /name="([^"]+)"/i.exec(headerText);
    const filenameMatch = /filename="([^"]*)"/i.exec(headerText);
    const ctMatch = /Content-Type:\s*([^\r\n;]+)/i.exec(headerText);

    const fieldName = nameMatch ? nameMatch[1] : '';
    if (filenameMatch) {
      files.push({
        fieldName,
        filename: filenameMatch[1],
        contentType: ctMatch ? ctMatch[1].trim().toLowerCase() : 'application/octet-stream',
        data: partData,
      });
    } else if (fieldName) {
      fields[fieldName] = partData.toString('utf8');
    }

    pos = nextDelim;
  }

  return { fields, files };
}

module.exports = {
  IMAGE_EXTENSIONS,
  EXT_TO_MIME,
  sanitizeSegment,
  sanitizeSubfolder,
  resolveInside,
  resolveSaveDir,
  ensureWritableDir,
  buildBaseFilename,
  pickSequenceNumber,
  savePhoto,
  listSubfolders,
  listPhotos,
  renamePhoto,
  deletePhoto,
  browseLocalDirectory,
  openInFileManager,
  parseMultipart,
};
