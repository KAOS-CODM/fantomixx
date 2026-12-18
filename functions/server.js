import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { fileURLToPath } from 'url';
import multer from 'multer';
import session from 'express-session';
import bodyParser from 'body-parser';
import { pb, createPocketBaseClient } from './pb.js';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { downloadB2Object } from './storage/b2.js';
import { buildManifestCacheKey, createManifestCache } from './storage/manifestCache.js';
import { buildB2Prefix, DEFAULT_CBZ_LIMITS, detectPageOrderAnomalies, ingestCbzFile, inspectCbz, validateManifest } from './storage/cbzIngest.js';
import { verifyB2Chapter } from './storage/b2Verify.js';
import { registerEngagementRoutes } from './engagement.js';
import {
  aiCatalog,
  getBaseUrl,
  injectPublicSeo,
  llmsText,
  rss,
  sitemap
} from './seo.js';

dotenv.config();

const PORT = process.env.PORT || 3000;
const SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET || SESSION_SECRET.length < 24 || /your-secret|change-me|secret-key/i.test(SESSION_SECRET)) {
  throw new Error('Configure a stable, high-entropy SESSION_SECRET of at least 24 characters.');
}
const app = express();
app.set('trust proxy', 1);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ===== MIDDLEWARE =====
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
  });
  next();
});

app.use(bodyParser.json());
app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'strict',
    secure: 'auto'
  }
}));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024 * 200 } // 200MB
});

// --- Chapter CBZ uploads -----------------------------------------------------
// Staged on disk (never buffered whole in memory) and processed one file at
// a time. B2 ingestion is feature-gated off by default: with
// B2_UPLOAD_ENABLED != 'true' the legacy PocketBase-file behaviour below is
// preserved exactly. When enabled, the per-file size cap follows the
// ingestion engine defaults (50 MiB, vs the legacy 200 MB multer cap) and a
// small in-process semaphore bounds concurrent ingestions.
const B2_UPLOAD_ENABLED = process.env.B2_UPLOAD_ENABLED === 'true';
const B2_UPLOAD_MAX_CONCURRENT = (() => {
  const parsed = Number.parseInt(process.env.B2_UPLOAD_MAX_CONCURRENT || '', 10);
  return Number.isInteger(parsed) ? Math.min(5, Math.max(1, parsed)) : 2;
})();
const chapterUploadsDir = path.join(os.tmpdir(), 'fantomixx-chapter-uploads');
const chapterStagingStorage = multer.diskStorage({
  destination(_req, _file, callback) {
    fs.promises.mkdir(chapterUploadsDir, { recursive: true }).then(
      () => callback(null, chapterUploadsDir),
      (error) => callback(error)
    );
  },
  filename(_req, _file, callback) {
    callback(null, `${Date.now()}-${randomBytes(8).toString('hex')}.cbz`);
  }
});
const chapterUpload = multer({
  storage: chapterStagingStorage,
  limits: {
    fileSize: B2_UPLOAD_ENABLED ? DEFAULT_CBZ_LIMITS.maxArchiveBytes : 1024 * 1024 * 200,
    files: 50
  }
});
// Single-file staging for the read-only ordering preview. Always capped at
// the ingestion engine's archive limit, regardless of the upload gate.
const chapterPreviewUpload = multer({
  storage: chapterStagingStorage,
  limits: {
    fileSize: DEFAULT_CBZ_LIMITS.maxArchiveBytes,
    files: 1
  }
});

function chapterPreviewSingle(req, res, next) {
  chapterPreviewUpload.single('chapter')(req, res, async (error) => {
    if (!error) return next();
    if (req.file?.path) {
      await fs.promises.rm(req.file.path, { force: true }).catch(() => {});
    }
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'CBZ file exceeds the preview size limit', code: 'LimitExceeded' });
    }
    return next(error);
  });
}

function chapterUploadArray(req, res, next) {
  chapterUpload.array('chapters', 50)(req, res, async (error) => {
    if (!error) return next();
    const stagedFiles = Array.isArray(req.files) ? req.files : [];
    await Promise.allSettled(stagedFiles.map((file) => (
      file?.path ? fs.promises.rm(file.path, { force: true }) : Promise.resolve()
    )));
    return next(error);
  });
}

let activeB2Uploads = 0;
const b2UploadWaiters = [];
async function withB2UploadSlot(task) {
  if (activeB2Uploads >= B2_UPLOAD_MAX_CONCURRENT) {
    await new Promise((resolve) => b2UploadWaiters.push(resolve));
  }
  activeB2Uploads += 1;
  try {
    return await task();
  } finally {
    activeB2Uploads -= 1;
    const nextWaiter = b2UploadWaiters.shift();
    if (nextWaiter) nextWaiter();
  }
}

function randomPocketBaseId() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(randomBytes(15), (byte) => alphabet[byte % alphabet.length]).join('');
}

function safeUploadErrorCode(error) {
  const raw = typeof error?.code === 'string' && error.code
    ? error.code
    : (typeof error?.name === 'string' && error.name ? error.name : 'Error');
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'Error';
}

const superuserClient = createPocketBaseClient();
superuserClient.autoCancellation(false);
let superuserReady = null;
let superuserAuthSettled = false;
let superuserRecoveryPromise = null;
// Verified against the installed PocketBase SDK 0.26.9: for _superusers
// authWithPassword, the third-argument option `autoRefreshThreshold`
// (seconds before expiry) is stripped from the request and registers a
// beforeSend hook that refreshes (authRefresh) or re-authenticates with
// the original credentials before the token expires. Re-authenticating
// resets any previously registered hook, so wrappers never stack.
const SUPERUSER_AUTO_REFRESH_THRESHOLD_SECONDS = 3600;

async function getSuperuserClient() {
  // A settled authentication whose token is expired (or no longer a
  // superuser token) must not be reused: drop it and re-authenticate below.
  // An in-flight authentication is left alone so concurrent callers keep
  // sharing the single-flight promise.
  if (superuserReady && superuserAuthSettled &&
      (!superuserClient.authStore.isValid || !superuserClient.authStore.isSuperuser)) {
    superuserClient.authStore.clear();
    superuserReady = null;
    superuserAuthSettled = false;
  }

  if (!superuserReady) {
    superuserAuthSettled = false;
    const authPromise = (async () => {
      await superuserClient
        .collection('_superusers')
        .authWithPassword(
          process.env.PB_ADMIN_EMAIL,
          process.env.PB_ADMIN_PASSWORD,
          { requestKey: null, autoRefreshThreshold: SUPERUSER_AUTO_REFRESH_THRESHOLD_SECONDS }
        );
      return superuserClient;
    })();
    superuserReady = authPromise;
    authPromise.then(
      () => { if (superuserReady === authPromise) superuserAuthSettled = true; },
      () => {
        if (superuserReady === authPromise) {
          superuserAuthSettled = true;
          superuserReady = null;
        }
      }
    );
  }

  try {
    return await superuserReady;
  } catch (error) {
    if (superuserReady) superuserReady = null;
    superuserAuthSettled = false;
    throw error;
  }
}

function pocketBaseErrorStatus(error) {
  return Number.isInteger(error?.status)
    ? error.status
    : (Number.isInteger(error?.response?.status)
      ? error.response.status
      : (Number.isInteger(error?.$metadata?.httpStatusCode) ? error.$metadata.httpStatusCode : undefined));
}

