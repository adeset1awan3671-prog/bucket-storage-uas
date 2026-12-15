require('dotenv').config();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;
const AUTH_SECRET = process.env.AUTH_SECRET || 'uas-cloud-bucket-storage-secret-2026';

// Otomatis gunakan /tmp/storage saat deploy di Vercel (read-only filesystem)
const STORAGE_DIR = process.env.VERCEL
  ? path.join('/tmp', 'storage')
  : path.join(__dirname, 'storage');

if (!fs.existsSync(STORAGE_DIR)) {
  fs.mkdirSync(STORAGE_DIR, { recursive: true });
}

// Koneksi ke PostgreSQL Neon (dioptimalkan untuk serverless)
if (!process.env.DATABASE_URL) {
  console.warn('Peringatan: DATABASE_URL belum diatur di environment.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: process.env.VERCEL ? 2 : 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Helper memastikan path target berada di dalam baseDir
function isInsideDir(baseDir, targetPath) {
  const rootWithSep = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;
  const resolved = path.resolve(targetPath);
  return resolved === path.resolve(baseDir) || resolved.startsWith(rootWithSep);
}

// Helper mencari file secara presisi, lalu fallback case-insensitive / separator (- vs _)
function resolveStorageFile(baseDir, rawRelPath) {
  const cleanRel = rawRelPath.replace(/^\/+/, '').replace(/\\/g, '/');
  const exactPath = path.resolve(baseDir, cleanRel);

  if (!isInsideDir(baseDir, exactPath)) {
    return { forbidden: true };
  }
  if (fs.existsSync(exactPath) && fs.statSync(exactPath).isFile()) {
    return { filePath: exactPath };
  }

  const parts = cleanRel.split('/').filter(Boolean);
  let currentDir = baseDir;

  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!fs.existsSync(currentDir) || !fs.statSync(currentDir).isDirectory()) {
      return { filePath: null };
    }

    const entries = fs.readdirSync(currentDir);
    const normalizedTarget = seg.toLowerCase().replace(/[-_]/g, '');

    let match = entries.find((e) => e === seg);
    if (!match) {
      match = entries.find((e) => e.toLowerCase() === seg.toLowerCase());
    }
    if (!match) {
      match = entries.find(
        (e) => e.toLowerCase().replace(/[-_]/g, '') === normalizedTarget
      );
    }

    if (!match) {
      return { filePath: null };
    }

    currentDir = path.join(currentDir, match);
  }

  const finalResolved = path.resolve(currentDir);
  if (!isInsideDir(baseDir, finalResolved)) {
    return { forbidden: true };
  }
  if (fs.existsSync(finalResolved) && fs.statSync(finalResolved).isFile()) {
    return { filePath: finalResolved };
  }

  return { filePath: null };
}

// Route eksplisit & stabil untuk akses / pratinjau / unduh file dari STORAGE_DIR
app.get(/^\/files\/(.*)/, (req, res) => {
  const urlWithoutQuery = (req.originalUrl || req.url || '').split('?')[0];
  const encodedRel = urlWithoutQuery.replace(/^\/files\//, '');
  let decodedRel = encodedRel;

  try {
    decodedRel = decodeURIComponent(encodedRel);
  } catch (_) {
    return res.status(400).json({ error: 'Format URL path tidak valid' });
  }

  const found = resolveStorageFile(STORAGE_DIR, decodedRel);
  if (found.forbidden) {
    return res.status(403).json({ error: 'Akses path tidak diizinkan' });
  }

  if (!found.filePath) {
    return res.status(404).json({
      error: 'File tidak ditemukan di storage',
      requestedPath: `/files/${decodedRel}`,
      storageDir: STORAGE_DIR
    });
  }

  const filePath = found.filePath;
  const fileName = path.basename(filePath);
  const ext = path.extname(filePath).toLowerCase();

  if (ext === '.pdf') {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      req.query.download === '1'
        ? `attachment; filename="${encodeURIComponent(fileName)}"`
        : `inline; filename="${encodeURIComponent(fileName)}"`
    );
    return res.sendFile(filePath);
  }

  if (ext === '.xlsx') {
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(fileName)}"`
    );
    return res.sendFile(filePath);
  }

  if (req.query.download === '1') {
    return res.download(filePath, fileName);
  }

  return res.sendFile(filePath);
});

// Helper Token Stateless (Kompatibel dengan Vercel Serverless)
function createToken(username, role = 'user') {
  const payload = Buffer.from(
    JSON.stringify({ username, role, exp: Date.now() + 86400000 })
  ).toString('base64');
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;

  try {
    const expectedSig = crypto
      .createHmac('sha256', AUTH_SECRET)
      .update(payload)
      .digest('hex');
    const sigBuf = Buffer.from(sig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }

    const data = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
    if (!data || !data.username || typeof data.exp !== 'number' || data.exp < Date.now()) {
      return null;
    }
    return data;
  } catch (_) {
    return null;
  }
}

