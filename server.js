'use strict';

/**
 * SnapLocal (局域网随手拍) — Zero-dependency LAN Mobile Camera to Local Folder Server
 *
 * Usage:
 *   node server.js                          # Start HTTP (:3000) + HTTPS (:3443)
 *   node server.js --dir D:\Photos          # Specify initial save folder
 *   node server.js --port 3000 --https-port 3443
 *   node server.js --no-https               # HTTP only (e.g. behind an HTTPS reverse proxy)
 *   node server.js --open                   # Auto-open PC dashboard in default browser
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { URL } = require('url');
const util = require('util');
const { execFile, spawn } = require('child_process');

const { getLanInterfaces } = require('./lib/network');
const { ensureLocalCert } = require('./lib/cert');
const { generateQrSvg } = require('./lib/qrcode');
const { buildZip, buildPdf } = require('./lib/export');
const { parseNameList } = require('./lib/xlsx');
const { NameListStore } = require('./lib/name-list');
const {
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
} = require('./lib/storage');

// When bundled into a single executable, __dirname points inside the
// read-only snapshot. Keep static assets there, but put writable runtime
// data (config/certs/photos) next to the executable.
const IS_PACKAGED = Boolean(process.pkg);
const BUNDLE_ROOT = __dirname;

function canWriteDir(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    const probe = path.join(dirPath, `.snaplocal-write-test-${process.pid}`);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return true;
  } catch (_) {
    return false;
  }
}

function resolveAppRoot() {
  if (!IS_PACKAGED) return __dirname;
  const exeDir = path.dirname(process.execPath);
  if (canWriteDir(exeDir)) return exeDir;
  const fallback = path.join(
    process.env.LOCALAPPDATA || process.env.APPDATA || os.tmpdir(),
    'SnapLocal'
  );
  fs.mkdirSync(fallback, { recursive: true });
  console.warn(`[提示] 程序目录不可写，配置与照片将保存在: ${fallback}`);
  return fallback;
}

const PROJECT_ROOT = resolveAppRoot();
const PUBLIC_DIR = path.join(BUNDLE_ROOT, 'public');
const CERT_DIR = path.join(PROJECT_ROOT, 'certs');
const CONFIG_PATH = path.join(PROJECT_ROOT, 'config.json');
const NAME_LIST_PATH = path.join(PROJECT_ROOT, 'name-list.json');
const nameListStore = new NameListStore(NAME_LIST_PATH);
const RUN_CMD = IS_PACKAGED ? 'SnapLocal.exe' : 'node server.js';

const LOG_PATH = path.join(PROJECT_ROOT, 'SnapLocal.log');

const POWERSHELL_EXE = (() => {
  const windowsRoot = process.env.SystemRoot || process.env.windir;
  if (windowsRoot) {
    const candidate = path.join(
      windowsRoot,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'powershell.exe';
})();

// A GUI-subsystem executable has no console window, so keep a small local log
// for diagnostics and make fatal startup errors visible through a message box.
if (IS_PACKAGED) {
  try {
    if (fs.existsSync(LOG_PATH) && fs.statSync(LOG_PATH).size > 2 * 1024 * 1024) {
      fs.renameSync(LOG_PATH, `${LOG_PATH}.old`);
    }
  } catch (_) {}

  const nativeLog = console.log.bind(console);
  const nativeWarn = console.warn.bind(console);
  const nativeError = console.error.bind(console);

  const writeLog = (level, args) => {
    const line =
      `[${new Date().toISOString()}] [${level}] ` +
      args.map((item) => (typeof item === 'string' ? item : util.inspect(item))).join(' ') +
      '\n';
    try {
      fs.appendFileSync(LOG_PATH, line, 'utf8');
    } catch (_) {}
  };

  console.log = (...args) => {
    try { nativeLog(...args); } catch (_) {}
    writeLog('INFO', args);
  };
  console.warn = (...args) => {
    try { nativeWarn(...args); } catch (_) {}
    writeLog('WARN', args);
  };
  console.error = (...args) => {
    try { nativeError(...args); } catch (_) {}
    writeLog('ERROR', args);
  };
}

function showFatalError(message) {
  console.error(message);
  if (!IS_PACKAGED || process.platform !== 'win32') return;
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
  const script =
    "Add-Type -AssemblyName System.Windows.Forms; " +
    `[System.Windows.Forms.MessageBox]::Show(${quote(message)}, 'SnapLocal 启动失败', 'OK', 'Error') | Out-Null`;
  try {
    execFile(
      POWERSHELL_EXE,
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
      { windowsHide: true },
      () => {}
    );
  } catch (_) {}
}


const MAX_UPLOAD_BYTES = 60 * 1024 * 1024; // 60 MB per photo
const MAX_JSON_BYTES = 256 * 1024;          // 256 KB for JSON API payloads
const SESSION_SECRET = crypto.randomBytes(32);
const APP_CONTROL_TOKEN =
  process.env.SNAPLOCAL_CONTROL_TOKEN || crypto.randomBytes(24).toString('hex');
let requestAppShutdown = null;

// Idempotent upload dedupe: a phone retrying after a flaky response must not
// create a second copy of the same photo.
const RECENT_UPLOADS = new Map();
const RECENT_UPLOAD_TTL = 30 * 60 * 1000; // 30 minutes
const RECENT_UPLOAD_MAX = 500;

function pruneRecentUploads() {
  const now = Date.now();
  for (const [key, value] of RECENT_UPLOADS) {
    if (now - value.at > RECENT_UPLOAD_TTL) RECENT_UPLOADS.delete(key);
  }
  while (RECENT_UPLOADS.size > RECENT_UPLOAD_MAX) {
    RECENT_UPLOADS.delete(RECENT_UPLOADS.keys().next().value);
  }
}

function forgetRecentUploadsByRelPath(relPath) {
  for (const [key, value] of RECENT_UPLOADS) {
    if (value.photo && value.photo.relPath === relPath) RECENT_UPLOADS.delete(key);
  }
}

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

// ---------------------------------------------------------------------------
// CLI argument & configuration management
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir' && argv[i + 1]) {
      opts.saveDir = argv[++i];
    } else if (a.startsWith('--dir=')) {
      opts.saveDir = a.slice(6);
    } else if (a === '--port' && argv[i + 1]) {
      opts.httpPort = Number(argv[++i]);
    } else if (a.startsWith('--port=')) {
      opts.httpPort = Number(a.slice(7));
    } else if (a === '--https-port' && argv[i + 1]) {
      opts.httpsPort = Number(argv[++i]);
    } else if (a.startsWith('--https-port=')) {
      opts.httpsPort = Number(a.slice(13));
    } else if (a === '--no-https') {
      opts.enableHttps = false;
    } else if (a === '--no-tray') {
      opts.noTray = true;
    } else if (a === '--open') {
      opts.openBrowser = true;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    }
  }
  return opts;
}

const DEFAULT_CONFIG = {
  saveDir: './photos',
  httpPort: 3000,
  httpsPort: 3443,
  namingPattern: 'IMG_compact', // 'IMG_compact' | 'dashed' | 'prefix_compact' | 'prefix_seq'
  filenamePrefix: 'IMG',
  seqDigits: 3,
  seqStart: 1,
  seqNext: 1,
  pinEnabled: false,
  pinCode: '',
};

function loadConfig(cliOpts) {
  let saved = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (err) {
      console.warn('[警告] 读取 config.json 失败，使用默认配置:', err.message);
    }
  }
  const cfg = { ...DEFAULT_CONFIG, ...saved };

  if (process.env.SAVE_DIR) cfg.saveDir = process.env.SAVE_DIR;
  if (cliOpts.saveDir) cfg.saveDir = cliOpts.saveDir;

  if (process.env.PORT && Number(process.env.PORT) > 0) cfg.httpPort = Number(process.env.PORT);
  if (cliOpts.httpPort > 0) cfg.httpPort = cliOpts.httpPort;

  if (process.env.HTTPS_PORT && Number(process.env.HTTPS_PORT) > 0) {
    cfg.httpsPort = Number(process.env.HTTPS_PORT);
  }
  if (cliOpts.httpsPort > 0) cfg.httpsPort = cliOpts.httpsPort;

  cfg.seqDigits = Math.min(8, Math.max(1, Number(cfg.seqDigits) || 3));
  cfg.seqStart = Math.min(999999, Math.max(0, Number(cfg.seqStart) || 0));
  const rawNext = Number(cfg.seqNext);
  cfg.seqNext = Number.isFinite(rawNext) && rawNext >= cfg.seqStart
    ? Math.trunc(rawNext)
    : cfg.seqStart;

  saveConfigFile(cfg);
  return cfg;
}

function saveConfigFile(cfg) {
  const tmp = `${CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, CONFIG_PATH);
}

const cli = parseArgs(process.argv);
if (IS_PACKAGED && process.argv.slice(2).length === 0) {
  cli.openBrowser = true; // Double-clicking the exe should open the dashboard.
}
if (cli.help) {
  console.log(`
SnapLocal (局域网随手拍) 使用方法:
  ${RUN_CMD} [选项]

选项:
  --dir <路径>          指定照片保存文件夹（默认 ./photos，也可在网页端随时修改）
  --port <端口>         HTTP 服务端口（默认 3000）
  --https-port <端口>   HTTPS 服务端口（默认 3443，用于手机网页内实时取景）
  --no-https            仅启动 HTTP 服务（适合已有反向代理 HTTPS 的环境）
  --open                启动后自动在默认浏览器打开电脑端控制台
  --no-tray             不创建系统托盘（用于托盘重启或无人值守运行）
  -h, --help            显示此帮助信息
`);
  process.exit(0);
}

const config = loadConfig(cli);
let enableHttps =
  cli.enableHttps !== false &&
  process.env.ENABLE_HTTPS !== '0' &&
  process.env.ENABLE_HTTPS !== 'false';
let activeCertInfo = null;

function getResolvedSaveDir() {
  return resolveSaveDir(config.saveDir, PROJECT_ROOT);
}

// Ensure initial save directory exists
const initCheck = ensureWritableDir(getResolvedSaveDir(), { create: true });
if (!initCheck.ok) {
  console.warn(`[警告] 初始保存目录不可写 (${getResolvedSaveDir()}): ${initCheck.error}`);
  console.warn('[提示] 已临时回退至默认 ./photos 目录，启动后可在控制台页面重新设置。');
  config.saveDir = './photos';
  ensureWritableDir(getResolvedSaveDir(), { create: true });
}

// ---------------------------------------------------------------------------
// Optional PIN Authentication Helpers
// ---------------------------------------------------------------------------

function makeAuthToken(pinCode) {
  return crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(`snaplocal:${pinCode}`)
    .digest('hex');
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const map = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) map[k] = decodeURIComponent(v);
  }
  return map;
}

function isLoopbackRequest(req) {
  // If behind a reverse proxy, don't treat proxied remote user as loopback
  if (req.headers['x-forwarded-for']) return false;
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isAuthorized(req, urlObj) {
  if (!config.pinEnabled || !config.pinCode) return true;
  if (isLoopbackRequest(req)) return true;

  const expectedToken = makeAuthToken(config.pinCode);
  const cookies = parseCookies(req);
  if (cookies.snaplocal_auth && timingSafeEqualStr(cookies.snaplocal_auth, expectedToken)) {
    return true;
  }

  const headerPin = req.headers['x-snap-pin'] || urlObj.searchParams.get('pin') || '';
  if (headerPin && timingSafeEqualStr(String(headerPin), String(config.pinCode))) {
    return true;
  }
  return false;
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ---------------------------------------------------------------------------
// Server-Sent Events (SSE) Real-Time Hub
// ---------------------------------------------------------------------------

const sseClients = new Set();

function getClientCounts() {
  let mobile = 0;
  let dashboard = 0;
  for (const c of sseClients) {
    if (c.role === 'mobile') mobile++;
    else dashboard++;
  }
  return { mobile, dashboard, total: sseClients.size };
}

function broadcastEvent(eventName, payload) {
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    try {
      client.res.write(data);
    } catch (_) {
      sseClients.delete(client);
    }
  }
}

// Keep SSE connections alive across Wi-Fi routers and proxies
setInterval(() => {
  for (const client of sseClients) {
    try {
      client.res.write(': ping\n\n');
    } catch (_) {
      sseClients.delete(client);
    }
  }
}, 20000).unref();

// ---------------------------------------------------------------------------
// HTTP Helpers
// ---------------------------------------------------------------------------

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function logTime() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function sendJson(res, statusCode, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declaredLen = Number(req.headers['content-length'] || 0);
    if (declaredLen > maxBytes) {
      const err = new Error(`文件大小超过限制（最大 ${formatBytes(maxBytes)}）`);
      err.statusCode = 413;
      return reject(err);
    }

    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        const err = new Error(`文件大小超过限制（最大 ${formatBytes(maxBytes)}）`);
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (!aborted) {
        aborted = true;
        reject(err);
      }
    });
  });
}

async function readJsonBody(req) {
  const buf = await readBody(req, MAX_JSON_BYTES);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (_) {
    const err = new Error('请求 JSON 格式无效');
    err.statusCode = 400;
    throw err;
  }
}

/**
 * Sample name shown in UI. For prefix+sequence, compute the first number that
 * is actually free in the target directory, so the preview never shows a name
 * already taken (after lowering the start number or uploading elsewhere).
 */