// Force one fresh superuser authentication after a server-side rejection
// (401/403) of a locally still-valid token. Concurrent callers that observed
// the same stale token share a single recovery; callers that observe a newer
// token know recovery already happened and reuse it.
async function recoverSuperuserClient(staleToken) {
  const currentToken = superuserClient.authStore.token;
  if (staleToken && currentToken && currentToken !== staleToken) {
    return superuserClient;
  }
  if (!superuserRecoveryPromise) {
    superuserRecoveryPromise = (async () => {
      superuserClient.authStore.clear();
      superuserReady = null;
      superuserAuthSettled = false;
      return getSuperuserClient();
    })();
  }
  try {
    return await superuserRecoveryPromise;
  } finally {
    superuserRecoveryPromise = null;
  }
}

// Authoritative record fetch through the superuser client, used only for
// account lookups. On an authentication-related 401/403 it invalidates the
// cached superuser auth, re-authenticates once, and retries the fetch
// exactly once; all other errors (404, validation, network) propagate.
async function getRecordAsSuperuser(collectionName, recordId) {
  const client = await getSuperuserClient();
  const tokenAtFetch = client.authStore.token;
  try {
    return await client.collection(collectionName).getOne(recordId, { requestKey: null });
  } catch (error) {
    const status = pocketBaseErrorStatus(error);
    if (status !== 401 && status !== 403) throw error;
    const recoveredClient = await recoverSuperuserClient(tokenAtFetch);
    return recoveredClient.collection(collectionName).getOne(recordId, { requestKey: null });
  }
}

function normalizeUserRole(record, collectionName) {
  return record.role === 'admin' && ['admins', 'users'].includes(collectionName)
    ? 'admin'
    : 'user';
}

function normalizeAccountStatus(record) {
  return record.active !== false;
}

async function getAuthenticatedAccount(req) {
  const session = req.session;
  const collectionName = session?.userCollection || (session?.isAdmin ? session.adminCollection : null);
  const id = session?.userId || (session?.isAdmin ? session.adminId : null);
  if (!id || !['users', 'admins'].includes(collectionName)) return null;

  try {
    const record = await getRecordAsSuperuser(collectionName, id);
    if (!normalizeAccountStatus(record)) {
      delete session.userId;
      delete session.userCollection;
      delete session.userRole;
      delete session.adminId;
      delete session.adminCollection;
      session.isAdmin = false;
      return null;
    }

    const role = normalizeUserRole(record, collectionName);
    session.userRole = role;
    session.isAdmin = role === 'admin';
    if (session.isAdmin) {
      session.adminId = record.id;
      session.adminCollection = collectionName;
    } else {
      delete session.adminId;
      delete session.adminCollection;
      delete session.role;
    }

    return {
      id: record.id,
      collectionName,
      email: record.email || null,
      name: typeof record.name === 'string' ? record.name : '',
      role,
      created: record.created || null
    };
  } catch (error) {
    if (error?.status === 404) {
      delete session.userId;
      delete session.userCollection;
      delete session.userRole;
      delete session.adminId;
      delete session.adminCollection;
      session.isAdmin = false;
      return null;
    }
    throw error;
  }
}

function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate(error => error ? reject(error) : resolve());
  });
}

function saveSession(req) {
  return new Promise((resolve, reject) => {
    req.session.save(error => error ? reject(error) : resolve());
  });
}

async function establishAuthenticatedSession(req, record, collectionName, rememberMe = false) {
  await regenerateSession(req);
  const role = normalizeUserRole(record, collectionName);
  req.session.userId = record.id;
  req.session.userCollection = collectionName;
  req.session.userRole = role;
  req.session.cookie.maxAge = rememberMe ? 30 * 24 * 60 * 60 * 1000 : null;

  if (role === 'admin' && normalizeAccountStatus(record)) {
    req.session.isAdmin = true;
    req.session.adminId = record.id;
    req.session.adminCollection = collectionName;
  }

  await saveSession(req);
  return role;
}

async function requireAuthenticatedAccount(req, res, next) {
  try {
    const account = await getAuthenticatedAccount(req);
    if (!account) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    req.authenticatedAccount = account;
    return next();
  } catch (error) {
    console.error('Account authorization failed:', error.message || error);
    return res.status(500).json({ error: 'Could not verify the account session.' });
  }
}

async function requireAuthenticatedPage(req, res, next) {
  try {
    const account = await getAuthenticatedAccount(req);
    if (!account) {
      const returnTo = encodeURIComponent(`${req.path}${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`);
      return res.redirect(`/login?next=${returnTo}`);
    }
    res.set({
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex, nofollow'
    });
    req.authenticatedAccount = account;
    return next();
  } catch (error) {
    console.error('Account page authorization failed:', error.message || error);
    return res.status(500).send('Could not verify the account session.');
  }
}

function getRequestOrigin(req) {
  const forwardedProtocol = req.get('x-forwarded-proto');
  const protocol = forwardedProtocol
    ? forwardedProtocol.split(',')[0].trim()
    : req.protocol;
  return `${protocol}://${req.get('host')}`;
}

function publicBaseUrl(req) {
  return getRequestOrigin(req);
}

function publicCoverUrl(comic, req) {
  if (!comic?.cover) return null;
  return `${publicBaseUrl(req)}/api/files/${encodeURIComponent(comic.collectionId || comic.collectionName || 'comics')}/${encodeURIComponent(comic.id)}/${encodeURIComponent(comic.cover)}`;
}

function normalizePublicComic(comic, req) {
  return {
    ...comic,
    cover_url: publicCoverUrl(comic, req)
  };
}

// --- B2-backed chapter resolution (reader) ------------------------------------
// Storage provider is derived server-side from the PocketBase record only.
// A chapter claiming storage_provider 'b2' whose bucket/prefix/keys do not
// exactly match the configured bucket and the expected versioned prefix for
// its own comic+chapter IDs is invalid and is never silently treated as a
// legacy PocketBase chapter.
function resolveChapterStorage(chapter) {
  if (chapter?.storage_provider === 'b2') {
    const invalid = { provider: 'b2-invalid' };
    try {
      const bucket = (process.env.B2_BUCKET || '').trim();
      if (!bucket || chapter.b2_bucket !== bucket) return invalid;
      if (!Number.isSafeInteger(chapter.b2_page_count) || chapter.b2_page_count <= 0) return invalid;
      if (typeof chapter.comic_id !== 'string' || !chapter.comic_id) return invalid;
      const prefix = buildB2Prefix(chapter.comic_id, chapter.id, chapter.b2_version);
      if (chapter.b2_prefix !== prefix) return invalid;
      if (chapter.b2_manifest_key !== `${prefix}manifest.json`) return invalid;
      if (chapter.b2_original_key !== `${prefix}original.cbz`) return invalid;
      return {
        provider: 'b2',
        bucket,
        prefix,
        manifestKey: chapter.b2_manifest_key,
        originalKey: chapter.b2_original_key,
        version: chapter.b2_version,
        pageCount: chapter.b2_page_count
      };
    } catch {
      return { provider: 'b2-invalid' };
    }
  }
  return { provider: 'pocketbase' };
}

function chapterReaderFields(chapter, req) {
  const resolution = resolveChapterStorage(chapter);
  if (resolution.provider === 'b2') {
    return {
      ...chapter,
      storageProvider: 'b2',
      cbz: null,
      manifestUrl: `/api/chapters/${encodeURIComponent(chapter.id)}/manifest`
    };
  }
  if (resolution.provider === 'b2-invalid') {
    return { ...chapter, storageProvider: 'b2-invalid', cbz: null, manifestUrl: null };
  }
  return {
    ...chapter,
    storageProvider: 'pocketbase',
    cbz: chapter.cbz_url
      ? `${publicBaseUrl(req)}/api/files/${encodeURIComponent(chapter.collectionId || chapter.collectionName || 'chapters')}/${encodeURIComponent(chapter.id)}/${encodeURIComponent(chapter.cbz_url)}`
      : null,
    manifestUrl: null
  };
}