function extractToken(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (authHeader.trim()) {
    return authHeader.trim();
  }
  if (req.headers['x-access-token']) {
    return String(req.headers['x-access-token']).trim();
  }
  const cookieHeader = req.headers.cookie || '';
  const match = cookieHeader.match(/(?:^|;\s*)bucket_token=([^;]+)/);
  if (match) {
    return decodeURIComponent(match[1]);
  }
  return '';
}

// Middleware Proteksi API
function requireAuth(req, res, next) {
  const token = extractToken(req);
  const user = verifyToken(token);
  if (!user) return res.status(401).json({ error: 'Sesi habis atau belum login' });
  req.user = user;
  next();
}

// --- ENDPOINT AUTENTIKASI ---
app.post('/api/login', async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!username || !password) {
    return res.status(400).json({ error: 'Username dan password wajib diisi!' });
  }

  if (!process.env.DATABASE_URL) {
    return res.status(500).json({ error: 'DATABASE_URL belum dikonfigurasi di server.' });
  }

  try {
    const result = await pool.query(
      'SELECT username, role FROM users WHERE username = $1 AND password = $2',
      [username, password]
    );
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Username atau password salah!' });
    }
    const user = result.rows[0];
    const token = createToken(user.username, user.role);

    res.setHeader(
      'Set-Cookie',
      `bucket_token=${encodeURIComponent(token)}; Path=/; Max-Age=86400; SameSite=Lax`
    );

    return res.json({ success: true, token, user });
  } catch (err) {
    console.error('Login DB error:', err);
    return res.status(500).json({ error: 'Terjadi kesalahan pada database saat login.' });
  }
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json({ authenticated: true, user: req.user });
});