function nextSequencePreview(targetDir) {
  if (config.namingPattern === 'prefix_seq' && targetDir) {
    try {
      return pickSequenceNumber(
        targetDir,
        config.filenamePrefix,
        config.seqNext,
        config.seqStart,
        config.seqDigits
      );
    } catch (_) {}
  }
  return config.seqNext;
}

function buildSampleName(targetDir) {
  return buildBaseFilename({
    namingPattern: config.namingPattern,
    filenamePrefix: config.filenamePrefix,
    seqNumber: nextSequencePreview(targetDir),
    seqDigits: config.seqDigits,
    date: new Date(),
  }) + '.jpg';
}

function buildInfoPayload() {

  const interfaces = getLanInterfaces();
  const primaryIp = interfaces.length > 0 ? interfaces[0].ip : '127.0.0.1';
  const resolvedSaveDir = getResolvedSaveDir();
  const dirCheck = ensureWritableDir(resolvedSaveDir, { create: false });
  const subfolders = dirCheck.ok ? listSubfolders(resolvedSaveDir) : [];
  const { totalCount, totalSize } = dirCheck.ok
    ? listPhotos(resolvedSaveDir, { limit: 1 })
    : { totalCount: 0, totalSize: 0 };

  const sampleName = buildSampleName(dirCheck.ok ? resolvedSaveDir : null);

  return {
    appName: 'SnapLocal',
    platform: process.platform,
    httpPort: config.httpPort,
    httpsPort: config.httpsPort,
    httpsEnabled: Boolean(enableHttps && activeCertInfo),
    primaryIp,
    interfaces,
    urls: {
      dashboard: `http://localhost:${config.httpPort}`,
      shootHttps: `https://${primaryIp}:${config.httpsPort}/shoot`,
      shootHttp: `http://${primaryIp}:${config.httpPort}/shoot`,
    },
    config: {
      saveDir: config.saveDir,
      resolvedSaveDir,
      saveDirName: path.basename(resolvedSaveDir) || resolvedSaveDir,
      writable: dirCheck.ok,
      writableError: dirCheck.error || null,
      namingPattern: config.namingPattern,
      filenamePrefix: config.filenamePrefix,
      seqDigits: config.seqDigits,
      seqStart: config.seqStart,
      seqNext: config.seqNext,
      nextSeqNumber: nextSequencePreview(dirCheck.ok ? resolvedSaveDir : null),
      sampleName,
      pinEnabled: Boolean(config.pinEnabled && config.pinCode),
    },
    subfolders,
    stats: {
      totalCount,
      totalSize,
      clients: getClientCounts(),
    },
  };
}