const B2_MANIFEST_COLLECT_CAP_BYTES = 5 * 1024 * 1024;
// Validated manifests are immutable per chapter/version identity. A short TTL
// plus an LRU bound keeps repeated page requests from re-downloading the same
// manifest while never serving an entry beyond its identity.
const b2ManifestCache = createManifestCache({ ttlMs: 5 * 60 * 1000, maxEntries: 50 });

function codedReaderError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function collectManifestBytes(stream) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > B2_MANIFEST_COLLECT_CAP_BYTES) {
      if (typeof stream.destroy === 'function') stream.destroy();
      throw codedReaderError('InvalidManifest', 'Chapter manifest is too large.');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

// Download and validate the manifest for a resolved B2 chapter. The parsed
// manifest must agree with the authoritative PocketBase record (comic,
// chapter, version, page count, original key) before any page is served.
async function loadValidatedB2Manifest(chapter, resolution) {
  const stream = await downloadB2Object(resolution.manifestKey);
  const bytes = await collectManifestBytes(stream);
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw codedReaderError('InvalidManifest', 'Chapter manifest is not valid JSON.');
  }
  try {
    validateManifest(manifest);
  } catch {
    throw codedReaderError('InvalidManifest', 'Chapter manifest failed validation.');
  }
  const matchesRecord = manifest.comicId === chapter.comic_id &&
    manifest.chapterId === chapter.id &&
    manifest.version === resolution.version &&
    manifest.pageCount === resolution.pageCount &&
    manifest.original?.key === resolution.originalKey;
  if (!matchesRecord) {
    throw codedReaderError('InvalidManifest', 'Chapter manifest does not match the chapter record.');
  }
  for (const page of manifest.pages) {
    if (!page.key.startsWith(resolution.prefix) || page.size > DEFAULT_CBZ_LIMITS.maxImageBytes) {
      throw codedReaderError('InvalidManifest', 'Chapter manifest contains an out-of-prefix or oversized page.');
    }
  }
  return manifest;
}

// Reader-facing retrieval: a validated manifest is reused only for the exact
// same chapter/version/record revision/page count identity.
async function getValidatedB2Manifest(chapter, resolution) {
  const key = buildManifestCacheKey({
    chapterId: chapter.id,
    version: resolution.version,
    manifestKey: resolution.manifestKey,
    chapterUpdated: typeof chapter.updated === 'string' ? chapter.updated : '',
    pageCount: resolution.pageCount
  });
  return b2ManifestCache.get(key, () => loadValidatedB2Manifest(chapter, resolution));
}

async function loadChapterForReader(chapterId) {
  try {
    return await pb.collection('chapters').getOne(chapterId, { requestKey: null });
  } catch (error) {
    if (pocketBaseErrorStatus(error) === 404) return null;
    throw error;
  }
}

const authRateLimits = new Map();

function authRateLimit({ windowMs = 15 * 60 * 1000, limit = 10 } = {}) {
  return (req, res, next) => {
    const key = `${req.ip}:${req.path}`;
    const now = Date.now();
    const entry = authRateLimits.get(key);
    if (!entry || now >= entry.resetAt) {
      authRateLimits.set(key, { resetAt: now + windowMs, count: 1 });
    } else {
      entry.count += 1;
      if (entry.count > limit) {
        res.set('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
        return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
      }
    }

    if (authRateLimits.size > 5000) {
      for (const [candidate, value] of authRateLimits) {
        if (now >= value.resetAt) authRateLimits.delete(candidate);
      }
    }
    next();
  };
}

// ===================== API ROUTES =====================

// Health test
app.get('/api/test', (req, res) => res.json({ ok: true }));

app.get('/api/public-config', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    pocketBaseUrl: (process.env.PB_URL || 'http://localhost:8090').replace(/\/$/, ''),
    emailjs: {
      serviceId: process.env.EMAILJS_SERVICE_ID?.trim() || '',
      templateId: process.env.EMAILJS_TEMPLATE_ID?.trim() || '',
      publicKey: process.env.EMAILJS_PUBLIC_KEY?.trim() || ''
    }
  });
});

// Get all comics
app.get('/api/comics', async (req, res) => {
  try {
    const comics = await pb.collection('comics').getFullList({
      sort: '-created'
    });
    res.set('Cache-Control', 'public, max-age=60');
    res.json(comics.map(comic => normalizePublicComic(comic, req)));
  } catch (error) {
    console.error('PocketBase error:', error);
    return res.status(500).json({ error: 'Failed to fetch comics' });
  }
});

// Get single comic + chapters
app.get('/api/comics/:id', async (req, res) => {
  try {
    const { id } = req.params;

    // Fetch the comic and its chapters concurrently; both are independent.
    const [comic, chapters] = await Promise.all([
      pb.collection('comics').getOne(id),
      pb.collection('chapters').getFullList({
        filter: `comic_id = "${id}"`,
        sort: '+order'
      })
    ]);
    if (!comic) return res.status(404).json({ error: 'Comic not found' });

    // Map chapters to reader storage fields: legacy PocketBase CBZ URL, or
    // backend-mediated B2 manifest/page delivery (never a public B2 URL).
    const chaptersWithCBZ = chapters.map(chapter => chapterReaderFields(chapter, req));

    res.set('Cache-Control', 'public, max-age=60');
    res.json({ ...normalizePublicComic(comic, req), chapters: chaptersWithCBZ });
  } catch (err) {
    console.error('Server error:', err);
    res.status(500).json({ error: 'Unexpected server error' });
  }
});

// B2 chapter manifest (reader). Object locations are derived only from the
// validated PocketBase record and server configuration.
app.get('/api/chapters/:chapterId/manifest', async (req, res) => {
  let chapter;
  try {
    chapter = await loadChapterForReader(req.params.chapterId);
  } catch {
    return res.status(500).json({ error: 'Could not load chapter.' });
  }
  if (!chapter) return res.status(404).json({ error: 'Chapter not found' });

  const resolution = resolveChapterStorage(chapter);
  if (resolution.provider === 'pocketbase') {
    return res.status(409).json({ error: 'Chapter is not B2-backed' });
  }
  if (resolution.provider !== 'b2') {
    return res.status(500).json({ error: 'Chapter media configuration is invalid' });
  }

  let manifest;
  try {
    manifest = await getValidatedB2Manifest(chapter, resolution);
  } catch (error) {
    if (error?.code === 'InvalidManifest') {
      return res.status(502).json({ error: 'Chapter manifest is invalid' });
    }
    return res.status(502).json({ error: 'Chapter media is unavailable' });
  }

  res.set('Cache-Control', 'private, max-age=60');
  return res.json({
    chapterId: chapter.id,
    comicId: chapter.comic_id,
    storageProvider: 'b2',
    version: manifest.version,
    pageCount: manifest.pageCount,
    pages: manifest.pages.map((page) => ({
      index: page.index,
      contentType: page.contentType,
      size: page.size,
      sha256: page.sha256,
      width: page.width,
      height: page.height,
      pageUrl: `/api/chapters/${encodeURIComponent(chapter.id)}/pages/${page.index}?v=${manifest.version}`
    }))
  });
});

