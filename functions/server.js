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
const app = express();
app.set('trust proxy', 1);
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');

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
  secret: process.env.SESSION_SECRET || 'your-secret-key',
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

const superuserClient = createPocketBaseClient();
superuserClient.autoCancellation(false);
let superuserReady = null;

async function getSuperuserClient() {
  if (!superuserReady) {
    superuserReady = (async () => {
      await superuserClient
        .collection('_superusers')
        .authWithPassword(
          process.env.PB_ADMIN_EMAIL,
          process.env.PB_ADMIN_PASSWORD,
          { requestKey: null }
        );
      return superuserClient;
    })();
  }

  try {
    return await superuserReady;
  } catch (error) {
    superuserReady = null;
    throw error;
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

const authRateLimits = new Map();

function authRateLimit({ windowMs = 15 * 60 * 1000, limit = 10 } = {}) {
  return (req, res, next) => {
    const key = `${req.ip}:${req.path}`;
    const now = Date.now();
    const entry = authRateLimits.get(key);
    if (!entry || now - entry.startedAt >= windowMs) {
      authRateLimits.set(key, { startedAt: now, count: 1 });
      return next();
    }
    entry.count += 1;
    if (entry.count > limit) {
      res.set('Retry-After', String(Math.ceil((windowMs - (now - entry.startedAt)) / 1000)));
      return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
    }
    next();
  };
}

// ===================== API ROUTES =====================

// Health test
app.get('/api/test', (req, res) => res.json({ ok: true }));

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

    // Fetch comic
    const comic = await pb.collection('comics').getOne(id);
    if (!comic) return res.status(404).json({ error: 'Comic not found' });

    // Fetch chapters
    const chapters = await pb.collection('chapters').getFullList({
      filter: `comic_id = "${id}"`,
      sort: '+order'
    });

    // Map chapters to include CBZ download URL only
    const chaptersWithCBZ = chapters.map(chapter => ({
      ...chapter,
      cbz: chapter.cbz_url
        ? `${publicBaseUrl(req)}/api/files/${encodeURIComponent(chapter.collectionId || chapter.collectionName || 'chapters')}/${encodeURIComponent(chapter.id)}/${encodeURIComponent(chapter.cbz_url)}`
        : null
    }));

    res.set('Cache-Control', 'public, max-age=60');
    res.json({ ...normalizePublicComic(comic, req), chapters: chaptersWithCBZ });
  } catch (err) {
    console.error('Server error:', err);
    res.status(500).json({ error: 'Unexpected server error' });
  }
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
    const name = String(req.body?.name || '').trim();

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    const adminPB = await getSuperuserClient();
    const user = await adminPB.collection('users').create({
      email,
      password,
      passwordConfirm: password,
      name: name || email.split('@')[0],
      role: 'user',
      active: true,
      emailVisibility: false,
      verified: false
    }, { requestKey: null });

    res.status(201).json({
      ok: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name || null,
        role: 'user'
      }
    });
  } catch (error) {
    if (error?.status === 400) {
      return res.status(409).json({ error: 'An account with this email already exists or the details are invalid' });
    }
    console.error('Reader registration failed:', error.message || error);
    res.status(500).json({ error: 'Registration failed' });
  }
});

app.post('/api/auth/login', authRateLimit({ windowMs: 15 * 60 * 1000, limit: 10 }), async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const loginClient = createPocketBaseClient();
    loginClient.autoCancellation(false);
    const authData = await loginClient.collection('users').authWithPassword(email, password, { requestKey: null });
    if (authData.record.active === false) {
      return res.status(403).json({ error: 'Account disabled' });
    }

    req.session.userId = authData.record.id;
    req.session.userCollection = 'users';
    req.session.userRole = 'user';

    res.json({
      ok: true,
      user: {
        id: authData.record.id,
        email: authData.record.email,
        name: authData.record.name || null,
        role: 'user'
      }
    });
  } catch (error) {
    res.status(401).json({ error: 'Invalid credentials' });
  }
});

app.get('/api/auth/session', (req, res) => {
  if (!req.session?.userId) {
    return res.status(401).json({ isAuthenticated: false });
  }
  res.json({
    isAuthenticated: true,
    user: {
      id: req.session.userId,
      role: req.session.userRole || 'user'
    }
  });
});

app.post('/api/auth/logout', (req, res) => {
  delete req.session.userId;
  delete req.session.userCollection;
  delete req.session.userRole;
  res.json({ ok: true });
});

