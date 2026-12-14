import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';

const PORT = Number(process.env.PORT) || 3000;
const MAX_APK_BYTES = 200 * 1024 * 1024; // 200 MB
const MAX_LOGO_BYTES = 2 * 1024 * 1024; // 2 MB
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB chunks (safe under Cloud Run 32 MB request limit)
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const PENDING_UPLOAD_TTL_MS = 60 * 60 * 1000; // 1 hour
const ID_REGEX = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

const DATA_DIR = path.resolve(process.cwd(), 'data');
const UPLOADS_DIR = path.resolve(DATA_DIR, 'uploads');
const LOGOS_DIR = path.resolve(DATA_DIR, 'logos');
const CHUNKS_DIR = path.resolve(DATA_DIR, 'chunks');
const META_FILE = path.resolve(DATA_DIR, 'apks.json');
const ADMIN_FILE = path.resolve(DATA_DIR, 'admin.json');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(LOGOS_DIR, { recursive: true });
fs.mkdirSync(CHUNKS_DIR, { recursive: true });

const SESSION_SECRET =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16
    ? process.env.SESSION_SECRET.trim()
    : crypto.randomBytes(32).toString('hex');

const revokedJtis = new Set<string>();
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

interface PendingUpload {
  id: string;
  appName?: string;
  fileName: string;
  size: number;
  totalChunks: number;
  receivedChunks: Set<number>;
  version?: string;
  notes?: string;
  isPublic: boolean;
  partPath: string;
  createdAt: number;
}

const pendingUploads = new Map<string, PendingUpload>();

interface ApkRecord {
  id: string;
  appName?: string;
  fileName: string;
  storageName: string;
  logoName?: string;
  logoMime?: string;
  size: number;
  sha256: string;
  uploadedAt: string;
  downloads: number;
  version?: string;
  notes?: string;
  isPublic?: boolean;
}

interface AdminCredentialFile {
  salt: string;
  hash: string;
  createdAt: string;
}

function sanitizeFileName(rawName: string): string {
  const base = path.basename(rawName || 'app-release.apk').trim();
  const cleaned = base.replace(/[^\w.\- ()+]/g, '_').replace(/\s+/g, ' ');
  const limited = cleaned.slice(0, 120);
  if (!limited.toLowerCase().endsWith('.apk')) {
    return `${limited}.apk`;
  }
  return limited;
}

function sanitizeText(input: unknown, maxLen: number): string | undefined {
  if (typeof input !== 'string') return undefined;
  const trimmed = input.trim().slice(0, maxLen);
  return trimmed.length > 0 ? trimmed : undefined;
}

function confinePath(baseDir: string, fileName: string): string {
  const resolved = path.resolve(baseDir, fileName);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid storage path');
  }
  return resolved;
}

function cleanupPendingUpload(uploadId: string): void {
  const pending = pendingUploads.get(uploadId);
  if (!pending) return;
  pendingUploads.delete(uploadId);
  if (fs.existsSync(pending.partPath)) {
    try {
      fs.unlinkSync(pending.partPath);
    } catch {
      // ignore cleanup failure
    }
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [uploadId, item] of pendingUploads.entries()) {
    if (now - item.createdAt > PENDING_UPLOAD_TTL_MS) {
      cleanupPendingUpload(uploadId);
    }
  }
}, 10 * 60 * 1000).unref();