// 1. Ambil daftar bucket & total pemakaian dari Neon
app.get('/api/buckets', requireAuth, async (req, res) => {
  try {
    const bucketsRes = await pool.query(`
      SELECT b.name,
             COUNT(i.id) FILTER (WHERE i.is_directory = FALSE) AS file_count
      FROM buckets b
      LEFT JOIN items i ON b.name = i.bucket_name
      GROUP BY b.name
      ORDER BY b.name ASC
    `);
    const sizeRes = await pool.query(`
      SELECT COALESCE(SUM(size), 0) AS total_bytes FROM items WHERE is_directory = FALSE
    `);

    const buckets = bucketsRes.rows.map((r) => ({
      name: r.name,
      fileCount: parseInt(r.file_count, 10)
    }));

    res.json({
      buckets,
      totalBytes: parseInt(sizeRes.rows[0].total_bytes, 10)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Buat bucket baru di Neon
app.post('/api/buckets', requireAuth, async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'Nama bucket wajib diisi' });
  const safeName = name.replace(/[^a-zA-Z0-9-_]/g, '-').toLowerCase();

  try {
    await pool.query('INSERT INTO buckets (name) VALUES ($1)', [safeName]);
    fs.mkdirSync(path.join(STORAGE_DIR, safeName), { recursive: true });
    res.json({ success: true, name: safeName });
  } catch (err) {
    res.status(400).json({ error: 'Bucket sudah ada atau gagal dibuat' });
  }
});

// 3. Hapus bucket dari Neon
app.delete('/api/buckets/:bucket', requireAuth, async (req, res) => {
  const { bucket } = req.params;
  try {
    await pool.query('DELETE FROM buckets WHERE name = $1', [bucket]);
    const bucketPath = path.join(STORAGE_DIR, bucket);
    if (isInsideDir(STORAGE_DIR, bucketPath) && fs.existsSync(bucketPath)) {
      fs.rmSync(bucketPath, { recursive: true, force: true });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Ambil isi folder/bucket dari Neon
app.get('/api/items', requireAuth, async (req, res) => {
  const { bucket, folder = '' } = req.query;
  try {
    const result = await pool.query(
      `SELECT name, is_directory AS "isDirectory", size, full_path AS path
       FROM items WHERE bucket_name = $1 AND parent_path = $2
       ORDER BY is_directory DESC, name ASC`,
      [bucket, folder]
    );
    res.json({ items: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Buat folder baru di Neon
app.post('/api/folders', requireAuth, async (req, res) => {
  const { bucket, folder = '', name } = req.body;
  if (!name) return res.status(400).json({ error: 'Nama folder wajib diisi' });
  const safeName = name.replace(/[^a-zA-Z0-9-_ ]/g, '_');
  const fullPath = folder ? `${folder}/${safeName}` : safeName;

  try {
    await pool.query(
      `INSERT INTO items (bucket_name, name, is_directory, parent_path, full_path)
       VALUES ($1, $2, TRUE, $3, $4)`,
      [bucket, safeName, folder, fullPath]
    );
    fs.mkdirSync(path.join(STORAGE_DIR, bucket, fullPath), { recursive: true });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Upload file & simpan metadata ke Neon
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const { bucket, folder = '' } = req.body;
      const dest = path.join(STORAGE_DIR, bucket, folder);
      fs.mkdirSync(dest, { recursive: true });
      cb(null, dest);
    },
    filename: (req, file, cb) => cb(null, file.originalname)
  })
});

app.post('/api/upload', requireAuth, upload.array('files'), async (req, res) => {
  const { bucket, folder = '' } = req.body;
  try {
    for (const f of req.files) {
      const fullPath = folder ? `${folder}/${f.originalname}` : f.originalname;
      await pool.query(
        `INSERT INTO items (bucket_name, name, is_directory, parent_path, full_path, size, file_url)
         VALUES ($1, $2, FALSE, $3, $4, $5, $6)`,
        [bucket, f.originalname, folder, fullPath, f.size, `/files/${bucket}/${fullPath}`]
      );
    }
    res.json({ success: true, count: req.files.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 7. Hapus file atau folder dari Neon
app.delete('/api/items', requireAuth, async (req, res) => {
  const { bucket, itemPath } = req.body;
  try {
    await pool.query(
      `DELETE FROM items WHERE bucket_name = $1 AND (full_path = $2 OR full_path LIKE $3)`,
      [bucket, itemPath, `${itemPath}/%`]
    );
    const fullDiskPath = path.join(STORAGE_DIR, bucket, itemPath);
    if (isInsideDir(STORAGE_DIR, fullDiskPath) && fs.existsSync(fullDiskPath)) {
      fs.rmSync(fullDiskPath, { recursive: true, force: true });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 7b. Edit / Rename file atau folder di Neon & storage
app.patch('/api/items', requireAuth, async (req, res) => {
  const { bucket, folder = '', oldPath, newName, isDirectory } = req.body;
  if (!bucket || !oldPath || !newName) {
    return res.status(400).json({ error: 'Data edit tidak lengkap' });
  }

  const safeName = isDirectory
    ? newName.trim().replace(/[^a-zA-Z0-9-_ ]/g, '_')
    : newName.trim().replace(/[^a-zA-Z0-9-_(). ]/g, '_');

  if (!safeName) {
    return res.status(400).json({ error: 'Nama baru tidak valid' });
  }

  const pathParts = oldPath.split('/');
  pathParts[pathParts.length - 1] = safeName;
  const newPath = pathParts.join('/');
  const newParentPath = pathParts.slice(0, -1).join('/');

  try {
    const oldDiskPath = path.join(STORAGE_DIR, bucket, oldPath);
    const newDiskPath = path.join(STORAGE_DIR, bucket, newPath);

    if (
      isInsideDir(STORAGE_DIR, oldDiskPath) &&
      isInsideDir(STORAGE_DIR, newDiskPath) &&
      fs.existsSync(oldDiskPath)
    ) {
      fs.renameSync(oldDiskPath, newDiskPath);
    }

    if (isDirectory) {
      await pool.query(
        `UPDATE items
         SET name = $1, full_path = $2
         WHERE bucket_name = $3 AND full_path = $4`,
        [safeName, newPath, bucket, oldPath]
      );

      const childrenRes = await pool.query(
        `SELECT id, parent_path, full_path, is_directory
         FROM items
         WHERE bucket_name = $1 AND full_path LIKE $2`,
        [bucket, `${oldPath}/%`]
      );

      for (const child of childrenRes.rows) {
        const updatedFullPath = newPath + child.full_path.slice(oldPath.length);
        const updatedParentPath = child.parent_path === oldPath
          ? newPath
          : newPath + child.parent_path.slice(oldPath.length);
        const updatedFileUrl = child.is_directory ? null : `/files/${bucket}/${updatedFullPath}`;

        await pool.query(
          `UPDATE items
           SET parent_path = $1, full_path = $2, file_url = $3
           WHERE id = $4`,
          [updatedParentPath, updatedFullPath, updatedFileUrl, child.id]
        );
      }
    } else {
      const newFileUrl = `/files/${bucket}/${newPath}`;
      await pool.query(
        `UPDATE items
         SET name = $1, parent_path = $2, full_path = $3, file_url = $4
         WHERE bucket_name = $5 AND full_path = $6`,
        [safeName, newParentPath, newPath, newFileUrl, bucket, oldPath]
      );
    }

    res.json({ success: true, newName: safeName, newPath });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 8. Pencarian file via query SQL ILIKE di Neon
app.get('/api/search', requireAuth, async (req, res) => {
  const { bucket, q = '' } = req.query;
  try {
    const result = await pool.query(
      `SELECT name, is_directory AS "isDirectory", size, full_path AS path
       FROM items WHERE bucket_name = $1 AND name ILIKE $2
       ORDER BY is_directory DESC, name ASC`,
      [bucket, `%${q}%`]
    );
    res.json({ items: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = app;

if (!process.env.VERCEL) {
  app.listen(PORT, () => console.log(`Server & Neon DB terhubung di http://localhost:${PORT}`));
}