// Proxy public PocketBase file URLs through the existing public origin.
app.get('/api/files/:collection/:record/:filename', async (req, res) => {
  const collection = encodeURIComponent(req.params.collection);
  const record = encodeURIComponent(req.params.record);
  const filename = encodeURIComponent(req.params.filename);
  const pocketBaseUrl = (process.env.PB_URL || 'http://127.0.0.1:8090').replace(/\/$/, '');

  try {
    const response = await fetch(`${pocketBaseUrl}/api/files/${collection}/${record}/${filename}`);
    if (!response.ok) {
      return res.sendStatus(response.status);
    }
    const contentType = response.headers.get('content-type');
    if (contentType) res.set('Content-Type', contentType);
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error('Public file proxy failed:', error.message || error);
    res.sendStatus(502);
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

// Batch upload chapters (CBZ)
app.post('/api/admin/chapters/upload', requireAdmin, upload.array('chapters', 50), async (req, res) => {
  try {
    const { comic_id } = req.body;
    const adminPB = await getSuperuserClient();
    if (!comic_id) return res.status(400).json({ error: 'comic_id is required' });
    if (!req.files?.length) return res.status(400).json({ error: 'No chapter files uploaded' });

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

      try {
        // Create FormData for file upload
        const formData = new FormData();
        formData.append('comic_id', comic_id);
        formData.append('title', title);
        formData.append('order', String(Number(chapterId)));
        const cbzBlob = new Blob([file.buffer], { type: 'application/x-cbz' });
        formData.append('cbz_url', cbzBlob, original);

        // Create chapter record with file in PocketBase
        const chapter = await adminPB.collection('chapters').create(formData, { requestKey: null });
        
        // Get the file URL
        const cbzUrl = pb.files.getURL(chapter, chapter.cbz_url);
        results.push({ file: original, ok: true, chapter, cbzUrl });
      } catch (err) {
        console.error('Upload error for', original, err);
        results.push({ file: original, ok: false, error: err.message });
      }
    }

    res.json({ ok: true, results });
  } catch (err) {
    console.error('Batch upload failed:', err);
    res.status(500).json({ error: err.message });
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
  if (!req.session?.isAdmin || !req.session.adminId || !req.session.adminCollection) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const adminPB = await getSuperuserClient();
    const record = await adminPB.collection(req.session.adminCollection).getOne(
      req.session.adminId,
      { requestKey: null }
    );
    const role = record.role || 'admin';
    const active = record.active !== false;

    if (role !== 'admin' || !active) {
      req.session.isAdmin = false;
      return res.status(403).json({ error: 'Forbidden' });
    }

    req.session.role = 'admin';
    next();
  } catch (error) {
    if (error?.status === 404) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    console.error('Admin authorization failed:', error.message || error);
    return res.status(500).json({ error: 'Authorization check failed' });
  }
}

function normalizeUserRole(record, collectionName) {
  if (collectionName === 'admins') {
    return record.role === 'admin' ? 'admin' : 'user';
  }
  return record.role === 'admin' ? 'admin' : 'user';
}

function normalizeAccountStatus(record) {
  return record.active !== false;
}

async function getActiveAdministratorCount(adminPB) {
  const [adminRecords, userRecords] = await Promise.all([
    adminPB.collection('admins').getFullList({ sort: 'created', requestKey: null }).catch(() => []),
    adminPB.collection('users').getFullList({ sort: 'created', requestKey: null }).catch(() => [])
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
app.post('/api/admin/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    let authData = null;
    let adminCollection = null;
    let loginError = null;

    for (const collectionName of ['admins', 'users']) {
      const loginClient = createPocketBaseClient();
      loginClient.autoCancellation(false);
      try {
        const candidate = await loginClient.collection(collectionName).authWithPassword(
          email,
          password,
          { requestKey: null }
        );
        const role = normalizeUserRole(candidate.record, collectionName);
        const active = normalizeAccountStatus(candidate.record);
        if (role === 'admin' && active) {
          authData = candidate;
          adminCollection = collectionName;
          break;
        }
      } catch (error) {
        loginError = error;
      }
    }

    if (!authData || !adminCollection) {
      if (loginError?.status === 400) {
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      return res.status(401).json({ error: 'Invalid credentials or insufficient permissions' });
    }

    if (authData.record.active === false) {
      return res.status(403).json({ error: 'Account disabled' });
    }

    // Store in session
    req.session.isAdmin = true;
    req.session.adminId = authData.record.id;
    req.session.adminCollection = adminCollection;
    req.session.role = 'admin';

    res.json({ 
      success: true, 
      admin: {
        id: authData.record.id,
        email: authData.record.email,
        role: 'admin'
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(401).json({ error: 'Invalid credentials' });
  }
});

// --- ADMIN LOGOUT ---
app.post('/api/admin/logout', (req, res) => {
  req.session.destroy(err => {
    if (err) return res.status(500).json({ error: 'Logout failed' });
    res.json({ success: true });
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
      adminPB.collection('users').getFullList({ sort: '-created', requestKey: null }).catch(() => []),
      adminPB.collection('admins').getFullList({ sort: '-created', requestKey: null }).catch(() => [])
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

app.post('/api/admin/users/:id/role', requireAdmin, async (req, res) => {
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

    const update = account.collectionName === 'users'
      ? { role: newRole }
      : { role: newRole };
    await adminPB.collection(account.collectionName).update(targetId, update, { requestKey: null });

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

    res.json({ ok: true, id: targetId, role: newRole });
  } catch (error) {
    console.error('Role change failed:', error.message || error);
    res.status(error?.status === 404 ? 404 : 500).json({ error: 'Failed to change role' });
  }
});

// --- ADMIN PAGE ROUTE ---
app.get('/admin', requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, '../admin', 'admin.html'));
});

// --- ADMIN LOGIN PAGE ROUTE ---
app.get('/admin-login', (req, res) => {
  res.sendFile(path.join(__dirname, '../admin', 'admin-login.html'));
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