function serveStaticFile(req, res, filePath) {
  const absPublic = path.resolve(PUBLIC_DIR);
  const absFile = path.resolve(filePath);
  if (!absFile.startsWith(absPublic + path.sep)) {
    return sendJson(res, 403, { ok: false, error: 'Forbidden' });
  }
  if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) {
    return sendJson(res, 404, { ok: false, error: '页面或资源不存在' });
  }
  const ext = path.extname(absFile).toLowerCase();
  const mime = STATIC_MIME[ext] || 'application/octet-stream';
  const stat = fs.statSync(absFile);

  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
    'Permissions-Policy': 'camera=(*), microphone=()',
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(absFile).pipe(res);
}

// ---------------------------------------------------------------------------
// Main Request Router (shared between HTTP and HTTPS servers)
// ---------------------------------------------------------------------------

async function handleRequest(req, res) {
  let urlObj;
  try {
    urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch (_) {
    return sendJson(res, 400, { ok: false, error: '无效请求地址' });
  }

  const pathname = urlObj.pathname;
  const method = req.method || 'GET';

  try {
    // --- Public HTML Pages & Static Assets ---
    if ((method === 'GET' || method === 'HEAD') && pathname === '/') {
      return serveStaticFile(req, res, path.join(PUBLIC_DIR, 'index.html'));
    }
    if ((method === 'GET' || method === 'HEAD') && (pathname === '/shoot' || pathname === '/shoot/')) {
      return serveStaticFile(req, res, path.join(PUBLIC_DIR, 'shoot.html'));
    }
    if ((method === 'GET' || method === 'HEAD') && (pathname.startsWith('/css/') || pathname.startsWith('/js/'))) {
      return serveStaticFile(req, res, path.join(PUBLIC_DIR, pathname.slice(1)));
    }
    if (method === 'GET' && pathname === '/favicon.ico') {
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
        '<rect width="32" height="32" rx="8" fill="#0F766E"/>' +
        '<path d="M11 9l1.5-2h7L21 9h3a2 2 0 012 2v11a2 2 0 01-2 2H8a2 2 0 01-2-2V11a2 2 0 012-2h3z" fill="none" stroke="#fff" stroke-width="2"/>' +
        '<circle cx="16" cy="16.5" r="4" fill="none" stroke="#fff" stroke-width="2"/></svg>';
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
      return res.end(svg);
    }

    // --- Public Status & PIN Authentication ---
    if (method === 'GET' && pathname === '/api/status') {
      const resolvedSaveDir = getResolvedSaveDir();
      const authed = isAuthorized(req, urlObj);
      return sendJson(res, 200, {
        ok: true,
        pinRequired: Boolean(config.pinEnabled && config.pinCode),
        authenticated: authed,
        httpPort: config.httpPort,
        httpsPort: config.httpsPort,
        httpsEnabled: Boolean(enableHttps && activeCertInfo),
        saveDirName: authed ? path.basename(resolvedSaveDir) || resolvedSaveDir : null,
        sampleName: authed
          ? buildBaseFilename({
              namingPattern: config.namingPattern,
              filenamePrefix: config.filenamePrefix,
              date: new Date(),
            }) + '.jpg'
          : null,
      });
    }

    if (method === 'POST' && pathname === '/api/app/exit') {
      if (!isLoopbackRequest(req)) {
        return sendJson(res, 403, { ok: false, error: '仅允许本机操作' });
      }
      const token = String(
        req.headers['x-snaplocal-token'] || urlObj.searchParams.get('token') || ''
      );
      if (!timingSafeEqualStr(token, APP_CONTROL_TOKEN)) {
        return sendJson(res, 403, { ok: false, error: '无效的托盘令牌' });
      }
      sendJson(res, 200, { ok: true });
      setTimeout(() => {
        if (requestAppShutdown) requestAppShutdown();
        else process.exit(0);
      }, 120);
      return;
    }

    if (method === 'POST' && pathname === '/api/auth') {
      const body = await readJsonBody(req);
      const pin = String(body.pin || '').trim();
      if (!config.pinEnabled || !config.pinCode) {
        return sendJson(res, 200, { ok: true, authenticated: true });
      }
      if (!pin || !timingSafeEqualStr(pin, String(config.pinCode))) {
        return sendJson(res, 401, { ok: false, error: 'PIN 访问码不正确，请重试' });
      }
      const token = makeAuthToken(config.pinCode);
      const cookie = `snaplocal_auth=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`;
      return sendJson(res, 200, { ok: true, authenticated: true }, { 'Set-Cookie': cookie });
    }

    // Download local self-signed certificate (optional, for permanent trust on phone)
    if (method === 'GET' && pathname === '/api/cert.crt') {
      if (!activeCertInfo || !activeCertInfo.cert) {
        return sendJson(res, 404, { ok: false, error: '当前未启用本地自签名 HTTPS 证书' });
      }
      res.writeHead(200, {
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': 'attachment; filename="snaplocal-ca.crt"',
      });
      return res.end(activeCertInfo.cert);
    }

    // QR Code SVG generator (offline, pure JS)
    if (method === 'GET' && pathname === '/api/qrcode') {
      const text = urlObj.searchParams.get('text') || '';
      if (!text || text.length > 280) {
        return sendJson(res, 400, { ok: false, error: '二维码内容为空或过长' });
      }
      const svg = generateQrSvg(text, { margin: 2, darkColor: '#111827', lightColor: '#FFFFFF' });
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      return res.end(svg);
    }

    // --- Enforce PIN Auth for all protected API endpoints ---
    if (pathname.startsWith('/api/') && !isAuthorized(req, urlObj)) {
      return sendJson(res, 401, { ok: false, pinRequired: true, error: '需要输入访问 PIN 码' });
    }

    // --- Server-Sent Events Stream ---
    if (method === 'GET' && pathname === '/api/events') {
      const role = urlObj.searchParams.get('role') === 'mobile' ? 'mobile' : 'dashboard';
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const client = { res, role, connectedAt: Date.now() };
      sseClients.add(client);

      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, clients: getClientCounts() })}\n\n`);
      broadcastEvent('clients_updated', getClientCounts());

      req.on('close', () => {
        sseClients.delete(client);
        broadcastEvent('clients_updated', getClientCounts());
      });
      return;
    }

    // --- Server Info & Config ---
    if (method === 'GET' && pathname === '/api/info') {
      return sendJson(res, 200, { ok: true, ...buildInfoPayload() });
    }

    if (method === 'PUT' && pathname === '/api/config') {
      const body = await readJsonBody(req);
      const nextConfig = { ...config };

      if (typeof body.saveDir === 'string') {
        const rawDir = body.saveDir.trim();
        if (!rawDir) {
          return sendJson(res, 400, { ok: false, error: '保存目录不能为空' });
        }
        const resolved = resolveSaveDir(rawDir, PROJECT_ROOT);
        const check = ensureWritableDir(resolved, { create: true });
        if (!check.ok) {
          return sendJson(res, 400, { ok: false, error: check.error });
        }
        nextConfig.saveDir = resolved;
      }

      if (typeof body.namingPattern === 'string') {
        const allowed = new Set(['IMG_compact', 'dashed', 'prefix_compact', 'prefix_seq']);
        if (allowed.has(body.namingPattern)) {
          nextConfig.namingPattern = body.namingPattern;
        }
      }

      if (typeof body.filenamePrefix === 'string') {
        const cleaned = sanitizeSegment(body.filenamePrefix, 30);
        nextConfig.filenamePrefix = cleaned || 'IMG';
      }

      if (body.seqDigits !== undefined) {
        const digits = Number(body.seqDigits);
        if (!Number.isInteger(digits) || digits < 1 || digits > 8) {
          return sendJson(res, 400, { ok: false, error: '编号位数需为 1～8 位' });
        }
        nextConfig.seqDigits = digits;
      }

      if (body.seqStart !== undefined) {
        const start = Number(body.seqStart);
        if (!Number.isInteger(start) || start < 0 || start > 999999) {
          return sendJson(res, 400, { ok: false, error: '起始编号需为 0～999999 的整数' });
        }
        nextConfig.seqStart = start;
        nextConfig.seqNext = start;
      }

      if (typeof body.pinEnabled === 'boolean') {
        if (body.pinEnabled) {
          const newPin = body.pinCode !== undefined ? String(body.pinCode).trim() : nextConfig.pinCode;
          if (!/^\d{4,8}$/.test(newPin)) {
            return sendJson(res, 400, { ok: false, error: '请设置 4～8 位数字 PIN 访问码' });
          }
          nextConfig.pinEnabled = true;
          nextConfig.pinCode = newPin;
        } else {
          nextConfig.pinEnabled = false;
        }
      } else if (typeof body.pinCode === 'string' && body.pinCode.trim()) {
        const newPin = body.pinCode.trim();
        if (!/^\d{4,8}$/.test(newPin)) {
          return sendJson(res, 400, { ok: false, error: 'PIN 访问码需为 4～8 位数字' });
        }
        nextConfig.pinCode = newPin;
      }

      Object.assign(config, nextConfig);
      saveConfigFile(config);

      console.log(`[${logTime()}] 配置已更新 -> 保存目录: ${getResolvedSaveDir()}`);
      const info = buildInfoPayload();
      broadcastEvent('config_updated', {
        config: info.config,
        subfolders: info.subfolders,
        stats: info.stats,
      });

      const headers = {};
      if (config.pinEnabled && config.pinCode) {
        const token = makeAuthToken(config.pinCode);
        headers['Set-Cookie'] = `snaplocal_auth=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`;
      }
      return sendJson(res, 200, { ok: true, ...info }, headers);
    }

    // --- Local Directory Browser & Native File Explorer ---
    if (method === 'GET' && pathname === '/api/fs/browse') {
      const target = urlObj.searchParams.get('path') || getResolvedSaveDir();
      const data = browseLocalDirectory(target);
      return sendJson(res, 200, { ok: true, ...data });
    }

    if (method === 'POST' && pathname === '/api/fs/mkdir') {
      const body = await readJsonBody(req);
      const parentDir = String(body.parent || '').trim();
      const folderName = sanitizeSegment(body.name || '', 60);
      if (!parentDir || !folderName) {
        return sendJson(res, 400, { ok: false, error: '请输入有效的文件夹名称' });
      }
      const target = path.join(path.resolve(parentDir), folderName);
      const check = ensureWritableDir(target, { create: true });
      if (!check.ok) {
        return sendJson(res, 400, { ok: false, error: check.error });
      }
      return sendJson(res, 200, { ok: true, path: target, name: folderName });
    }

    if (method === 'POST' && pathname === '/api/fs/open') {
      const body = await readJsonBody(req);
      const sub = sanitizeSubfolder(body.subfolder || '');
      const base = getResolvedSaveDir();
      const target = sub ? resolveInside(base, sub) : base;
      const result = await openInFileManager(target);
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    // --- Subfolders inside Current Save Directory ---
    if (method === 'GET' && pathname === '/api/subfolders') {
      const saveDir = getResolvedSaveDir();
      const subfolders = listSubfolders(saveDir);
      const sampleName = buildSampleName(saveDir);
      return sendJson(res, 200, {
        ok: true,
        saveDirName: path.basename(saveDir) || saveDir,
        resolvedSaveDir: saveDir,
        nextSeqNumber: nextSequencePreview(saveDir),
        sampleName,
        subfolders,
      });
    }

    if (method === 'POST' && pathname === '/api/subfolders') {
      const body = await readJsonBody(req);
      const name = sanitizeSegment(body.name || '', 50);
      if (!name) {
        return sendJson(res, 400, { ok: false, error: '请输入有效的子文件夹名称（不能包含特殊路径符号）' });
      }
      const saveDir = getResolvedSaveDir();
      const target = resolveInside(saveDir, name);
      fs.mkdirSync(target, { recursive: true });
      const subfolders = listSubfolders(saveDir);
      broadcastEvent('folders_updated', { subfolders });
      return sendJson(res, 200, { ok: true, name, subfolders });
    }

    // --- Shooting Name List (Excel first column) ---
    if (method === 'GET' && pathname === '/api/name-list') {
      return sendJson(res, 200, { ok: true, nameList: nameListStore.getSummary() });
    }

    if (method === 'POST' && pathname === '/api/name-list') {
      const filename = String(urlObj.searchParams.get('filename') || '').slice(0, 200);
      const buffer = await readBody(req, 10 * 1024 * 1024);
      if (!buffer.length) {
        return sendJson(res, 400, { ok: false, error: '没有收到名单文件' });
      }
      const names = parseNameList(buffer, filename);
      const summary = nameListStore.replace(names, filename || '拍摄名单');
      console.log(`[${logTime()}] 已导入拍摄名单 -> ${summary.total} 人 (${summary.title})`);
      broadcastEvent('name_list_updated', { nameList: summary });
      return sendJson(res, 200, { ok: true, nameList: summary });
    }

    if (method === 'POST' && pathname === '/api/name-list/skip') {
      const progress = nameListStore.skip();
      if (!progress) {
        return sendJson(res, 400, { ok: false, error: '当前没有拍摄名单' });
      }
      broadcastEvent('name_progress', progress);
      return sendJson(res, 200, { ok: true, nameProgress: progress });
    }

    if (method === 'POST' && pathname === '/api/name-list/reset') {
      const summary = nameListStore.reset();
      if (!summary) {
        return sendJson(res, 400, { ok: false, error: '当前没有拍摄名单' });
      }
      console.log(`[${logTime()}] 已重置拍摄名单进度 (${summary.title})`);
      broadcastEvent('name_list_updated', { nameList: summary });
      return sendJson(res, 200, { ok: true, nameList: summary });
    }

    if (method === 'DELETE' && pathname === '/api/name-list') {
      nameListStore.clear();
      console.log(`[${logTime()}] 已清空拍摄名单`);
      broadcastEvent('name_list_updated', { nameList: null });
      return sendJson(res, 200, { ok: true, nameList: null });
    }

    // --- Photo Upload & Direct Local Save ---
    if (method === 'POST' && pathname === '/api/upload') {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      const clientId = String(urlObj.searchParams.get('clientId') || '').slice(0, 120);
      const nameListId = String(urlObj.searchParams.get('nameListId') || '').slice(0, 80);
      const nameIndexRaw = String(urlObj.searchParams.get('nameIndex') || '');

      if (clientId) {
        const cached = RECENT_UPLOADS.get(clientId);
        if (cached && Date.now() - cached.at < RECENT_UPLOAD_TTL) {
          console.log(`[${logTime()}] 重复上传已去重 -> ${cached.photo.relPath} (${clientId})`);
          const stats = listPhotos(getResolvedSaveDir(), { limit: 1 });
          req.resume();
          return sendJson(res, 200, {
            ok: true,
            photo: cached.photo,
            deduped: true,
            stats: { totalCount: stats.totalCount, totalSize: stats.totalSize },
            nameProgress: nameListId ? nameListStore.getProgress() : null,
          });
        }
      }

      const rawBody = await readBody(req, MAX_UPLOAD_BYTES);

      let imageBuffer = null;
      let mimeType = ct.split(';')[0].trim();
      let originalName = urlObj.searchParams.get('originalName') || '';
      let customName = urlObj.searchParams.get('customName') || '';
      let subfolder = urlObj.searchParams.get('subfolder') || '';

      if (ct.startsWith('multipart/form-data')) {
        const parsed = parseMultipart(rawBody, req.headers['content-type']);
        const filePart = parsed.files.find((f) => f.fieldName === 'photo') || parsed.files[0];
        if (!filePart || !filePart.data.length) {
          return sendJson(res, 400, { ok: false, error: '未检测到上传的照片文件' });
        }
        imageBuffer = filePart.data;
        mimeType = filePart.contentType;
        originalName = filePart.filename || originalName;
        if (parsed.fields.customName !== undefined) customName = parsed.fields.customName;
        if (parsed.fields.subfolder !== undefined) subfolder = parsed.fields.subfolder;
      } else {
        imageBuffer = rawBody;
      }

      const saveDir = getResolvedSaveDir();

      // Prefix + sequence uses a persistent counter. Compute the next free
      // number right before the synchronous save so two uploads cannot collide.
      let seqNumber = null;
      let seqTargetDir = null;
      if (config.namingPattern === 'prefix_seq' && !customName) {
        const cleanSub = sanitizeSubfolder(subfolder);
        const targetDir = cleanSub ? resolveInside(saveDir, cleanSub) : path.resolve(saveDir);
        fs.mkdirSync(targetDir, { recursive: true });
        seqTargetDir = targetDir;
        seqNumber = pickSequenceNumber(
          targetDir,
          config.filenamePrefix,
          config.seqNext,
          config.seqStart,
          config.seqDigits
        );
      }

      const photo = savePhoto({
        buffer: imageBuffer,
        mimeType,
        originalName,
        customName,
        subfolder,
        saveDir,
        namingPattern: config.namingPattern,
        filenamePrefix: config.filenamePrefix,
        seqNumber,
        seqDigits: config.seqDigits,
      });

      let nextSampleName = null;
      if (seqNumber !== null) {
        config.seqNext = seqNumber + 1;
        saveConfigFile(config);
        nextSampleName = buildSampleName(seqTargetDir);
      }

      console.log(`[${logTime()}] 已保存照片 -> ${photo.fullPath} (${formatBytes(photo.size)})`);

      let nameProgress = null;
      if (nameListId && nameIndexRaw !== '') {
        const index = Number(nameIndexRaw);
        if (Number.isInteger(index)) {
          nameProgress = nameListStore.markDone(nameListId, index, photo.relPath);
          if (nameProgress) {
            console.log(`[${logTime()}] 名单进度 -> ${nameProgress.doneCount}/${nameProgress.total}` +
              (nameProgress.currentName ? `，下一位 ${nameProgress.currentName}` : '，名单已完成'));
            broadcastEvent('name_progress', nameProgress);
          }
        }
      }

      if (clientId) {
        RECENT_UPLOADS.set(clientId, { photo, at: Date.now() });
        pruneRecentUploads();
      }

      const subfolders = listSubfolders(saveDir);
      const { totalCount, totalSize } = listPhotos(saveDir, { limit: 1 });
      broadcastEvent('photo_saved', {
        photo,
        subfolders,
        stats: { totalCount, totalSize },
        nextSampleName,
      });

      return sendJson(res, 200, {
        ok: true,
        photo,
        stats: { totalCount, totalSize },
        nameProgress,
        nextSampleName,
      });
    }

    // --- Photo Listing, Streaming, Rename, Delete ---
    if (method === 'GET' && pathname === '/api/photos') {
      const saveDir = getResolvedSaveDir();
      const filterSubfolder = urlObj.searchParams.get('subfolder') || '__all__';
      const limit = Math.min(Math.max(Number(urlObj.searchParams.get('limit')) || 200, 1), 1000);
      const data = listPhotos(saveDir, { filterSubfolder, limit });
      const subfolders = listSubfolders(saveDir);
      return sendJson(res, 200, { ok: true, ...data, subfolders });
    }

    if ((method === 'GET' || method === 'HEAD') && pathname === '/api/photo-file') {
      const relPath = urlObj.searchParams.get('path') || '';
      if (!relPath) {
        return sendJson(res, 400, { ok: false, error: '缺少文件路径参数' });
      }
      const saveDir = getResolvedSaveDir();
      const absFile = resolveInside(saveDir, relPath);
      if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) {
        return sendJson(res, 404, { ok: false, error: '照片文件不存在' });
      }
      const ext = path.extname(absFile).toLowerCase();
      const mime = EXT_TO_MIME[ext];
      if (!mime) {
        return sendJson(res, 403, { ok: false, error: '不允许访问非图片文件' });
      }

      const stat = fs.statSync(absFile);
      const etag = `"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304);
        return res.end();
      }

      const headers = {
        'Content-Type': mime,
        'Content-Length': stat.size,
        ETag: etag,
        'Cache-Control': 'private, max-age=3600',
      };

      if (urlObj.searchParams.get('download') === '1') {
        const fname = path.basename(absFile);
        const asciiFallback = fname.replace(/[^\x20-\x7e]/g, '_');
        headers['Content-Disposition'] =
          `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fname)}`;
      }

      res.writeHead(200, headers);
      if (method === 'HEAD') return res.end();
      fs.createReadStream(absFile).pipe(res);
      return;
    }

    // --- Batch Export (ZIP / PDF) ---
    if (method === 'POST' && (pathname === '/api/export/zip' || pathname === '/api/export/pdf')) {
      const body = await readJsonBody(req);
      const requested = Array.isArray(body.relPaths) ? body.relPaths : [];
      const relPaths = [
        ...new Set(
          requested
            .filter((item) => typeof item === 'string')
            .map((item) => item.trim())
            .filter((item) => item && item.length <= 400)
        ),
      ];
      if (!relPaths.length) {
        return sendJson(res, 400, { ok: false, error: '请先选择要导出的照片' });
      }
      if (relPaths.length > 300) {
        return sendJson(res, 400, { ok: false, error: '单次最多导出 300 张照片' });
      }

      const saveDir = getResolvedSaveDir();
      const files = [];
      let totalBytes = 0;
      for (const relPath of relPaths) {
        let absFile;
        try {
          absFile = resolveInside(saveDir, relPath);
        } catch (_) {
          continue;
        }
        let stat;
        try {
          stat = fs.statSync(absFile);
        } catch (_) {
          continue;
        }
        if (!stat.isFile()) continue;
        const mime = EXT_TO_MIME[path.extname(absFile).toLowerCase()];
        if (!mime || !mime.startsWith('image/')) continue;
        if (totalBytes + stat.size > 300 * 1024 * 1024) {
          return sendJson(res, 413, { ok: false, error: '所选照片总大小超过 300MB，请分批导出' });
        }
        totalBytes += stat.size;
        files.push({
          name: relPath.replace(/\\/g, '/'),
          data: fs.readFileSync(absFile),
          mtime: stat.mtimeMs,
          size: stat.size,
        });
      }

      if (!files.length) {
        return sendJson(res, 404, { ok: false, error: '所选照片已不存在或不是图片' });
      }

      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp =
        `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_` +
        `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

      if (pathname === '/api/export/zip') {
        const zip = buildZip(files);
        console.log(`[${logTime()}] 批量导出 ZIP -> ${files.length} 张 (${formatBytes(zip.length)})`);
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': zip.length,
          'Content-Disposition': `attachment; filename="SnapLocal_${stamp}.zip"`,
          'Cache-Control': 'no-store',
        });
        return res.end(zip);
      }

      const pdf = buildPdf(files);
      if (!pdf.buffer) {
        return sendJson(res, 400, {
          ok: false,
          error: 'PDF 导出仅支持 JPG 照片，请改用 ZIP 导出',
        });
      }
      console.log(
        `[${logTime()}] 批量导出 PDF -> ${pdf.included} 张` +
          (pdf.skipped.length ? `，跳过 ${pdf.skipped.length} 张非 JPG` : '') +
          ` (${formatBytes(pdf.buffer.length)})`
      );
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': pdf.buffer.length,
        'Content-Disposition': `attachment; filename="SnapLocal_${stamp}.pdf"`,
        'Cache-Control': 'no-store',
        'X-Export-Skipped': String(pdf.skipped.length),
      });
      return res.end(pdf.buffer);
    }

    if (method === 'PATCH' && pathname === '/api/photos') {
      const body = await readJsonBody(req);
      const saveDir = getResolvedSaveDir();
      const updated = renamePhoto(saveDir, body.relPath, body.newName);
      forgetRecentUploadsByRelPath(body.relPath);
      console.log(`[${logTime()}] 已重命名 -> ${body.relPath} => ${updated.relPath}`);
      const renameProgress = nameListStore.renameRelPath(body.relPath, updated.relPath);
      if (renameProgress) broadcastEvent('name_progress', renameProgress);
      broadcastEvent('photo_renamed', { photo: updated });
      return sendJson(res, 200, { ok: true, photo: updated, nameProgress: renameProgress });
    }

    if (method === 'DELETE' && pathname === '/api/photos') {
      const body = await readJsonBody(req);
      const saveDir = getResolvedSaveDir();
      const deleted = deletePhoto(saveDir, body.relPath);
      forgetRecentUploadsByRelPath(deleted.relPath);
      console.log(`[${logTime()}] 已删除照片 -> ${deleted.relPath}`);
      const deleteProgress = nameListStore.unmarkByRelPath(deleted.relPath);
      if (deleteProgress) broadcastEvent('name_progress', deleteProgress);
      const subfolders = listSubfolders(saveDir);
      const { totalCount, totalSize } = listPhotos(saveDir, { limit: 1 });
      broadcastEvent('photo_deleted', {
        relPath: deleted.relPath,
        subfolders,
        stats: { totalCount, totalSize },
      });
      return sendJson(res, 200, {
        ok: true,
        relPath: deleted.relPath,
        stats: { totalCount, totalSize },
        nameProgress: deleteProgress,
      });
    }

    return sendJson(res, 404, { ok: false, error: '接口不存在' });
  } catch (err) {
    const code = err.statusCode || (err.message === '非法路径访问' ? 403 : 400);
    console.error(`[${logTime()}] 请求错误 [${method} ${pathname}]:`, err.message);
    if (!res.headersSent) {
      sendJson(res, code, { ok: false, error: err.message || '服务器内部错误' });
    }
  }
}

// ---------------------------------------------------------------------------
// Server Startup (HTTP + Self-Signed HTTPS)
// ---------------------------------------------------------------------------

function openDefaultBrowser(url) {
  if (process.platform === 'win32') {
    execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true }, () => {});
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => {});
  } else if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
    execFile('xdg-open', [url], () => {});
  }
}

function printStartupBanner() {
  const interfaces = getLanInterfaces();
  const primaryIp = interfaces.length > 0 ? interfaces[0].ip : '127.0.0.1';
  const saveDir = getResolvedSaveDir();
  const divider = '═'.repeat(62);

  console.log(`\n${divider}`);
  console.log('  SnapLocal · 局域网手机拍照本地保存工具 已启动');
  console.log(divider);
  console.log(`  照片保存目录 : ${saveDir}`);
  console.log(`  电脑端控制台 : http://localhost:${config.httpPort}  (打开即可扫码与管理)`);
  console.log('─'.repeat(62));
  console.log('  手机连接同一 Wi-Fi 后，扫码或浏览器访问以下地址拍照:');
  if (enableHttps && activeCertInfo) {
    console.log(`  [推荐·双模式] https://${primaryIp}:${config.httpsPort}/shoot`);
    console.log('               (支持网页实时取景 + 系统相机，首次打开点"高级→继续访问")');
  }
  console.log(`  [免证书直连]  http://${primaryIp}:${config.httpPort}/shoot`);
  console.log('               (无需信任证书，直接调用手机系统原相机高画质拍照)');

  if (interfaces.length > 1) {
    const others = interfaces.slice(1, 4).map((i) => `${i.ip} (${i.name})`).join(', ');
    console.log(`  其他可用网卡 : ${others}`);
  }
  console.log(`${divider}`);
  if (IS_PACKAGED) {
    console.log('  可在系统托盘图标上右键停止服务或退出；详细日志见 SnapLocal.log\n');
  } else {
    console.log('  按 Ctrl + C 可随时停止服务\n');
  }
}

