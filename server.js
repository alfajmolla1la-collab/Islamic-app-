import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';

const PORT = Number(process.env.PORT) || 3000;
const MAX_APK_BYTES = 500 * 1024 * 1024; // 500 MB
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB chunks (safe under 32 MB proxy limit)
const PENDING_TTL_MS = 60 * 60 * 1000; // 1 hour
const SESSION_TTL_SEC = 12 * 60 * 60; // 12 hours
const SESSION_TTL_MS = SESSION_TTL_SEC * 1000;
const COOKIE_NAME = 'apkstore_admin';
const ID_REGEX = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

const VALID_CATEGORIES = new Set([
  'Games',
  'Tools',
  'Social',
  'Education',
  'Entertainment',
  'Productivity',
  'Finance',
  'Other',
]);

const ROOT_DIR = process.cwd();
const PUBLIC_DIR = path.resolve(ROOT_DIR, 'public');
const DATA_DIR = path.resolve(ROOT_DIR, 'data');
const APPS_DB_FILE = path.resolve(DATA_DIR, 'apps.json');
const ADMIN_CLAIM_FILE = path.resolve(DATA_DIR, 'admin-claim.json');

const UPLOADS_DIR = path.resolve(ROOT_DIR, 'uploads');
const APK_DIR = path.resolve(UPLOADS_DIR, 'apks');
const ICON_DIR = path.resolve(UPLOADS_DIR, 'icons');
const SCREENSHOT_DIR = path.resolve(UPLOADS_DIR, 'screenshots');
const CHUNKS_DIR = path.resolve(UPLOADS_DIR, 'chunks');