// B2 page delivery (reader). The page is resolved solely from the validated
// manifest entry at the requested index; no client-supplied key is used.
app.get('/api/chapters/:chapterId/pages/:pageIndex', async (req, res) => {
  if (!/^(0|[1-9]\d*)$/.test(req.params.pageIndex)) {
    return res.status(400).json({ error: 'Invalid page index' });
  }
  const pageIndex = Number(req.params.pageIndex);
  if (!Number.isSafeInteger(pageIndex)) {
    return res.status(400).json({ error: 'Invalid page index' });
  }

  let chapter;
  try {
    chapter = await loadChapterForReader(req.params.chapterId);
  } catch {
    return res.status(500).json({ error: 'Could not load chapter.' });
  }
  if (!chapter) return res.status(404).json({ error: 'Chapter not found' });

  const resolution = resolveChapterStorage(chapter);
  if (resolution.provider === 'pocketbase') {
    return res.status(409).json({ error: 'Chapter is not B2-backed' });
  }
  if (resolution.provider !== 'b2') {
    return res.status(500).json({ error: 'Chapter media configuration is invalid' });
  }

  let manifest;
  try {
    manifest = await getValidatedB2Manifest(chapter, resolution);
  } catch (error) {
    if (error?.code === 'InvalidManifest') {
      return res.status(502).json({ error: 'Chapter manifest is invalid' });
    }
    return res.status(502).json({ error: 'Chapter media is unavailable' });
  }

  if (pageIndex >= manifest.pages.length) {
    return res.status(404).json({ error: 'Page not found' });
  }
  const page = manifest.pages[pageIndex];
  if (!page.key.startsWith(resolution.prefix)) {
    return res.status(502).json({ error: 'Chapter manifest is invalid' });
  }

  let stream;
  try {
    stream = await downloadB2Object(page.key);
  } catch (error) {
    const status = pocketBaseErrorStatus(error);
    const code = typeof error?.code === 'string' ? error.code : '';
    if (status === 404 || code === 'NoSuchKey' || code === 'NotFound') {
      return res.status(404).json({ error: 'Page not found' });
    }
    return res.status(502).json({ error: 'Chapter media is unavailable' });
  }

  res.set({
    'Content-Type': page.contentType,
    'Content-Length': String(page.size),
    ETag: `"${page.sha256}"`,
    'Cache-Control': 'public, max-age=31536000, immutable'
  });
  try {
    await pipeline(stream, res);
  } catch {
    if (!res.headersSent) {
      return res.status(502).json({ error: 'Chapter media is unavailable' });
    }
    res.destroy();
  }
  return undefined;
});

// Get genres
app.get('/api/genres', async (req, res) => {
  try {
    const comics = await pb.collection('comics').getFullList();

    const genreMap = {};
    for (const comic of comics) {
      const genres = (comic.genre || '').split(',').map(g => g.trim()).filter(Boolean);
      for (const genre of genres) {
        if (!genreMap[genre]) genreMap[genre] = [];
        genreMap[genre].push(normalizePublicComic(comic, req));
      }
    }
    res.json(genreMap);
  } catch (error) {
    console.error('Error fetching comics:', error);
    return res.status(500).json({ error: 'Failed to fetch comics' });
  }
});

// Reader account authentication
app.post('/api/auth/register', authRateLimit({ windowMs: 15 * 60 * 1000, limit: 5 }), async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const passwordConfirm = String(req.body?.passwordConfirm || '');
    const name = String(req.body?.name || '').trim();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    if (!name || Array.from(name).length > 60) {
      return res.status(400).json({ error: 'Name must contain 1 to 60 characters.' });
    }
    if (Buffer.byteLength(password, 'utf8') < 8 || Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ error: 'Password must be between 8 and 72 bytes.' });
    }
    if (password !== passwordConfirm) {
      return res.status(400).json({ error: 'Passwords do not match.' });
    }

    const adminPB = await getSuperuserClient();
    const usersCollection = await adminPB.collections.getOne('users', { requestKey: null });
    const verificationRequired = /\bverified\s*=\s*true\b/i.test(usersCollection.options?.authRule || '');
    const user = await adminPB.collection('users').create({
      email,
      password,
      passwordConfirm: password,
      name,
      role: 'user',
      active: true,
      emailVisibility: false,
      verified: false
    }, { requestKey: null });

    let verificationEmailSent = false;
    if (verificationRequired) {
      const verificationClient = createPocketBaseClient();
      verificationClient.autoCancellation(false);
      try {
        verificationEmailSent = await verificationClient
          .collection('users')
          .requestVerification(email, { requestKey: null });
      } catch (verificationError) {
        console.error('New reader verification email could not be sent:', verificationError?.status || 'unknown');
      }
    }

    res.status(201).json({
      ok: true,
      verificationRequired,
      verificationEmailSent,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: 'user'
      }
    });
  } catch (error) {
    if (error?.status === 400) {
      const fieldErrors = Object.values(error?.response?.data || {});
      if (fieldErrors.some(fieldError => fieldError?.code === 'validation_not_unique')) {
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }
      return res.status(400).json({ error: 'The account details could not be accepted.' });
    }
    console.error('Reader registration failed:', error.message || error);
    res.status(500).json({ error: 'Registration failed.' });
  }
});

app.post('/api/auth/login', authRateLimit({ windowMs: 15 * 60 * 1000, limit: 10 }), async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const rememberMe = req.body?.rememberMe === true;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }

  let authData = null;
  let collectionName = null;
  let authError = null;
  try {
    for (const candidateCollection of ['users', 'admins']) {
      const loginClient = createPocketBaseClient();
      loginClient.autoCancellation(false);
      try {
        authData = await loginClient
          .collection(candidateCollection)
          .authWithPassword(email, password, { requestKey: null });
        collectionName = candidateCollection;
        break;
      } catch (error) {
        authError = error;
      }
    }

    if (!authData || !collectionName) {
      if (authError?.status === 403) {
        return res.status(403).json({
          error: 'This account cannot sign in. If email verification is required, use the verification link we sent.'
        });
      }
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const authoritativeRecord = await getRecordAsSuperuser(collectionName, authData.record.id);
    if (!normalizeAccountStatus(authoritativeRecord)) {
      return res.status(403).json({ error: 'This account is disabled.' });
    }

    const role = await establishAuthenticatedSession(req, authoritativeRecord, collectionName, rememberMe);

    res.json({
      ok: true,
      user: {
        id: authoritativeRecord.id,
        email: authoritativeRecord.email,
        name: authoritativeRecord.name || null,
        role
      }
    });
  } catch (error) {
    console.error('Reader sign-in failed:', error.message || error);
    res.status(500).json({ error: 'Sign-in could not be completed.' });
  }
});

app.post('/api/auth/verification', authRateLimit({ windowMs: 15 * 60 * 1000, limit: 5 }), async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }

  const verificationClient = createPocketBaseClient();
  verificationClient.autoCancellation(false);
  try {
    await verificationClient.collection('users').requestVerification(email, { requestKey: null });
  } catch (error) {
    if (error?.status !== 400 && error?.status !== 404) {
      console.error('Reader verification request failed:', error?.status || 'unknown');
    }
  }
  return res.status(202).json({
    ok: true,
    message: 'If that account needs verification, instructions will be sent to its email address.'
  });
});

app.get('/api/auth/session', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const account = await getAuthenticatedAccount(req);
    if (!account) {
      return res.status(401).json({ isAuthenticated: false });
    }
    return res.json({
      isAuthenticated: true,
      user: {
        id: account.id,
        email: account.email,
        name: account.name,
        role: account.role,
        collection: account.collectionName
      }
    });
  } catch (error) {
    console.error('Reader session lookup failed:', error.message || error);
    return res.status(500).json({ error: 'Could not verify the account session.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  req.session.destroy(error => {
    if (error) {
      console.error('Reader logout failed:', error.message || error);
      return res.status(500).json({ error: 'Could not sign out.' });
    }
    res.clearCookie('connect.sid', { path: '/' });
    return res.json({ ok: true });
  });
});

registerEngagementRoutes(app, {
  getAuthenticatedAccount,
  getSuperuserClient,
  normalizePublicComic,
  requireAuthenticatedAccount,
  sessionSecret: SESSION_SECRET
});