let trayProcess = null;

function startTray() {
  if (!IS_PACKAGED || process.platform !== 'win32' || cli.noTray) return;

  try {
    const trayScript = fs.readFileSync(path.join(BUNDLE_ROOT, 'lib', 'tray.ps1'), 'utf8');
    const encoded = Buffer.from(trayScript, 'utf16le').toString('base64');
    const interfaces = getLanInterfaces();
    const primaryIp = interfaces.length > 0 ? interfaces[0].ip : '127.0.0.1';
    const httpUrl = `http://localhost:${config.httpPort}`;
    const mobileUrl =
      enableHttps && activeCertInfo
        ? `https://${primaryIp}:${config.httpsPort}/shoot`
        : `http://${primaryIp}:${config.httpPort}/shoot`;
    const startedAt = Date.now();

    trayProcess = spawn(
      POWERSHELL_EXE,
      [
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-EncodedCommand',
        encoded,
      ],
      {
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          SNAPLOCAL_TRAY_EXE: process.execPath,
          SNAPLOCAL_TRAY_HTTP_PORT: String(config.httpPort),
          SNAPLOCAL_TRAY_HTTPS_PORT: String(config.httpsPort),
          SNAPLOCAL_TRAY_URL: mobileUrl,
          SNAPLOCAL_TRAY_HTTP_URL: httpUrl,
          SNAPLOCAL_TRAY_PHOTO_DIR: getResolvedSaveDir(),
          SNAPLOCAL_TRAY_TOKEN: APP_CONTROL_TOKEN,
          SNAPLOCAL_TRAY_PID: String(process.pid),
          SNAPLOCAL_TRAY_NO_HTTPS: enableHttps && activeCertInfo ? '0' : '1',
          SNAPLOCAL_TRAY_LOG: LOG_PATH,
        },
      }
    );

    trayProcess.on('error', (err) => {
      console.warn('[托盘] 启动失败:', err.message);
    });

    trayProcess.on('exit', (code) => {
      const lifetime = Date.now() - startedAt;
      console.log(`[托盘] 进程已退出 (code=${code}, ${lifetime}ms)`);
      if (lifetime < 4000) {
        showFatalError('系统托盘启动失败，服务已停止。\n请查看 SnapLocal.log 了解详情。');
      }
      if (requestAppShutdown) setTimeout(requestAppShutdown, 300);
    });

    trayProcess.unref();
    console.log(`[托盘] 已启动，手机访问地址: ${mobileUrl}`);
  } catch (err) {
    console.warn('[托盘] 启动失败:', err.message);
    showFatalError(`系统托盘启动失败: ${err.message}`);
  }
}