for (const dir of [PUBLIC_DIR, DATA_DIR, APK_DIR, ICON_DIR, SCREENSHOT_DIR, CHUNKS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

if (!fs.existsSync(APPS_DB_FILE)) {
  fs.writeFileSync(APPS_DB_FILE, '[]\n', 'utf8');
}

const SECRET =
  process.env.SECRET && process.env.SECRET.trim().length >= 16
    ? process.env.SECRET.trim()
    : crypto.randomBytes(32).toString('hex');

const revokedJtis = new Set();
const loginAttempts = new Map();
const pendingUploads = new Map();
const completedChunkApks = new Map();

function hasEnvCredentials() {
  return Boolean(
    process.env.ADMIN_USER &&
      process.env.ADMIN_USER.trim().length > 0 &&
      process.env.ADMIN_PASS &&
      process.env.ADMIN_PASS.trim().length > 0,
  );
}

function hasClaimedCredentials() {
  return fs.existsSync(ADMIN_CLAIM_FILE);
}

function sha256Buf(val) {
  return crypto.createHash('sha256').update(String(val), 'utf8').digest();
}

function timingSafeEqualStr(a, b) {
  return crypto.timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function verifyCredentials(username, password) {
  const normalizedUser = String(username || '').trim().toLowerCase();
  if (hasEnvCredentials()) {
    const envUser = process.env.ADMIN_USER.trim().toLowerCase();
    const envPass = process.env.ADMIN_PASS.trim();
    const userOk = timingSafeEqualStr(normalizedUser, envUser);
    const passOk = timingSafeEqualStr(password, envPass);
    return userOk && passOk;
  }

  if (hasClaimedCredentials()) {
    try {
      const saved = JSON.parse(fs.readFileSync(ADMIN_CLAIM_FILE, 'utf8'));
      if (!saved || !saved.username || !saved.salt || !saved.hash) return false;
      const userOk = timingSafeEqualStr(normalizedUser, String(saved.username).trim().toLowerCase());
      const derived = crypto.scryptSync(password, saved.salt, 64);
      const stored = Buffer.from(saved.hash, 'hex');
      if (derived.length !== stored.length) return false;
      const passOk = crypto.timingSafeEqual(derived, stored);
      return userOk && passOk;
    } catch {
      return false;
    }
  }

  return false;
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

function signSessionToken(username) {
  const exp = Date.now() + SESSION_TTL_MS;
  const jti = crypto.randomUUID();
  const payload = Buffer.from(JSON.stringify({ u: username, exp, jti }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot === -1) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!payload || !sig) return null;

  const expectedSig = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
      return null;
    }
    if (!parsed.jti || revokedJtis.has(parsed.jti)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isHttpsRequest(req) {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim() === 'https') {
    return true;
  }
  return false;
}

function setSessionCookie(req, res, token) {
  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${SESSION_TTL_SEC}`,
    'HttpOnly',
  ];
  if (isHttpsRequest(req)) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(req, res) {
  const attrs = [`${COOKIE_NAME}=`, 'Path=/', 'Max-Age=0', 'HttpOnly'];
  if (isHttpsRequest(req)) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function verifyCsrf(req) {
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') {
    return true;
  }
  const origin = req.headers.origin;
  const expectedHost = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (origin) {
    try {
      const originHost = new URL(origin).host;
      if (expectedHost && originHost === expectedHost) return true;
    } catch {
      return false;
    }
    return false;
  }
  return false;
}

function getAuthenticatedAdmin(req) {
  const cookies = parseCookies(req.headers.cookie);
  return verifySessionToken(cookies[COOKIE_NAME]);
}

function requireAdmin(req, res, next) {
  const session = getAuthenticatedAdmin(req);
  if (!session) {
    res.status(401).json({ error: 'Admin login zaroori hai.' });
    return;
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !verifyCsrf(req)) {
    res.status(403).json({ error: 'Invalid request origin.' });
    return;
  }
  req.adminUser = session.u;
  req.adminSession = session;
  next();
}

function confinePath(baseDir, fileName) {
  const resolved = path.resolve(baseDir, fileName);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Unsafe path rejected');
  }
  return resolved;
}

function unlinkSafe(baseDir, fileName) {
  if (!fileName) return;
  try {
    const target = confinePath(baseDir, fileName);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
    }
  } catch {
    // ignore cleanup errors
  }
}

function cleanupPendingUpload(uploadId) {
  const pending = pendingUploads.get(uploadId);
  if (!pending) return;
  pendingUploads.delete(uploadId);
  if (pending.partPath && fs.existsSync(pending.partPath)) {
    try {
      fs.unlinkSync(pending.partPath);
    } catch {
      // ignore
    }
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [uploadId, item] of pendingUploads.entries()) {
    if (now - item.createdAt > PENDING_TTL_MS) {
      cleanupPendingUpload(uploadId);
    }
  }
  for (const [tokenId, item] of completedChunkApks.entries()) {
    if (now - item.createdAt > PENDING_TTL_MS) {
      completedChunkApks.delete(tokenId);
      unlinkSafe(APK_DIR, item.filename);
    }
  }
}, 10 * 60 * 1000).unref();

function cleanupUploadedFiles(filesObj) {
  if (!filesObj) return;
  const all = [
    ...(filesObj.apk || []),
    ...(filesObj.icon || []),
    ...(filesObj.screenshots || []),
  ];
  for (const file of all) {
    if (file && file.path && fs.existsSync(file.path)) {
      try {
        fs.unlinkSync(file.path);
      } catch {
        // ignore
      }
    }
  }
}

function readApps() {
  if (!fs.existsSync(APPS_DB_FILE)) return [];
  try {
    const raw = fs.readFileSync(APPS_DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeApps(apps) {
  const tmp = `${APPS_DB_FILE}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(apps, null, 2), 'utf8');
  fs.renameSync(tmp, APPS_DB_FILE);
}

function cleanText(val, maxLen) {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function toPublicApp(app) {
  return {
    id: app.id,
    name: app.name,
    developer: app.developer,
    version: app.version,
    category: app.category,
    size: app.size,
    downloads: app.downloads || 0,
    description: app.description || '',
    whatsNew: app.whatsNew || '',
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
    iconUrl: app.iconFile ? `/media/icons/${app.id}` : null,
    screenshotUrls: Array.isArray(app.screenshotFiles)
      ? app.screenshotFiles.map((_, idx) => `/media/screenshots/${app.id}/${idx}`)
      : [],
    downloadUrl: `/download/${app.id}`,
  };
}

function detectImageMimeFromFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(12);
    const bytesRead = fs.readSync(fd, buf, 0, 12, 0);
    if (bytesRead < 12) return null;

    if (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return 'image/png';
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return 'image/jpeg';
    }
    if (
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return 'image/webp';
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function verifyApkMagicHeader(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, buf, 0, 4, 0);
    if (bytesRead < 4) return false;
    return buf[0] === 0x50 && buf[1] === 0x4b;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const storage = multer.diskStorage({
  destination: (_req, file, cb) => {
    if (file.fieldname === 'apk') {
      cb(null, APK_DIR);
    } else if (file.fieldname === 'icon') {
      cb(null, ICON_DIR);
    } else if (file.fieldname === 'screenshots') {
      cb(null, SCREENSHOT_DIR);
    } else {
      cb(new Error('INVALID_FIELD'), UPLOADS_DIR);
    }
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (file.fieldname === 'apk') {
      cb(null, `${crypto.randomUUID()}.apk`);
    } else if (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp') {
      cb(null, `${crypto.randomUUID()}${ext}`);
    } else {
      cb(null, `${crypto.randomUUID()}.img`);
    }
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_APK_BYTES,
    files: 10,
    fields: 14,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (file.fieldname === 'apk') {
      if (ext !== '.apk') {
        cb(new Error('INVALID_APK_TYPE'));
        return;
      }
      cb(null, true);
      return;
    }

    if (file.fieldname === 'icon' || file.fieldname === 'screenshots') {
      const allowedMimes = ['image/png', 'image/jpeg', 'image/webp'];
      const allowedExts = ['.png', '.jpg', '.jpeg', '.webp'];
      if (!allowedMimes.includes(file.mimetype) || !allowedExts.includes(ext)) {
        cb(new Error('INVALID_IMAGE_TYPE'));
        return;
      }
      cb(null, true);
      return;
    }

    cb(new Error('INVALID_FIELD'));
  },
});

const appUploadMiddleware = upload.fields([
  { name: 'apk', maxCount: 1 },
  { name: 'icon', maxCount: 1 },
  { name: 'screenshots', maxCount: 8 },
]);

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '128kb' }));

// Block any direct access to /uploads, /data, or raw .apk files (403 Forbidden)
app.use((req, res, next) => {
  const lowerPath = req.path.toLowerCase();
  if (
    lowerPath.startsWith('/uploads') ||
    lowerPath.startsWith('/data') ||
    lowerPath.endsWith('.apk')
  ) {
    res.status(403).json({
      error: 'Direct access to internal files is forbidden. Use /download/:id.',
    });
    return;
  }
  next();
});

app.use(express.static(PUBLIC_DIR, { extensions: ['html'] }));

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

// Public Store APIs (never expose internal file names)
app.get('/api/apps', (req, res) => {
  const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';
  const search = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

  let list = readApps();

  if (category && category !== 'All') {
    list = list.filter((item) => item.category === category);
  }

  if (search) {
    list = list.filter(
      (item) =>
        item.name.toLowerCase().includes(search) ||
        item.developer.toLowerCase().includes(search) ||
        item.category.toLowerCase().includes(search) ||
        (item.description && item.description.toLowerCase().includes(search)),
    );
  }

  res.json({ apps: list.map(toPublicApp) });
});

app.get('/api/apps/:id', (req, res) => {
  const { id } = req.params;
  if (!ID_REGEX.test(id)) {
    res.status(400).json({ error: 'Invalid app ID.' });
    return;
  }
  const found = readApps().find((item) => item.id === id);
  if (!found) {
    res.status(404).json({ error: 'App nahi mila.' });
    return;
  }
  res.json({ app: toPublicApp(found) });
});

// Safe Media Serving Routes
app.get('/media/icons/:id', (req, res) => {
  const { id } = req.params;
  if (!ID_REGEX.test(id)) {
    res.status(400).send('Invalid ID');
    return;
  }
  const found = readApps().find((item) => item.id === id);
  if (!found || !found.iconFile) {
    res.status(404).send('Icon not found');
    return;
  }
  let target;
  try {
    target = confinePath(ICON_DIR, found.iconFile);
  } catch {
    res.status(403).send('Forbidden');
    return;
  }
  if (!fs.existsSync(target)) {
    res.status(404).send('Icon missing');
    return;
  }
  const mime = found.iconMime || detectImageMimeFromFile(target) || 'image/png';
  res.setHeader('Content-Type', mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(target);
});

app.get('/media/screenshots/:id/:index', (req, res) => {
  const { id, index: rawIndex } = req.params;
  if (!ID_REGEX.test(id)) {
    res.status(400).send('Invalid ID');
    return;
  }
  const idx = Number(rawIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx > 7) {
    res.status(400).send('Invalid screenshot index');
    return;
  }
  const found = readApps().find((item) => item.id === id);
  if (!found || !Array.isArray(found.screenshotFiles) || !found.screenshotFiles[idx]) {
    res.status(404).send('Screenshot not found');
    return;
  }
  let target;
  try {
    target = confinePath(SCREENSHOT_DIR, found.screenshotFiles[idx]);
  } catch {
    res.status(403).send('Forbidden');
    return;
  }
  if (!fs.existsSync(target)) {
    res.status(404).send('Screenshot missing');
    return;
  }
  const mime = detectImageMimeFromFile(target) || 'image/png';
  res.setHeader('Content-Type', mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(target);
});

// Exclusive APK Download Route
app.get('/download/:id', (req, res) => {
  const { id } = req.params;
  if (!ID_REGEX.test(id)) {
    res.status(400).json({ error: 'Invalid app ID.' });
    return;
  }

  const apps = readApps();
  const idx = apps.findIndex((item) => item.id === id);
  if (idx === -1) {
    res.status(404).json({ error: 'App nahi mila.' });
    return;
  }

  const record = apps[idx];
  let apkPath;
  try {
    apkPath = confinePath(APK_DIR, record.apkFile);
  } catch {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  if (!fs.existsSync(apkPath)) {
    res.status(404).json({ error: 'APK file server par maujood nahi hai.' });
    return;
  }

  const rangeHeader = req.headers.range;
  if (!rangeHeader || rangeHeader.startsWith('bytes=0-')) {
    apps[idx] = { ...record, downloads: (record.downloads || 0) + 1 };
    writeApps(apps);
  }

  const safeBase = (record.name || 'app')
    .replace(/[^\w.\- ]+/g, '_')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 60);
  const safeVer = (record.version || '')
    .replace(/[^\w.\-]+/g, '_')
    .slice(0, 20);
  const downloadFilename = safeVer ? `${safeBase}-v${safeVer}.apk` : `${safeBase}.apk`;

  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', `attachment; filename="${downloadFilename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(apkPath);
});

// Admin Auth Routes
app.get('/api/admin/status', (req, res) => {
  const envConfigured = hasEnvCredentials();
  const claimed = hasClaimedCredentials();
  const session = getAuthenticatedAdmin(req);
  res.json({
    authenticated: Boolean(session),
    username: session ? session.u : null,
    needsSetup: !envConfigured && !claimed,
    managedByEnv: envConfigured,
  });
});

app.post('/api/admin/setup', (req, res) => {
  if (!verifyCsrf(req)) {
    res.status(403).json({ error: 'Invalid request origin.' });
    return;
  }
  if (hasEnvCredentials() || hasClaimedCredentials()) {
    res.status(409).json({ error: 'Admin account pehle se set hai.' });
    return;
  }

  const username = cleanText(req.body?.username, 64);
  const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';

  if (username.length < 3) {
    res.status(400).json({ error: 'Username kam se kam 3 aksharon ka hona chahiye.' });
    return;
  }
  if (password.length < 6 || password.length > 128) {
    res.status(400).json({ error: 'Password 6 se 128 aksharon ke beech hona chahiye.' });
    return;
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');

  try {
    fs.writeFileSync(
      ADMIN_CLAIM_FILE,
      JSON.stringify({ username, salt, hash, createdAt: new Date().toISOString() }, null, 2),
      { flag: 'wx', mode: 0o600 },
    );
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      res.status(409).json({ error: 'Admin account pehle hi claim ho chuka hai.' });
      return;
    }
    res.status(500).json({ error: 'Admin setup save nahi ho saka.' });
    return;
  }

  const token = signSessionToken(username);
  setSessionCookie(req, res, token);
  res.status(201).json({ ok: true, username });
});

app.post('/api/admin/login', (req, res) => {
  if (!verifyCsrf(req)) {
    res.status(403).json({ error: 'Invalid request origin.' });
    return;
  }

  const ip = req.ip || 'unknown';
  const now = Date.now();
  const attempt = loginAttempts.get(ip);

  if (attempt && now < attempt.resetAt && attempt.count >= 15) {
    res.status(429).json({ error: 'Bahut zyada galat koshish. 15 minute baad try karein.' });
    return;
  }

  if (!hasEnvCredentials() && !hasClaimedCredentials()) {
    res.status(400).json({ error: 'Pehle admin account setup karein.' });
    return;
  }

  const username = cleanText(req.body?.username, 64);
  const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';

  if (!username || !password || !verifyCredentials(username, password)) {
    const nextCount = attempt && now < attempt.resetAt ? attempt.count + 1 : 1;
    loginAttempts.set(ip, {
      count: nextCount,
      resetAt: attempt && now < attempt.resetAt ? attempt.resetAt : now + 15 * 60 * 1000,
    });
    res.status(401).json({
      error: hasEnvCredentials()
        ? 'Galat username ya password. Settings -> Secrets me set ADMIN_USER aur ADMIN_PASS check karein.'
        : 'Galat username ya password.',
    });
    return;
  }

  loginAttempts.delete(ip);
  const token = signSessionToken(username);
  setSessionCookie(req, res, token);
  res.json({ ok: true, username });
});

app.post('/api/admin/logout', (req, res) => {
  if (!verifyCsrf(req)) {
    res.status(403).json({ error: 'Invalid request origin.' });
    return;
  }
  const session = getAuthenticatedAdmin(req);
  if (session && session.jti) {
    revokedJtis.add(session.jti);
  }
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.post('/api/admin/change-password', requireAdmin, (req, res) => {
  if (hasEnvCredentials()) {
    res.status(400).json({
      error:
        'Credentials environment variables (ADMIN_USER / ADMIN_PASS) se set hain. Settings -> Secrets ya .env me badlein.',
    });
    return;
  }

  if (!hasClaimedCredentials()) {
    res.status(400).json({ error: 'Admin account setup nahi hai.' });
    return;
  }

  const currentPassword =
    typeof req.body?.currentPassword === 'string' ? req.body.currentPassword.trim() : '';
  const newPassword =
    typeof req.body?.newPassword === 'string' ? req.body.newPassword.trim() : '';
  const requestedUsername = cleanText(req.body?.newUsername, 64);
  const nextUsername = requestedUsername || req.adminUser;

  if (!currentPassword || !verifyCredentials(req.adminUser, currentPassword)) {
    res.status(401).json({ error: 'Purana password galat hai.' });
    return;
  }

  if (nextUsername.length < 3) {
    res.status(400).json({ error: 'Username kam se kam 3 aksharon ka hona chahiye.' });
    return;
  }

  if (newPassword.length < 6 || newPassword.length > 128) {
    res.status(400).json({ error: 'Naya password 6 se 128 aksharon ke beech hona chahiye.' });
    return;
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(newPassword, salt, 64).toString('hex');
  const tmpFile = `${ADMIN_CLAIM_FILE}.${crypto.randomUUID()}.tmp`;

  try {
    fs.writeFileSync(
      tmpFile,
      JSON.stringify(
        {
          username: nextUsername,
          salt,
          hash,
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    fs.renameSync(tmpFile, ADMIN_CLAIM_FILE);
  } catch {
    if (fs.existsSync(tmpFile)) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore cleanup failure
      }
    }
    res.status(500).json({ error: 'Naya password save karne me server error aaya.' });
    return;
  }

  if (req.adminSession && req.adminSession.jti) {
    revokedJtis.add(req.adminSession.jti);
  }
  const freshToken = signSessionToken(nextUsername);
  setSessionCookie(req, res, freshToken);
  res.json({ ok: true, username: nextUsername });
});

// Chunked APK Upload Endpoints (4 MB chunks -> reliable up to 500 MB behind 32 MB proxies)
app.post('/api/admin/upload/init', requireAdmin, (req, res) => {
  const fileName = cleanText(req.body?.fileName, 200);
  const size = Number(req.body?.size);
  const totalChunks = Number(req.body?.totalChunks);

  if (!fileName || !fileName.toLowerCase().endsWith('.apk')) {
    res.status(400).json({ error: 'APK field me sirf .apk file allowed hai.' });
    return;
  }
  if (!Number.isInteger(size) || size <= 0 || size > MAX_APK_BYTES) {
    res.status(400).json({ error: 'File size 1 byte se 500 MB ke beech honi chahiye.' });
    return;
  }
  const expectedChunks = Math.ceil(size / CHUNK_SIZE_BYTES);
  if (!Number.isInteger(totalChunks) || totalChunks !== expectedChunks) {
    res.status(400).json({ error: 'Invalid chunk count.' });
    return;
  }

  const uploadId = crypto.randomUUID();
  const partPath = confinePath(CHUNKS_DIR, `${uploadId}.part`);
  fs.writeFileSync(partPath, Buffer.alloc(0));

  pendingUploads.set(uploadId, {
    id: uploadId,
    size,
    totalChunks,
    receivedChunks: new Set(),
    partPath,
    createdAt: Date.now(),
  });

  res.status(201).json({ uploadId, chunkSize: CHUNK_SIZE_BYTES });
});

app.put(
  '/api/admin/upload/:uploadId/chunk/:index',
  requireAdmin,
  express.raw({ type: '*/*', limit: '5mb' }),
  (req, res) => {
    const { uploadId, index: rawIndex } = req.params;
    if (!ID_REGEX.test(uploadId)) {
      res.status(400).json({ error: 'Invalid upload ID.' });
      return;
    }

    const pending = pendingUploads.get(uploadId);
    if (!pending) {
      res.status(404).json({ error: 'Upload session expired ya nahi mila.' });
      return;
    }

    const index = Number(rawIndex);
    if (!Number.isInteger(index) || index < 0 || index >= pending.totalChunks) {
      res.status(400).json({ error: 'Invalid chunk index.' });
      return;
    }

    const chunk = req.body;
    if (!Buffer.isBuffer(chunk) || chunk.length === 0 || chunk.length > CHUNK_SIZE_BYTES) {
      res.status(400).json({ error: 'Invalid chunk data.' });
      return;
    }

    const expectedOffset = index * CHUNK_SIZE_BYTES;
    const expectedLen = Math.min(CHUNK_SIZE_BYTES, pending.size - expectedOffset);
    if (chunk.length !== expectedLen) {
      res.status(400).json({ error: 'Chunk size mismatch.' });
      return;
    }

    let fd;
    try {
      fd = fs.openSync(pending.partPath, 'r+');
      fs.writeSync(fd, chunk, 0, chunk.length, expectedOffset);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }

    pending.receivedChunks.add(index);
    res.json({ ok: true, received: pending.receivedChunks.size, total: pending.totalChunks });
  },
);

app.post('/api/admin/upload/:uploadId/complete', requireAdmin, (req, res) => {
  const { uploadId } = req.params;
  if (!ID_REGEX.test(uploadId)) {
    res.status(400).json({ error: 'Invalid upload ID.' });
    return;
  }

  const pending = pendingUploads.get(uploadId);
  if (!pending) {
    res.status(404).json({ error: 'Upload session expired ya nahi mila.' });
    return;
  }

  if (pending.receivedChunks.size !== pending.totalChunks) {
    res.status(400).json({ error: 'Upload adhoora hai: kuch chunks missing hain.' });
    return;
  }

  try {
    const stat = fs.statSync(pending.partPath);
    if (stat.size !== pending.size) {
      cleanupPendingUpload(uploadId);
      res.status(400).json({ error: 'Uploaded APK file size mismatch.' });
      return;
    }

    if (!verifyApkMagicHeader(pending.partPath)) {
      cleanupPendingUpload(uploadId);
      res.status(400).json({ error: 'Invalid .apk binary file.' });
      return;
    }

    const filename = `${crypto.randomUUID()}.apk`;
    const finalPath = confinePath(APK_DIR, filename);
    fs.renameSync(pending.partPath, finalPath);
    pendingUploads.delete(uploadId);

    const chunkedApkId = crypto.randomUUID();
    completedChunkApks.set(chunkedApkId, {
      filename,
      size: pending.size,
      createdAt: Date.now(),
    });

    res.json({ chunkedApkId, size: pending.size });
  } catch (err) {
    cleanupPendingUpload(uploadId);
    console.error('Chunked upload finalize error:', err);
    res.status(500).json({ error: 'APK finalize karne me server error aaya.' });
  }
});

app.delete('/api/admin/upload/:uploadId', requireAdmin, (req, res) => {
  const { uploadId } = req.params;
  if (!ID_REGEX.test(uploadId)) {
    res.status(400).json({ error: 'Invalid upload ID.' });
    return;
  }
  cleanupPendingUpload(uploadId);
  res.json({ ok: true });
});

// Admin App Management Routes
app.get('/api/admin/apps', requireAdmin, (_req, res) => {
  const apps = readApps();
  res.json({ apps: apps.map(toPublicApp) });
});

app.post('/api/admin/apps', requireAdmin, appUploadMiddleware, (req, res) => {
  const files = req.files || {};
  const directApk = files.apk?.[0];
  const chunkedApkId = cleanText(req.body?.chunkedApkId, 64);
  const iconFile = files.icon?.[0];
  const screenshotFiles = files.screenshots || [];

  const consumeStagedChunked = () => {
    if (chunkedApkId && completedChunkApks.has(chunkedApkId)) {
      const staged = completedChunkApks.get(chunkedApkId);
      completedChunkApks.delete(chunkedApkId);
      unlinkSafe(APK_DIR, staged.filename);
    }
  };

  const name = cleanText(req.body?.name, 80);
  const developer = cleanText(req.body?.developer, 80);
  const version = cleanText(req.body?.version, 32);
  const categoryRaw = cleanText(req.body?.category, 32);
  const category = VALID_CATEGORIES.has(categoryRaw) ? categoryRaw : 'Other';
  const description = cleanText(req.body?.description, 2000);
  const whatsNew = cleanText(req.body?.whatsNew, 1000);

  let resolvedApkFile = null;
  let resolvedApkSize = 0;

  if (directApk) {
    if (!verifyApkMagicHeader(directApk.path)) {
      cleanupUploadedFiles(files);
      consumeStagedChunked();
      res.status(400).json({ error: 'Invalid .apk binary file.' });
      return;
    }
    resolvedApkFile = directApk.filename;
    resolvedApkSize = directApk.size;
  } else if (chunkedApkId && ID_REGEX.test(chunkedApkId) && completedChunkApks.has(chunkedApkId)) {
    const staged = completedChunkApks.get(chunkedApkId);
    resolvedApkFile = staged.filename;
    resolvedApkSize = staged.size;
  }

  if (!name || !developer || !version || !resolvedApkFile) {
    cleanupUploadedFiles(files);
    consumeStagedChunked();
    res.status(400).json({
      error: 'App ka naam, developer, version aur .apk file zaroori hain.',
    });
    return;
  }

  let iconMime = null;
  if (iconFile) {
    iconMime = detectImageMimeFromFile(iconFile.path);
    if (!iconMime) {
      cleanupUploadedFiles(files);
      consumeStagedChunked();
      res.status(400).json({ error: 'Icon sirf valid PNG, JPG ya WebP image ho sakta hai.' });
      return;
    }
  }

  for (const shot of screenshotFiles) {
    if (!detectImageMimeFromFile(shot.path)) {
      cleanupUploadedFiles(files);
      consumeStagedChunked();
      res.status(400).json({
        error: 'Screenshots sirf valid PNG, JPG ya WebP images ho sakte hain.',
      });
      return;
    }
  }

  if (chunkedApkId && completedChunkApks.has(chunkedApkId)) {
    completedChunkApks.delete(chunkedApkId);
  }

  const nowIso = new Date().toISOString();
  const record = {
    id: crypto.randomUUID(),
    name,
    developer,
    version,
    category,
    size: resolvedApkSize,
    downloads: 0,
    description,
    whatsNew,
    apkFile: resolvedApkFile,
    iconFile: iconFile ? iconFile.filename : null,
    iconMime,
    screenshotFiles: screenshotFiles.map((s) => s.filename),
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const apps = readApps();
  apps.unshift(record);
  writeApps(apps);

  res.status(201).json({ app: toPublicApp(record) });
});

app.put('/api/admin/apps/:id', requireAdmin, appUploadMiddleware, (req, res) => {
  const { id } = req.params;
  const files = req.files || {};
  const chunkedApkId = cleanText(req.body?.chunkedApkId, 64);

  const consumeStagedChunked = () => {
    if (chunkedApkId && completedChunkApks.has(chunkedApkId)) {
      const staged = completedChunkApks.get(chunkedApkId);
      completedChunkApks.delete(chunkedApkId);
      unlinkSafe(APK_DIR, staged.filename);
    }
  };

  if (!ID_REGEX.test(id)) {
    cleanupUploadedFiles(files);
    consumeStagedChunked();
    res.status(400).json({ error: 'Invalid app ID.' });
    return;
  }

  const apps = readApps();
  const idx = apps.findIndex((item) => item.id === id);
  if (idx === -1) {
    cleanupUploadedFiles(files);
    consumeStagedChunked();
    res.status(404).json({ error: 'App nahi mila.' });
    return;
  }

  const existing = apps[idx];
  const newDirectApk = files.apk?.[0];
  const newIcon = files.icon?.[0];
  const newScreenshots = files.screenshots || [];

  let nextApkFile = null;
  let nextApkSize = existing.size;

  if (newDirectApk) {
    if (!verifyApkMagicHeader(newDirectApk.path)) {
      cleanupUploadedFiles(files);
      consumeStagedChunked();
      res.status(400).json({ error: 'Invalid .apk binary file.' });
      return;
    }
    nextApkFile = newDirectApk.filename;
    nextApkSize = newDirectApk.size;
  } else if (chunkedApkId && ID_REGEX.test(chunkedApkId) && completedChunkApks.has(chunkedApkId)) {
    const staged = completedChunkApks.get(chunkedApkId);
    nextApkFile = staged.filename;
    nextApkSize = staged.size;
  }

  let newIconMime = existing.iconMime;
  if (newIcon) {
    newIconMime = detectImageMimeFromFile(newIcon.path);
    if (!newIconMime) {
      cleanupUploadedFiles(files);
      consumeStagedChunked();
      res.status(400).json({ error: 'Icon sirf valid PNG, JPG ya WebP image ho sakta hai.' });
      return;
    }
  }

  for (const shot of newScreenshots) {
    if (!detectImageMimeFromFile(shot.path)) {
      cleanupUploadedFiles(files);
      consumeStagedChunked();
      res.status(400).json({
        error: 'Screenshots sirf valid PNG, JPG ya WebP images ho sakte hain.',
      });
      return;
    }
  }

  if (chunkedApkId && completedChunkApks.has(chunkedApkId)) {
    completedChunkApks.delete(chunkedApkId);
  }

  const name = cleanText(req.body?.name, 80) || existing.name;
  const developer = cleanText(req.body?.developer, 80) || existing.developer;
  const version = cleanText(req.body?.version, 32) || existing.version;
  const categoryRaw = cleanText(req.body?.category, 32);
  const category = VALID_CATEGORIES.has(categoryRaw) ? categoryRaw : existing.category;
  const description =
    typeof req.body?.description === 'string'
      ? cleanText(req.body.description, 2000)
      : existing.description;
  const whatsNew =
    typeof req.body?.whatsNew === 'string'
      ? cleanText(req.body.whatsNew, 1000)
      : existing.whatsNew;

  if (nextApkFile && existing.apkFile) {
    unlinkSafe(APK_DIR, existing.apkFile);
  }
  if (newIcon && existing.iconFile) {
    unlinkSafe(ICON_DIR, existing.iconFile);
  }
  if (newScreenshots.length > 0 && Array.isArray(existing.screenshotFiles)) {
    for (const oldShot of existing.screenshotFiles) {
      unlinkSafe(SCREENSHOT_DIR, oldShot);
    }
  }

  const updated = {
    ...existing,
    name,
    developer,
    version,
    category,
    size: nextApkFile ? nextApkSize : existing.size,
    description,
    whatsNew,
    apkFile: nextApkFile || existing.apkFile,
    iconFile: newIcon ? newIcon.filename : existing.iconFile,
    iconMime: newIcon ? newIconMime : existing.iconMime,
    screenshotFiles:
      newScreenshots.length > 0
        ? newScreenshots.map((s) => s.filename)
        : existing.screenshotFiles || [],
    updatedAt: new Date().toISOString(),
  };

  apps[idx] = updated;
  writeApps(apps);

  res.json({ app: toPublicApp(updated) });
});

app.delete('/api/admin/apps/:id', requireAdmin, (req, res) => {
  const { id } = req.params;
  if (!ID_REGEX.test(id)) {
    res.status(400).json({ error: 'Invalid app ID.' });
    return;
  }

  const apps = readApps();
  const idx = apps.findIndex((item) => item.id === id);
  if (idx === -1) {
    res.status(404).json({ error: 'App nahi mila.' });
    return;
  }

  const [removed] = apps.splice(idx, 1);
  writeApps(apps);

  unlinkSafe(APK_DIR, removed.apkFile);
  unlinkSafe(ICON_DIR, removed.iconFile);
  if (Array.isArray(removed.screenshotFiles)) {
    for (const shot of removed.screenshotFiles) {
      unlinkSafe(SCREENSHOT_DIR, shot);
    }
  }

  res.json({ ok: true, id });
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    cleanupUploadedFiles(req.files);
    if (err.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({ error: 'File size 500 MB limit se zyada hai.' });
      return;
    }
    if (err.code === 'LIMIT_UNEXPECTED_FILE') {
      res.status(400).json({ error: 'Zyada files ya galat field bheji gayi hai (screenshots max 8).' });
      return;
    }
    res.status(400).json({ error: err.message });
    return;
  }
  if (err instanceof Error) {
    cleanupUploadedFiles(req.files);
    if (err.message === 'INVALID_APK_TYPE') {
      res.status(400).json({ error: 'APK field me sirf .apk file allowed hai.' });
      return;
    }
    if (err.message === 'INVALID_IMAGE_TYPE') {
      res.status(400).json({ error: 'Images me sirf PNG, JPG ya WebP allowed hai.' });
      return;
    }
    if (err.message === 'INVALID_FIELD') {
      res.status(400).json({ error: 'Invalid upload field.' });
      return;
    }
  }
  next(err);
});

app.get('*', (req, res) => {
  if (req.path.startsWith('/api/') || req.path.startsWith('/media/') || req.path.startsWith('/download/')) {
    res.status(404).json({ error: 'Route not found.' });
    return;
  }
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`APK Store server running on http://localhost:${PORT}`);
});
server.requestTimeout = 10 * 60 * 1000;
server.headersTimeout = 60 * 1000;