// Proxy public PocketBase file URLs through the existing public origin.
app.get('/api/files/:collection/:record/:filename', async (req, res) => {
  const collection = encodeURIComponent(req.params.collection);
  const record = encodeURIComponent(req.params.record);
  const filename = encodeURIComponent(req.params.filename);
  const pocketBaseUrl = (process.env.PB_URL || 'http://localhost:8090').replace(/\/$/, '');

  try {
    const response = await fetch(`${pocketBaseUrl}/api/files/${collection}/${record}/${filename}`);
    if (!response.ok) {
      return res.sendStatus(response.status);
    }
    const contentType = response.headers.get('content-type');
    if (contentType) res.set('Content-Type', contentType);
    const contentLength = response.headers.get('content-length');
    if (contentLength) res.set('Content-Length', contentLength);
    res.set('Cache-Control', 'public, max-age=86400');
    if (!response.body) {
      res.end();
      return undefined;
    }
    // Stream instead of buffering the whole file in memory.
    await pipeline(Readable.fromWeb(response.body), res);
    return undefined;
  } catch (error) {
    console.error('Public file proxy failed:', error.message || error);
    if (!res.headersSent) return res.sendStatus(502);
    res.destroy();
    return undefined;
  }
});

// Navigation JSON
app.get('/api/nav', (req, res) => {
  const filePath = path.join(__dirname, 'data', 'nav.json');
  fs.readFile(filePath, 'utf8', (err, data) => {
    if (err) return res.status(500).json({ error: 'Failed to load nav.' });
    res.json(JSON.parse(data));
  });
});

// Footer JSON
app.get('/api/footer', (req, res) => {
  const filePath = path.join(__dirname, 'data', 'footer.json');
  fs.readFile(filePath, 'utf8', (err, data) => {
    if (err) return res.status(500).json({ error: 'Failed to load footer.' });
    res.json(JSON.parse(data));
  });
});

// ---------------- ADMIN HELPERS ----------------

async function uploadCBZBufferToPocketBase({ buffer, originalName, comicId, chapterId }) {
  // PocketBase file storage path
  const fileName = originalName.replace(/\s+/g, '_');
  const storagePath = `chapters/${comicId}/${chapterId}/${fileName}`;
  
  try {
    // For PocketBase, files are uploaded as part of record creation/update
    // We'll return the file path to be stored in the record
    return { fileName, storagePath };
  } catch (error) {
    throw new Error(`File path preparation failed: ${error.message}`);
  }
}

async function upsertComicMetadata(payload) {
  try {
    const { id, ...data } = payload;
    const adminPB = await getSuperuserClient();

    // Try to fetch existing comic by record id if one was provided.
    let existing = null;
    if (id) {
      try {
        existing = await adminPB.collection('comics').getOne(id, { requestKey: null });
      } catch (err) {
        if (err?.status !== 404) throw err;
        // The form can retain an ID after the record was deleted.
        // Treat that as a create instead of returning a misleading update failure.
        existing = null;
      }
    }

    if (existing) {
      const updated = await adminPB.collection('comics').update(id, data, { requestKey: null });
      return updated;
    }

    // Create a new record without a custom id so PocketBase can generate a valid one.
    const created = await adminPB.collection('comics').create(data, { requestKey: null });
    return created;
  } catch (e) {
    console.error('upsertComicMetadata failed:', e.message || e);
    throw e;
  }
}

async function upsertChapterRecord({ comicId, chapterId, cbzUrl, title, cbzFile }) {
  const chapterData = {
    comic_id: comicId,
    title: title || `Chapter ${chapterId}`,
    order: parseInt(chapterId, 10),
    cbz_url: cbzUrl || null
  };

  // Add file if provided
  if (cbzFile) {
    chapterData.cbz_file = cbzFile;
  }

  try {
    const adminPB = await getSuperuserClient();
    const result = await adminPB.collection('chapters').create(chapterData, { requestKey: null });
    return result;
  } catch (error) {
    throw new Error(`Failed to create chapter record: ${error.message}`);
  }
}

// ===================== ADMIN API =====================

