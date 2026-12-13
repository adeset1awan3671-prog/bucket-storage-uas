require('dotenv').config();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;

// Otomatis gunakan /tmp/storage saat deploy di Vercel (read-only filesystem)
const STORAGE_DIR = process.env.VERCEL
  ? path.join('/tmp', 'storage')
  : path.join(__dirname, 'storage');

if (!fs.existsSync(STORAGE_DIR)) {
  fs.mkdirSync(STORAGE_DIR, { recursive: true });
}

// Koneksi ke PostgreSQL Neon
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/files', express.static(STORAGE_DIR));

// 1. Ambil daftar bucket & total pemakaian dari Neon
app.get('/api/buckets', async (req, res) => {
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

    const buckets = bucketsRes.rows.map(r => ({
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
app.post('/api/buckets', async (req, res) => {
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
app.delete('/api/buckets/:bucket', async (req, res) => {
  const { bucket } = req.params;
  try {
    await pool.query('DELETE FROM buckets WHERE name = $1', [bucket]);
    const bucketPath = path.join(STORAGE_DIR, bucket);
    if (fs.existsSync(bucketPath)) {
      fs.rmSync(bucketPath, { recursive: true, force: true });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Ambil isi folder/bucket dari Neon
app.get('/api/items', async (req, res) => {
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
app.post('/api/folders', async (req, res) => {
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

app.post('/api/upload', upload.array('files'), async (req, res) => {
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
app.delete('/api/items', async (req, res) => {
  const { bucket, itemPath } = req.body;
  try {
    await pool.query(
      `DELETE FROM items WHERE bucket_name = $1 AND (full_path = $2 OR full_path LIKE $3)`,
      [bucket, itemPath, `${itemPath}/%`]
    );
    const fullDiskPath = path.join(STORAGE_DIR, bucket, itemPath);
    if (fs.existsSync(fullDiskPath)) {
      fs.rmSync(fullDiskPath, { recursive: true, force: true });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 8. Pencarian file via query SQL ILIKE di Neon
app.get('/api/search', async (req, res) => {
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