function readMetadata(): ApkRecord[] {
  if (!fs.existsSync(META_FILE)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(META_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeMetadata(records: ApkRecord[]): void {
  const tmpFile = `${META_FILE}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(records, null, 2), 'utf8');
  fs.renameSync(tmpFile, META_FILE);
}

function toPublicApk(record: ApkRecord) {
  return {
    id: record.id,
    appName: record.appName || null,
    fileName: record.fileName,
    size: record.size,
    sha256: record.sha256,
    uploadedAt: record.uploadedAt,
    downloads: record.downloads,
    version: record.version || null,
    notes: record.notes || null,
    isPublic: record.isPublic !== false,
    logoUrl: record.logoName ? `/api/apks/${record.id}/logo` : null,
    downloadUrl: `/api/apks/${record.id}/download`,
  };
}

function hasEnvAdminPassword(): boolean {
  return Boolean(process.env.ADMIN_PASSWORD && process.env.ADMIN_PASSWORD.trim().length > 0);
}

function hasClaimedAdminPassword(): boolean {
  return fs.existsSync(ADMIN_FILE);
}

function signToken(): { token: string; expiresAt: number } {
  const expiresAt = Date.now() + TOKEN_TTL_MS;
  const jti = crypto.randomUUID();
  const payload = Buffer.from(JSON.stringify({ exp: expiresAt, jti }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return { token: `${payload}.${sig}`, expiresAt };
}

function verifyToken(token: string | undefined): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  if (!payload || !sig) return false;

  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return false;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      exp?: number;
      jti?: string;
    };
    if (typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
      return false;
    }
    if (!parsed.jti || revokedJtis.has(parsed.jti)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function extractBearer(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return undefined;
  return auth.slice(7).trim();
}

function isRequestAdmin(req: Request): boolean {
  return verifyToken(extractBearer(req));
}

function revokeBearer(req: Request): void {
  const token = extractBearer(req);
  if (!verifyToken(token)) return;
  const payload = token!.split('.')[0];
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { jti?: string };
    if (parsed.jti) revokedJtis.add(parsed.jti);
  } catch {
    // ignore malformed
  }
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!isRequestAdmin(req)) {
    res.status(401).json({ error: 'Admin authentication required.' });
    return;
  }
  next();
}

function verifyPasswordAgainstStore(password: string): boolean {
  if (hasEnvAdminPassword()) {
    const envPass = process.env.ADMIN_PASSWORD!.trim();
    const a = crypto.createHash('sha256').update(password).digest();
    const b = crypto.createHash('sha256').update(envPass).digest();
    return crypto.timingSafeEqual(a, b);
  }

  if (hasClaimedAdminPassword()) {
    try {
      const raw = fs.readFileSync(ADMIN_FILE, 'utf8');
      const cred = JSON.parse(raw) as AdminCredentialFile;
      if (!cred.salt || !cred.hash) return false;
      const derived = crypto.scryptSync(password, cred.salt, 64);
      const stored = Buffer.from(cred.hash, 'hex');
      if (derived.length !== stored.length) return false;
      return crypto.timingSafeEqual(derived, stored);
    } catch {
      return false;
    }
  }

  return false;
}

function verifyApkMagicHeader(filePath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(4);
      const bytesRead = fs.readSync(fd, buf, 0, 4, 0);
      if (bytesRead < 4) {
        resolve(false);
        return;
      }
      resolve(buf[0] === 0x50 && buf[1] === 0x4b);
    } catch {
      resolve(false);
    } finally {
      fs.closeSync(fd);
    }
  });
}

function detectImageType(buf: Buffer): { ext: string; mime: string } | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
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
    return { ext: 'png', mime: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, _file, cb) => {
    cb(null, `${crypto.randomUUID()}.apk.tmp`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_APK_BYTES,
    files: 1,
    fields: 6,
  },
  fileFilter: (_req, file, cb) => {
    if (!file.originalname.toLowerCase().endsWith('.apk')) {
      cb(new Error('INVALID_EXTENSION'));
      return;
    }
    cb(null, true);
  },
});

const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_LOGO_BYTES,
    files: 1,
  },
});

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/auth/status', (req, res) => {
    const envConfigured = hasEnvAdminPassword();
    const claimed = hasClaimedAdminPassword();
    const authenticated = isRequestAdmin(req);
    res.json({
      configured: envConfigured || claimed,
      needsSetup: !envConfigured && !claimed,
      authenticated,
    });
  });

  app.post('/api/auth/setup', (req, res) => {
    if (hasEnvAdminPassword() || hasClaimedAdminPassword()) {
      res.status(409).json({ error: 'Admin password is already configured.' });
      return;
    }

    const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
    if (password.length < 6 || password.length > 128) {
      res.status(400).json({ error: 'Password must be between 6 and 128 characters.' });
      return;
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    const payload: AdminCredentialFile = {
      salt,
      hash,
      createdAt: new Date().toISOString(),
    };

    try {
      fs.writeFileSync(ADMIN_FILE, JSON.stringify(payload, null, 2), { flag: 'wx', mode: 0o600 });
    } catch (err: unknown) {
      const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
      if (code === 'EEXIST') {
        res.status(409).json({ error: 'Admin password was already claimed.' });
        return;
      }
      res.status(500).json({ error: 'Failed to save admin configuration.' });
      return;
    }

    const session = signToken();
    res.status(201).json(session);
  });

  app.post('/api/auth/login', (req, res) => {
    const ip = req.ip || 'unknown';
    const now = Date.now();
    const record = loginAttempts.get(ip);

    if (record && now < record.resetAt && record.count >= 10) {
      res.status(429).json({ error: 'Too many failed attempts. Try again in 15 minutes.' });
      return;
    }

    if (!hasEnvAdminPassword() && !hasClaimedAdminPassword()) {
      res.status(400).json({ error: 'Admin password has not been set up yet.' });
      return;
    }

    const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
    if (!password || !verifyPasswordAgainstStore(password)) {
      const nextCount = record && now < record.resetAt ? record.count + 1 : 1;
      loginAttempts.set(ip, {
        count: nextCount,
        resetAt: record && now < record.resetAt ? record.resetAt : now + 15 * 60 * 1000,
      });
      res.status(401).json({ error: 'Incorrect admin password.' });
      return;
    }

    loginAttempts.delete(ip);
    const session = signToken();
    res.json(session);
  });

  app.post('/api/auth/logout', (req, res) => {
    revokeBearer(req);
    res.json({ ok: true });
  });

  app.get('/api/apks', (req, res) => {
    const admin = isRequestAdmin(req);
    const records = readMetadata().filter((item) => admin || item.isPublic !== false);
    res.json({ apks: records.map(toPublicApk) });
  });

  app.get('/api/apks/:id', (req, res) => {
    const { id } = req.params;
    if (!ID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid APK identifier.' });
      return;
    }
    const found = readMetadata().find((item) => item.id === id);
    if (!found || (found.isPublic === false && !isRequestAdmin(req))) {
      res.status(404).json({ error: 'APK not found.' });
      return;
    }
    res.json({ apk: toPublicApk(found) });
  });

  // Chunked upload protocol (supports up to 200 MB safely behind 32 MB HTTP proxies)
  app.post('/api/apks/upload/init', requireAdmin, (req, res) => {
    const rawName = typeof req.body?.fileName === 'string' ? req.body.fileName.trim() : '';
    const size = Number(req.body?.size);
    const totalChunks = Number(req.body?.totalChunks);

    if (!rawName || !rawName.toLowerCase().endsWith('.apk')) {
      res.status(400).json({ error: 'Only .apk files are allowed.' });
      return;
    }

    if (!Number.isInteger(size) || size <= 0 || size > MAX_APK_BYTES) {
      res.status(400).json({ error: 'File size must be between 1 byte and 200 MB.' });
      return;
    }

    const expectedChunks = Math.ceil(size / CHUNK_SIZE_BYTES);
    if (!Number.isInteger(totalChunks) || totalChunks !== expectedChunks) {
      res.status(400).json({ error: 'Invalid chunk count for file size.' });
      return;
    }

    const uploadId = crypto.randomUUID();
    const partPath = confinePath(CHUNKS_DIR, `${uploadId}.part`);
    fs.writeFileSync(partPath, Buffer.alloc(0));

    pendingUploads.set(uploadId, {
      id: uploadId,
      appName: sanitizeText(req.body?.appName, 80),
      fileName: sanitizeFileName(rawName),
      size,
      totalChunks,
      receivedChunks: new Set<number>(),
      version: sanitizeText(req.body?.version, 40),
      notes: sanitizeText(req.body?.notes, 280),
      isPublic: req.body?.isPublic !== false,
      partPath,
      createdAt: Date.now(),
    });

    res.status(201).json({ uploadId, chunkSize: CHUNK_SIZE_BYTES });
  });

  app.put(
    '/api/apks/upload/:uploadId/chunk/:index',
    requireAdmin,
    express.raw({ type: 'application/octet-stream', limit: '5mb' }),
    (req, res) => {
      const { uploadId, index: rawIndex } = req.params;
      if (!ID_REGEX.test(uploadId)) {
        res.status(400).json({ error: 'Invalid upload identifier.' });
        return;
      }

      const pending = pendingUploads.get(uploadId);
      if (!pending) {
        res.status(404).json({ error: 'Upload session expired or not found.' });
        return;
      }

      const index = Number(rawIndex);
      if (!Number.isInteger(index) || index < 0 || index >= pending.totalChunks) {
        res.status(400).json({ error: 'Invalid chunk index.' });
        return;
      }

      const chunk = req.body;
      if (!Buffer.isBuffer(chunk) || chunk.length === 0 || chunk.length > CHUNK_SIZE_BYTES) {
        res.status(400).json({ error: 'Invalid chunk payload.' });
        return;
      }

      const expectedOffset = index * CHUNK_SIZE_BYTES;
      const expectedLength = Math.min(CHUNK_SIZE_BYTES, pending.size - expectedOffset);
      if (chunk.length !== expectedLength) {
        res.status(400).json({ error: 'Chunk size mismatch.' });
        return;
      }

      let fd: number | undefined;
      try {
        fd = fs.openSync(pending.partPath, 'r+');
        fs.writeSync(fd, chunk, 0, chunk.length, expectedOffset);
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }

      pending.receivedChunks.add(index);
      res.json({
        ok: true,
        receivedChunks: pending.receivedChunks.size,
        totalChunks: pending.totalChunks,
      });
    },
  );

  app.post('/api/apks/upload/:uploadId/complete', requireAdmin, async (req, res) => {
    const { uploadId } = req.params;
    if (!ID_REGEX.test(uploadId)) {
      res.status(400).json({ error: 'Invalid upload identifier.' });
      return;
    }

    const pending = pendingUploads.get(uploadId);
    if (!pending) {
      res.status(404).json({ error: 'Upload session expired or not found.' });
      return;
    }

    if (pending.receivedChunks.size !== pending.totalChunks) {
      res.status(400).json({ error: 'Incomplete upload: missing file chunks.' });
      return;
    }

    try {
      const stat = fs.statSync(pending.partPath);
      if (stat.size !== pending.size) {
        cleanupPendingUpload(uploadId);
        res.status(400).json({ error: 'Uploaded file size mismatch.' });
        return;
      }

      const isZipHeader = await verifyApkMagicHeader(pending.partPath);
      if (!isZipHeader) {
        cleanupPendingUpload(uploadId);
        res.status(400).json({
          error: 'Invalid APK package. Only valid Android .apk binaries are accepted.',
        });
        return;
      }

      const id = crypto.randomUUID();
      const storageName = `${id}.apk`;
      const finalPath = confinePath(UPLOADS_DIR, storageName);
      fs.renameSync(pending.partPath, finalPath);
      pendingUploads.delete(uploadId);

      const sha256 = await computeFileSha256(finalPath);
      const record: ApkRecord = {
        id,
        appName: pending.appName,
        fileName: pending.fileName,
        storageName,
        size: pending.size,
        sha256,
        uploadedAt: new Date().toISOString(),
        downloads: 0,
        version: pending.version,
        notes: pending.notes,
        isPublic: pending.isPublic,
      };

      const records = readMetadata();
      records.unshift(record);
      writeMetadata(records);

      res.status(201).json({ apk: toPublicApk(record) });
    } catch (err) {
      cleanupPendingUpload(uploadId);
      console.error('Chunked upload completion error:', err);
      res.status(500).json({ error: 'Failed to finalize APK upload.' });
    }
  });

  app.delete('/api/apks/upload/:uploadId', requireAdmin, (req, res) => {
    const { uploadId } = req.params;
    if (!ID_REGEX.test(uploadId)) {
      res.status(400).json({ error: 'Invalid upload identifier.' });
      return;
    }
    cleanupPendingUpload(uploadId);
    res.json({ ok: true });
  });

  // Upload or replace App Logo for an APK (PNG, JPEG, WebP up to 2 MB)
  app.post('/api/apks/:id/logo', requireAdmin, logoUpload.single('logo'), (req, res) => {
    const { id } = req.params;
    if (!ID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid APK identifier.' });
      return;
    }

    const file = req.file;
    if (!file || !Buffer.isBuffer(file.buffer)) {
      res.status(400).json({ error: 'Please select a PNG, JPG, or WebP logo image.' });
      return;
    }

    const detected = detectImageType(file.buffer);
    if (!detected) {
      res.status(400).json({ error: 'Invalid image format. Only PNG, JPEG, and WebP logos are allowed.' });
      return;
    }

    const records = readMetadata();
    const index = records.findIndex((item) => item.id === id);
    if (index === -1) {
      res.status(404).json({ error: 'APK build not found.' });
      return;
    }

    const current = records[index];
    if (current.logoName) {
      try {
        const oldPath = confinePath(LOGOS_DIR, current.logoName);
        if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
      } catch {
        // ignore missing old logo
      }
    }

    const logoName = `${id}-${crypto.randomBytes(4).toString('hex')}.${detected.ext}`;
    const logoPath = confinePath(LOGOS_DIR, logoName);
    fs.writeFileSync(logoPath, file.buffer);

    records[index] = {
      ...current,
      logoName,
      logoMime: detected.mime,
    };
    writeMetadata(records);

    res.json({ apk: toPublicApk(records[index]) });
  });

  app.delete('/api/apks/:id/logo', requireAdmin, (req, res) => {
    const { id } = req.params;
    if (!ID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid APK identifier.' });
      return;
    }

    const records = readMetadata();
    const index = records.findIndex((item) => item.id === id);
    if (index === -1) {
      res.status(404).json({ error: 'APK build not found.' });
      return;
    }

    const current = records[index];
    if (current.logoName) {
      try {
        const oldPath = confinePath(LOGOS_DIR, current.logoName);
        if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
      } catch {
        // ignore missing file
      }
    }

    records[index] = { ...current, logoName: undefined, logoMime: undefined };
    writeMetadata(records);

    res.json({ apk: toPublicApk(records[index]) });
  });

  app.get('/api/apks/:id/logo', (req, res) => {
    const { id } = req.params;
    if (!ID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid APK identifier.' });
      return;
    }

    const record = readMetadata().find((item) => item.id === id);
    if (!record || !record.logoName) {
      res.status(404).json({ error: 'Logo not found.' });
      return;
    }
    if (record.isPublic === false && !isRequestAdmin(req)) {
      res.status(404).json({ error: 'Logo not found.' });
      return;
    }

    let logoPath: string;
    try {
      logoPath = confinePath(LOGOS_DIR, record.logoName);
    } catch {
      res.status(500).json({ error: 'Invalid logo path.' });
      return;
    }

    if (!fs.existsSync(logoPath)) {
      res.status(404).json({ error: 'Logo file missing.' });
      return;
    }

    res.setHeader('Content-Type', record.logoMime || 'image/png');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.sendFile(logoPath);
  });

  // Update APK details (appName, version, notes, isPublic)
  app.patch('/api/apks/:id', requireAdmin, (req, res) => {
    const { id } = req.params;
    if (!ID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid APK identifier.' });
      return;
    }

    const records = readMetadata();
    const index = records.findIndex((item) => item.id === id);
    if (index === -1) {
      res.status(404).json({ error: 'APK build not found.' });
      return;
    }

    const current = records[index];
    const updated: ApkRecord = {
      ...current,
      appName:
        'appName' in req.body
          ? sanitizeText(req.body.appName, 80)
          : current.appName,
      version:
        'version' in req.body
          ? sanitizeText(req.body.version, 40)
          : current.version,
      notes:
        'notes' in req.body
          ? sanitizeText(req.body.notes, 280)
          : current.notes,
      isPublic:
        typeof req.body?.isPublic === 'boolean'
          ? req.body.isPublic
          : current.isPublic !== false,
    };

    records[index] = updated;
    writeMetadata(records);

    res.json({ apk: toPublicApk(updated) });
  });

  // Single-request upload fallback (for files under proxy limit)
  app.post('/api/apks', requireAdmin, upload.single('apk'), async (req, res) => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'Please select an .apk file to upload.' });
      return;
    }

    const tempPath = file.path;
    try {
      const isZipHeader = await verifyApkMagicHeader(tempPath);
      if (!isZipHeader) {
        fs.unlinkSync(tempPath);
        res.status(400).json({ error: 'Invalid APK package. Only valid Android .apk binaries are accepted.' });
        return;
      }

      const id = crypto.randomUUID();
      const storageName = `${id}.apk`;
      const finalPath = confinePath(UPLOADS_DIR, storageName);
      fs.renameSync(tempPath, finalPath);

      const sha256 = await computeFileSha256(finalPath);
      const record: ApkRecord = {
        id,
        appName: sanitizeText(req.body?.appName, 80),
        fileName: sanitizeFileName(file.originalname),
        storageName,
        size: file.size,
        sha256,
        uploadedAt: new Date().toISOString(),
        downloads: 0,
        version: sanitizeText(req.body?.version, 40),
        notes: sanitizeText(req.body?.notes, 280),
        isPublic: req.body?.isPublic !== 'false',
      };

      const records = readMetadata();
      records.unshift(record);
      writeMetadata(records);

      res.status(201).json({ apk: toPublicApk(record) });
    } catch (err) {
      if (fs.existsSync(tempPath)) {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // ignore cleanup failure
        }
      }
      console.error('Upload processing error:', err);
      res.status(500).json({ error: 'Failed to process APK upload.' });
    }
  });

  app.get('/api/apks/:id/download', (req, res) => {
    const { id } = req.params;
    if (!ID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid APK identifier.' });
      return;
    }

    const records = readMetadata();
    const index = records.findIndex((item) => item.id === id);
    if (index === -1) {
      res.status(404).json({ error: 'APK build not found.' });
      return;
    }

    const record = records[index];
    if (record.isPublic === false && !isRequestAdmin(req)) {
      res.status(404).json({ error: 'APK build not found.' });
      return;
    }

    let filePath: string;
    try {
      filePath = confinePath(UPLOADS_DIR, record.storageName);
    } catch {
      res.status(500).json({ error: 'Invalid file reference.' });
      return;
    }

    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'APK binary missing from storage.' });
      return;
    }

    const rangeHeader = req.headers.range;
    if (!rangeHeader || rangeHeader.startsWith('bytes=0-')) {
      records[index] = { ...record, downloads: record.downloads + 1 };
      writeMetadata(records);
    }

    const safeHeaderName = record.fileName.replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', `attachment; filename="${safeHeaderName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(filePath);
  });

  app.delete('/api/apks/:id', requireAdmin, (req, res) => {
    const { id } = req.params;
    if (!ID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid APK identifier.' });
      return;
    }

    const records = readMetadata();
    const index = records.findIndex((item) => item.id === id);
    if (index === -1) {
      res.status(404).json({ error: 'APK build not found.' });
      return;
    }

    const [removed] = records.splice(index, 1);
    writeMetadata(records);

    try {
      const filePath = confinePath(UPLOADS_DIR, removed.storageName);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // ignore if file already missing
    }

    if (removed.logoName) {
      try {
        const logoPath = confinePath(LOGOS_DIR, removed.logoName);
        if (fs.existsSync(logoPath)) {
          fs.unlinkSync(logoPath);
        }
      } catch {
        // ignore if logo already missing
      }
    }

    res.json({ ok: true, id });
  });

  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: 'File exceeds the maximum allowed upload size.' });
        return;
      }
      res.status(400).json({ error: err.message });
      return;
    }
    if (err instanceof Error && err.message === 'INVALID_EXTENSION') {
      res.status(400).json({ error: 'Only .apk files are allowed.' });
      return;
    }
    next(err);
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'API route not found.' });
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`APKDrop server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