function startServers() {
  const interfaces = getLanInterfaces();
  const lanIps = interfaces.map((i) => i.ip);

  // Start HTTP server bound to 0.0.0.0 for full LAN access
  const httpServer = http.createServer(handleRequest);

  httpServer.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      showFatalError(
        `HTTP 端口 ${config.httpPort} 已被占用。\n\n` +
          `请关闭占用该端口的程序，或改用：\n` +
          `SnapLocal.exe --port ${config.httpPort + 1} --https-port ${config.httpsPort + 1}`
      );
    } else {
      showFatalError(`HTTP 服务启动失败：${err.message}`);
    }
    setTimeout(() => process.exit(1), 300);
  });

  // Optionally start HTTPS server for LAN WebRTC getUserMedia() live viewfinder
  let httpsServer = null;
  if (enableHttps) {
    try {
      activeCertInfo = ensureLocalCert(CERT_DIR, lanIps);
      httpsServer = https.createServer(
        { key: activeCertInfo.key, cert: activeCertInfo.cert },
        handleRequest
      );
      httpsServer.on('error', (err) => {
        console.warn(`[警告] HTTPS 端口 ${config.httpsPort} 启动失败 (${err.message})，已仅保留 HTTP 模式。`);
        enableHttps = false;
        activeCertInfo = null;
      });
    } catch (err) {
      console.warn(`[警告] 本地 HTTPS 证书生成失败 (${err.message})，已仅保留 HTTP 模式。`);
      enableHttps = false;
      activeCertInfo = null;
    }
  }

  const onReady = () => {
    printStartupBanner();
    startTray();
    if (cli.openBrowser) {
      openDefaultBrowser(`http://localhost:${config.httpPort}`);
    }
  };

  httpServer.listen(config.httpPort, '0.0.0.0', () => {
    if (httpsServer && enableHttps) {
      httpsServer.listen(config.httpsPort, '0.0.0.0', onReady);
    } else {
      onReady();
    }
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n正在关闭服务...');
    for (const c of sseClients) {
      try {
        c.res.end();
      } catch (_) {}
    }
    sseClients.clear();
    httpServer.close(() => {
      if (httpsServer) {
        httpsServer.close(() => process.exit(0));
      } else {
        process.exit(0);
      }
    });
    setTimeout(() => process.exit(0), 1500).unref();
  };

  requestAppShutdown = shutdown;
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServers();