// List comics (paginated)
app.get('/api/admin/comics', requireAdmin, async (req, res) => {
  try {
    const { from = 0, to = 49 } = req.query;
    const page = Math.floor(Number(from) / 50) + 1;
    const perPage = Number(to) - Number(from) + 1;
    
    const data = await pb.collection('comics').getList(page, perPage, {
      sort: '-created'
    });
    
    res.json(data.items);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Get single comic for admin (with chapters)
app.get('/api/admin/comics/:id', requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    
    const comic = await pb.collection('comics').getOne(id);
    if (!comic) return res.status(404).json({ error: 'Comic not found' });

    const chapters = await pb.collection('chapters').getFullList({
      filter: `comic_id = "${id}"`,
      sort: '+order'
    });

    res.json({ ...comic, chapters });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Create/update comic metadata
app.post('/api/admin/comics', requireAdmin, async (req, res) => {
  try {
    const payload = req.body;
    const result = await upsertComicMetadata(payload);
    res.json({ ok: true, record: result });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: String(e.message || e) });
  }
});

// Upload cover image and save the generated URL to cover_url
app.post('/api/admin/comics/:id/cover', requireAdmin, upload.single('cover'), async (req, res) => {
  try {
    const comicId = req.params.id;
    const file = req.file;
    const adminPB = await getSuperuserClient();

    if (!file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    // Upload the cover file into the comics collection file field named 'cover'.
    const formData = new FormData();
    const coverBlob = new Blob([file.buffer], { type: file.mimetype });
    formData.append('cover', coverBlob, file.originalname);

    const updated = await adminPB.collection('comics').update(comicId, formData, { requestKey: null });
    const coverUrl = pb.files.getUrl(updated, updated.cover);

    if (!coverUrl) {
      return res.status(500).json({ error: 'Failed to generate cover URL' });
    }

    // Save the generated URL into the cover_url text field.
    await adminPB.collection('comics').update(comicId, { cover_url: coverUrl }, { requestKey: null });

    res.json({ coverUrl });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Cover upload failed' });
  }
});

// B2-backed chapter upload for one staged file. The PocketBase chapter ID
// is generated server-side up front so the versioned B2 prefix is immutable
// and known before anything is uploaded; the PocketBase record is created
// only after ingestion AND independent verification succeed. On any failure
// the B2 objects (if any) are left in place and their prefix is reported for
// later reconciliation — nothing is deleted and no unverified reference is
// ever recorded.
async function uploadChapterFileToB2({ stagedPath, original, comicId, chapterId, title }) {
  const generatedChapterId = randomPocketBaseId();
  const version = 1;
  const prefix = buildB2Prefix(comicId, generatedChapterId, version);
  const bucket = (process.env.B2_BUCKET || '').trim();
  let ingestResult;
  try {
    ingestResult = await withB2UploadSlot(async () => {
      const ingested = await ingestCbzFile({
        filePath: stagedPath,
        comicId,
        chapterId: generatedChapterId,
        version,
        limits: DEFAULT_CBZ_LIMITS,
        resume: false
      });
      await verifyB2Chapter({ manifest: ingested.manifest });
      return ingested;
    });
  } catch (error) {
    const code = safeUploadErrorCode(error);
    return {
      file: original,
      ok: false,
      error: `CBZ ingestion failed (${code})`,
      code,
      stage: typeof error?.stage === 'string' ? error.stage : 'ingest',
      b2Prefix: prefix,
      attemptedKeys: error?.attemptedKeys || [],
      uploadedKeys: error?.uploadedKeys || [],
      verifiedKeys: error?.verifiedKeys || []
    };
  }

  try {
    const adminPB = await getSuperuserClient();
    const chapter = await adminPB.collection('chapters').create({
      id: generatedChapterId,
      comic_id: comicId,
      title,
      order: Number(chapterId),
      storage_provider: 'b2',
      b2_bucket: bucket,
      b2_prefix: prefix,
      b2_original_key: ingestResult.manifest.original.key,
      b2_original_sha256: ingestResult.manifest.original.sha256,
      b2_manifest_key: `${prefix}manifest.json`,
      b2_page_count: ingestResult.manifest.pageCount,
      b2_version: version
    }, { requestKey: null });
    return {
      file: original,
      ok: true,
      chapter,
      storage: 'b2',
      b2Prefix: prefix,
      b2ManifestKey: `${prefix}manifest.json`,
      pageCount: ingestResult.manifest.pageCount
    };
  } catch (error) {
    const code = safeUploadErrorCode(error);
    return {
      file: original,
      ok: false,
      error: 'B2 media verified but PocketBase chapter creation failed',
      code,
      stage: 'pocketbase-create',
      b2Prefix: prefix,
      orphaned: true,
      uploadedKeys: ingestResult.objectKeys || ingestResult.uploadedKeys || []
    };
  }
}

// Read-only CBZ ordering preview for admins. Inspects one staged file with
// the ingestion engine (no B2/PocketBase writes of any kind) and reports the
// exact central-directory page sequence that a real upload would commit,
// plus advisory anomaly warnings. Works regardless of the B2 upload gate.
app.post('/api/admin/chapters/preview', requireAdmin, chapterPreviewSingle, async (req, res) => {
  const stagedPath = req.file?.path || null;
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No chapter file uploaded', code: 'MissingFile' });
    }
    await fs.promises.chmod(stagedPath, 0o600).catch(() => {});
    const inspection = await withB2UploadSlot(
      () => inspectCbz(stagedPath, { limits: DEFAULT_CBZ_LIMITS })
    );
    const warnings = detectPageOrderAnomalies(inspection.pages);
    return res.json({
      ok: true,
      canonicalOrder: 'zip-central-directory',
      archive: inspection.archive,
      pages: inspection.pages,
      warnings
    });
  } catch (error) {
    const code = safeUploadErrorCode(error);
    if (code === 'LimitExceeded') {
      return res.status(413).json({ error: 'CBZ file exceeds the preview size or resource limits', code });
    }
    const knownInspectionCodes = [
      'InvalidArchive', 'UnsafeEntryPath', 'DuplicateEntry', 'EncryptedEntry',
      'UnsupportedCompression', 'UnsupportedImage', 'ImageValidationFailed'
    ];
    if (knownInspectionCodes.includes(code)) {
      return res.status(400).json({ error: 'CBZ inspection failed', code });
    }
    console.error('CBZ preview failed:', code);
    return res.status(500).json({ error: 'CBZ inspection failed' });
  } finally {
    if (stagedPath) {
      await fs.promises.rm(stagedPath, { force: true }).catch(() => {});
    }
  }
});

// Batch upload chapters (CBZ). Files are staged on disk and processed one
// at a time; each staged file is removed after its processing finishes or
// fails. With B2_UPLOAD_ENABLED unset/false this is the legacy PocketBase
// file upload, unchanged in request/response shape.
app.post('/api/admin/chapters/upload', requireAdmin, chapterUploadArray, async (req, res) => {
  try {
    const { comic_id } = req.body;
    if (!comic_id) return res.status(400).json({ error: 'comic_id is required' });
    if (!req.files?.length) return res.status(400).json({ error: 'No chapter files uploaded' });

    if (B2_UPLOAD_ENABLED) {
      // Verify the target comic exists before uploading anything to B2.
      try {
        await getRecordAsSuperuser('comics', comic_id);
      } catch (error) {
        if (pocketBaseErrorStatus(error) === 404) {
          return res.status(400).json({ error: 'comic_id does not reference an existing comic' });
        }
        return res.status(500).json({ error: 'Could not verify the target comic.' });
      }
    }
    const adminPB = B2_UPLOAD_ENABLED ? null : await getSuperuserClient();

    // Parse metadata safely
    let meta = {};
    if (req.body.chaptersMeta) {
      try {
        meta = JSON.parse(req.body.chaptersMeta);
      } catch {
        meta = {}; // fallback if invalid JSON
      }
    }

    const results = [];

    for (const file of req.files) {
      const original = file.originalname;
      const stagedPath = file.path || null;
      try {
        if (stagedPath) {
          await fs.promises.chmod(stagedPath, 0o600).catch(() => {});
        }
        const hint = meta[original] || {};

        // Determine chapterId
        let chapterId = String(hint.chapterId || '').trim();
        if (!chapterId) {
          const match = original.match(/(\d+)/);
          chapterId = match ? match[1] : null;
        }
        if (!chapterId) {
          results.push({ file: original, ok: false, error: 'Cannot determine chapterId' });
          continue;
        }

        const title = hint.title || `Chapter ${chapterId}`;

        if (B2_UPLOAD_ENABLED) {
          const outcome = await uploadChapterFileToB2({
            stagedPath,
            original,
            comicId: comic_id,
            chapterId,
            title
          });
          results.push(outcome);
          continue;
        }

        try {
          // Legacy PocketBase-backed upload (unchanged behaviour).
          const formData = new FormData();
          formData.append('comic_id', comic_id);
          formData.append('title', title);
          formData.append('order', String(Number(chapterId)));
          const stagedBuffer = await fs.promises.readFile(stagedPath);
          const cbzBlob = new Blob([stagedBuffer], { type: 'application/x-cbz' });
          formData.append('cbz_url', cbzBlob, original);

          const chapter = await adminPB.collection('chapters').create(formData, { requestKey: null });

          const cbzUrl = pb.files.getURL(chapter, chapter.cbz_url);
          results.push({ file: original, ok: true, chapter, cbzUrl });
        } catch (err) {
          console.error('Upload error for', original, err);
          results.push({ file: original, ok: false, error: err.message });
        }
      } finally {
        if (stagedPath) {
          await fs.promises.rm(stagedPath, { force: true }).catch(() => {});
        }
      }
    }

    res.json({ ok: true, results });
  } catch (err) {
    console.error('Batch upload failed:', err);
    res.status(500).json({ error: B2_UPLOAD_ENABLED ? 'Batch upload failed' : err.message });
  } finally {
    // Sweep any staged files not already removed per-file (e.g. early
    // validation returns before the processing loop).
    const stagedFiles = Array.isArray(req.files) ? req.files : [];
    await Promise.allSettled(stagedFiles.map((file) => (
      file?.path ? fs.promises.rm(file.path, { force: true }) : Promise.resolve()
    )));
  }
});

// DELETE comic
app.delete('/api/admin/comics/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;

  try {
    const adminPB = await getSuperuserClient();
    // Fetch all chapters to delete them first
    const chapters = await adminPB.collection('chapters').getFullList({
      filter: `comic_id = "${id}"`,
      requestKey: null
    });

    // Delete all chapter records
    for (const chapter of chapters) {
      await adminPB.collection('chapters').delete(chapter.id, { requestKey: null });
    }

    // Delete the comic record
    await adminPB.collection('comics').delete(id, { requestKey: null });

    res.json({ ok: true });
  } catch (err) {
    console.error('Delete comic failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// DELETE chapter
app.delete('/api/admin/comics/:comicId/chapters/:chapterId', requireAdmin, async (req, res) => {
  const { comicId, chapterId } = req.params;

  try {
    const adminPB = await getSuperuserClient();
    // Delete the chapter record (PocketBase will handle file cleanup)
    await adminPB.collection('chapters').delete(chapterId, { requestKey: null });

    res.json({ ok: true });
  } catch (err) {
    console.error('Delete chapter failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// --- PROTECT ADMIN PAGES ---
async function requireAdmin(req, res, next) {
  try {
    const account = await getAuthenticatedAccount(req);
    if (!account) return res.status(401).json({ error: 'Unauthorized' });
    if (account.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
    req.session.role = 'admin';
    return next();
  } catch (error) {
    if (error?.status === 404) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    console.error('Admin authorization failed:', error.message || error);
    return res.status(500).json({ error: 'Authorization check failed' });
  }
}

async function getActiveAdministratorCount(adminPB) {
  const [adminRecords, userRecords] = await Promise.all([
    adminPB.collection('admins').getFullList({ sort: 'created', requestKey: null }),
    adminPB.collection('users').getFullList({ sort: 'created', requestKey: null })
  ]);

  const countAdmins = adminRecords.filter(record =>
    normalizeUserRole(record, 'admins') === 'admin' &&
    normalizeAccountStatus(record)
  ).length;
  const countUsers = userRecords.filter(record =>
    normalizeUserRole(record, 'users') === 'admin' &&
    normalizeAccountStatus(record)
  ).length;

  return countAdmins + countUsers;
}

async function findAccountForUserManagement(adminPB, id) {
  try {
    return { collectionName: 'users', record: await adminPB.collection('users').getOne(id, { requestKey: null }) };
  } catch (error) {
    if (error?.status !== 404) throw error;
  }

  try {
    return { collectionName: 'admins', record: await adminPB.collection('admins').getOne(id, { requestKey: null }) };
  } catch (error) {
    if (error?.status !== 404) throw error;
  }

  return null;
}

// --- ADMIN LOGIN ---
app.post('/api/admin/login', authRateLimit({ windowMs: 15 * 60 * 1000, limit: 10 }), async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  let authData = null;
  let adminCollection = null;
  try {
    for (const collectionName of ['admins', 'users']) {
      const loginClient = createPocketBaseClient();
      loginClient.autoCancellation(false);
      try {
        const candidate = await loginClient.collection(collectionName).authWithPassword(
          email,
          password,
          { requestKey: null }
        );
        const authoritativeRecord = await getRecordAsSuperuser(collectionName, candidate.record.id);
        if (normalizeUserRole(authoritativeRecord, collectionName) === 'admin') {
          authData = { ...candidate, record: authoritativeRecord };
          adminCollection = collectionName;
          break;
        }
      } catch (error) {
        if (error?.status !== 400) {
          console.error(`Admin login lookup failed for ${collectionName}:`, error?.status || 'unknown');
        }
      }
    }

    if (!authData || !adminCollection) {
      return res.status(401).json({ error: 'Invalid credentials or insufficient permissions' });
    }

    if (!normalizeAccountStatus(authData.record)) {
      return res.status(403).json({ error: 'Account disabled' });
    }

    await establishAuthenticatedSession(req, authData.record, adminCollection);

    res.json({
      success: true,
      admin: {
        id: authData.record.id,
        email: authData.record.email,
        role: 'admin'
      }
    });
  } catch (err) {
    console.error('Admin sign-in failed:', err.message || err);
    res.status(500).json({ error: 'Administrator sign-in could not be completed.' });
  }
});

// --- ADMIN LOGOUT ---
app.post('/api/admin/logout', (req, res) => {
  req.session.destroy(err => {
    if (err) {
      console.error('Administrator logout failed:', err.message || err);
      return res.status(500).json({ error: 'Logout failed' });
    }
    res.clearCookie('connect.sid', { path: '/' });
    return res.json({ success: true });
  });
});

// --- CHECK SESSION (for frontend) ---
app.get('/api/admin/session', requireAdmin, (req, res) => {
  if (req.session.isAdmin) {
    res.json({ 
      isAdmin: true
    });
  } else {
    res.status(401).json({ isAdmin: false });
  }
});

// --- USER MANAGEMENT ---
app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const adminPB = await getSuperuserClient();
    const query = String(req.query.q || '').trim().toLowerCase();
    const requestedPage = Math.max(1, Number(req.query.page) || 1);
    const perPage = Math.min(100, Math.max(1, Number(req.query.perPage) || 20));

    const [users, admins] = await Promise.all([
      adminPB.collection('users').getFullList({ sort: '-created', requestKey: null }),
      adminPB.collection('admins').getFullList({ sort: '-created', requestKey: null })
    ]);

    const accounts = [
      ...users.map(record => ({
        id: record.id,
        collectionName: 'users',
        username: record.name || record.username || record.email?.split('@')[0] || 'User',
        email: record.email || null,
        role: normalizeUserRole(record, 'users'),
        status: normalizeAccountStatus(record) ? 'active' : 'disabled',
        active: normalizeAccountStatus(record),
        created: record.created || null
      })),
      ...admins.map(record => ({
        id: record.id,
        collectionName: 'admins',
        username: record.name || record.username || record.email?.split('@')[0] || 'Administrator',
        email: record.email || null,
        role: normalizeUserRole(record, 'admins'),
        status: normalizeAccountStatus(record) ? 'active' : 'disabled',
        active: normalizeAccountStatus(record),
        created: record.created || null
      }))
    ].filter(account => {
      if (!query) return true;
      return [account.id, account.username, account.email, account.role]
        .filter(Boolean)
        .some(value => String(value).toLowerCase().includes(query));
    }).sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));

    const totalItems = accounts.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
    const page = Math.min(requestedPage, totalPages);
    const start = (page - 1) * perPage;

    res.json({
      items: accounts.slice(start, start + perPage),
      page,
      perPage,
      totalItems,
      totalPages
    });
  } catch (error) {
    console.error('Failed to list users:', error.message || error);
    res.status(500).json({ error: 'Failed to load user accounts' });
  }
});

let roleMutationQueue = Promise.resolve();

async function withRoleMutationLock(action) {
  const previous = roleMutationQueue;
  let release;
  roleMutationQueue = new Promise(resolve => {
    release = resolve;
  });
  await previous;
  try {
    return await action();
  } finally {
    release();
  }
}

app.post('/api/admin/users/:id/role', requireAdmin, async (req, res) => {
  return withRoleMutationLock(async () => {
    try {
      const targetId = req.params.id;
      const newRole = req.body?.role;
      if (!['admin', 'user'].includes(newRole)) {
        return res.status(400).json({ error: 'Role must be admin or user' });
      }

      if (req.session.adminId === targetId) {
        return res.status(403).json({ error: 'You cannot change your own role' });
      }

      const adminPB = await getSuperuserClient();
      const account = await findAccountForUserManagement(adminPB, targetId);
      if (!account) {
        return res.status(404).json({ error: 'User account not found' });
      }

      const previousRole = normalizeUserRole(account.record, account.collectionName);
      if (previousRole === newRole) {
        return res.json({ ok: true, unchanged: true, id: targetId, role: newRole });
      }

      if (newRole === 'user') {
        const activeAdminCount = await getActiveAdministratorCount(adminPB);
        if (
          previousRole === 'admin' &&
          normalizeAccountStatus(account.record) &&
          activeAdminCount <= 1
        ) {
          return res.status(409).json({ error: 'The last active administrator cannot be demoted' });
        }
      }

      await adminPB.collection(account.collectionName).update(
        targetId,
        { role: newRole },
        { requestKey: null }
      );

      try {
        await adminPB.collection('role_audit').create({
          acting_id: req.session.adminId,
          affected_id: targetId,
          previous_role: previousRole,
          new_role: newRole
        }, { requestKey: null });
      } catch (auditError) {
        console.error('Role changed but audit record failed:', auditError.message || auditError);
        return res.status(500).json({
          error: 'Role changed, but the role-change audit record could not be saved',
          roleChanged: true
        });
      }

      return res.json({ ok: true, id: targetId, role: newRole });
    } catch (error) {
      console.error('Role change failed:', error.message || error);
      return res.status(error?.status === 404 ? 404 : 500).json({ error: 'Failed to change role' });
    }
  });
});

// --- ADMIN PAGE ROUTES ---
// Admin 2.0 handover: /admin, /admin/ and /admin/dashboard serve the new
// shell dashboard; the legacy single-page admin remains at /admin/legacy
// as a temporary fallback.
app.get(['/admin', '/admin/', '/admin/dashboard', '/admin/comics', '/admin/comic-form', '/admin/chapters', '/admin/users', '/admin/legacy'], requireAdmin, (req, res) => {
  if (req.path === '/admin/legacy') {
    return res.sendFile(path.join(__dirname, '../admin', 'admin.html'));
  }
  if (req.path === '/admin/comics') {
    return res.sendFile(path.join(__dirname, '../admin', 'comics.html'));
  }
  if (req.path === '/admin/comic-form') {
    return res.sendFile(path.join(__dirname, '../admin', 'comic-form.html'));
  }
  if (req.path === '/admin/chapters') {
    return res.sendFile(path.join(__dirname, '../admin', 'chapters.html'));
  }
  if (req.path === '/admin/users') {
    return res.sendFile(path.join(__dirname, '../admin', 'users.html'));
  }
  return res.sendFile(path.join(__dirname, '../admin', 'dashboard.html'));
});

// --- ADMIN LOGIN PAGE ROUTE ---
app.get('/admin-login', (req, res) => {
  res.sendFile(path.join(__dirname, '../admin', 'admin-login.html'));
});

app.get(['/library', '/library.html'], requireAuthenticatedPage, (req, res) => {
  res.sendFile(path.join(__dirname, '../public', 'library.html'));
});

app.get(['/favorites', '/favorites.html'], requireAuthenticatedPage, (req, res) => {
  res.sendFile(path.join(__dirname, '../public', 'favorites.html'));
});

app.get(['/account', '/account.html'], requireAuthenticatedPage, (req, res) => {
  res.sendFile(path.join(__dirname, '../public', 'account.html'));
});

app.get('/login-signup', (req, res) => {
  const destination = req.query.mode === 'signup' ? '/signup' : '/login';
  const next = typeof req.query.next === 'string' ? req.query.next : '';
  res.redirect(next ? `${destination}?next=${encodeURIComponent(next)}` : destination);
});

// ===================== PUBLIC SEO RESOURCES =====================

app.get('/sitemap.xml', async (req, res) => {
  try {
    await sitemap(req, res);
  } catch (error) {
    console.error('Sitemap generation failed:', error.message || error);
    res.status(500).send('Sitemap could not be generated');
  }
});

app.get('/sitemap-:page.xml', async (req, res) => {
  const page = Math.max(1, Number(req.params.page) || 1);
  try {
    await sitemap(req, res, page);
  } catch (error) {
    console.error('Sitemap page generation failed:', error.message || error);
    res.status(500).send('Sitemap could not be generated');
  }
});

app.get('/robots.txt', (req, res) => {
  const baseUrl = getBaseUrl(req);
  res.set('Content-Type', 'text/plain; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=300');
  res.send([
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin',
    'Disallow: /admin-login',
    'Disallow: /api/admin/',
    'Disallow: /login-signup',
    '',
    `Sitemap: ${baseUrl}/sitemap.xml`
  ].join('\n'));
});

app.get('/ai-catalog.json', async (req, res) => {
  try {
    await aiCatalog(req, res);
  } catch (error) {
    console.error('AI catalog generation failed:', error.message || error);
    res.status(500).json({ error: 'Catalog could not be generated' });
  }
});

app.get('/llms.txt', async (req, res) => {
  try {
    await llmsText(req, res, false);
  } catch (error) {
    console.error('llms.txt generation failed:', error.message || error);
    res.status(500).send('Fantomixx information could not be generated');
  }
});

app.get('/llms-full.txt', async (req, res) => {
  try {
    await llmsText(req, res, true);
  } catch (error) {
    console.error('llms-full.txt generation failed:', error.message || error);
    res.status(500).send('Fantomixx information could not be generated');
  }
});

app.get('/rss.xml', async (req, res) => {
  try {
    await rss(req, res);
  } catch (error) {
    console.error('RSS generation failed:', error.message || error);
    res.status(500).send('RSS feed could not be generated');
  }
});

app.get('/site.webmanifest', (req, res) => {
  const baseUrl = getRequestOrigin(req);
  res.set('Content-Type', 'application/manifest+json; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=300');
  res.json({
    name: 'Fantomixx',
    short_name: 'Fantomixx',
    start_url: '/index',
    scope: '/',
    id: '/index',
    display: 'standalone',
    background_color: '#100e12',
    theme_color: '#100e12',
    icons: [
      {
        src: '/images/logo.webp',
        sizes: 'any',
        type: 'image/webp'
      }
    ]
  });
});

app.get('/opensearch.xml', (req, res) => {
  const baseUrl = getRequestOrigin(req);
  res.set('Content-Type', 'application/opensearchdescription+xml; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=300');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <ShortName>Fantomixx</ShortName>
  <Description>Search the Fantomixx comic library</Description>
  <Url type="text/html" template="${baseUrl}/comic?q={searchTerms}"/>
</OpenSearchDescription>`);
});

app.get('/.well-known/security.txt', (req, res) => {
  const expires = new Date();
  expires.setUTCFullYear(expires.getUTCFullYear() + 1);
  res.set('Content-Type', 'text/plain; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=3600');
  res.send([
    'Contact: mailto:hello@fantomixx.com',
    `Expires: ${expires.toISOString()}`,
    'Preferred-Languages: en',
    ''
  ].join('\n'));
});

// ===================== STATIC FILES & FRONTEND FALLBACK =====================

app.get('/vendor/pocketbase/pocketbase.umd.js', (req, res, next) => {
  res.set('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'node_modules/pocketbase/dist/pocketbase.umd.js'), error => {
    if (error) next(error);
  });
});

app.get('/vendor/emailjs/email.min.js', (req, res, next) => {
  res.set('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'node_modules/@emailjs/browser/dist/email.min.js'), error => {
    if (error) next(error);
  });
});

// Serve admin assets
app.use('/admin-assets', express.static(path.join(__dirname, '../admin')));

app.get('/', async (req, res, next) => {
  const indexPath = path.join(__dirname, '../public/index.html');
  try {
    await injectPublicSeo(req, res, indexPath, next);
  } catch (error) {
    console.error('Homepage SEO rendering failed:', error.message || error);
    res.sendFile(indexPath);
  }
});

app.use(express.static(path.join(__dirname, '../public')));

app.use((req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  if (req.path === '/robots.txt' || req.path === '/sitemap.xml') return next();
  const htmlPath = path.join(__dirname, '../public', `${req.path}.html`);
  if (fs.existsSync(htmlPath)) {
    injectPublicSeo(req, res, htmlPath, next).catch(error => {
      console.error('Public SEO rendering failed:', error.message || error);
      res.sendFile(htmlPath);
    });
    return;
  }
  if (req.path === '/' || req.path === '/index') {
    const indexPath = path.join(__dirname, '../public/index.html');
    injectPublicSeo(req, res, indexPath, next).catch(error => {
      console.error('Homepage SEO rendering failed:', error.message || error);
      res.sendFile(indexPath);
    });
    return;
  }
  res.status(404).sendFile(path.join(__dirname, '../public/404.html'));
});

// Global API error handler
app.use('/api', (err, req, res, next) => {
  console.error('API error:', err);
  res.status(500).json({ error: String(err.message) });
});

// Start server
app.listen(PORT, () => console.log(`🚀 Server running at http://localhost:${PORT}`));