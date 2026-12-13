const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const STORAGE_DIR = path.join(__dirname, 'storage');

if (!fs.existsSync(STORAGE_DIR)) fs.mkdirSync(STORAGE_DIR);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/files', express.static(STORAGE_DIR));

// Helper hitung total ukuran semua file di storage
function getTotalSize(dirPath) {
  let total = 0;
  if (!fs.existsSync(dirPath)) return 0;
  for (const item of fs.readdirSync(dirPath)) {
    const fullPath = path.join(dirPath, item);
    const stat = fs.statSync(fullPath);
    total += stat.isDirectory() ? getTotalSize(fullPath) : stat.size;
  }
  return total;
}

// 1. Ambil daftar bucket & total pemakaian
app.get('/api/buckets', (req, res) => {
  const buckets = fs.readdirSync(STORAGE_DIR).filter(f =>
    fs.statSync(path.join(STORAGE_DIR, f)).isDirectory()
  );
  const result = buckets.map(name => {
    const bucketPath = path.join(STORAGE_DIR, name);
    const countItems = (dir) => {
      let c = 0;
      for (const i of fs.readdirSync(dir)) {
        const p = path.join(dir, i);
        c += fs.statSync(p).isDirectory() ? countItems(p) : 1;
      }
      return c;
    };
    return { name, fileCount: countItems(bucketPath) };
  });
  res.json({ buckets: result, totalBytes: getTotalSize(STORAGE_DIR) });
});

// 2. Buat bucket baru
app.post('/api/buckets', (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'Nama bucket wajib diisi' });
  const safeName = name.replace(/[^a-zA-Z0-9-_]/g, '-').toLowerCase();
  const bucketPath = path.join(STORAGE_DIR, safeName);
  if (fs.existsSync(bucketPath)) return res.status(400).json({ error: 'Bucket sudah ada' });
  fs.mkdirSync(bucketPath, { recursive: true });
  res.json({ success: true, name: safeName });
});

// 3. Hapus bucket
app.delete('/api/buckets/:bucket', (req, res) => {
  const bucketPath = path.join(STORAGE_DIR, req.params.bucket);
  if (fs.existsSync(bucketPath)) {
    fs.rmSync(bucketPath, { recursive: true, force: true });
  }
  res.json({ success: true });
});

// 4. Ambil isi folder/bucket
app.get('/api/items', (req, res) => {
  const { bucket, folder = '' } = req.query;
  const targetDir = path.join(STORAGE_DIR, bucket, folder);
  if (!fs.existsSync(targetDir)) return res.json({ items: [] });

  const items = fs.readdirSync(targetDir).map(name => {
    const fullPath = path.join(targetDir, name);
    const stat = fs.statSync(fullPath);
    return {
      name,
      isDirectory: stat.isDirectory(),
      size: stat.size,
      path: folder ? `${folder}/${name}` : name
    };
  });
  res.json({ items });
});

// 5. Buat folder baru
app.post('/api/folders', (req, res) => {
  const { bucket, folder = '', name } = req.body;
  if (!name) return res.status(400).json({ error: 'Nama folder wajib diisi' });
  const safeName = name.replace(/[^a-zA-Z0-9-_ ]/g, '_');
  const targetDir = path.join(STORAGE_DIR, bucket, folder, safeName);
  fs.mkdirSync(targetDir, { recursive: true });
  res.json({ success: true });
});

// 6. Upload file (PDF, DOCX, XLSX, JPG)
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

app.post('/api/upload', upload.array('files'), (req, res) => {
  res.json({ success: true, count: req.files.length });
});

// 7. Hapus file atau folder
app.delete('/api/items', (req, res) => {
  const { bucket, itemPath } = req.body;
  const fullPath = path.join(STORAGE_DIR, bucket, itemPath);
  if (fs.existsSync(fullPath)) {
    fs.rmSync(fullPath, { recursive: true, force: true });
  }
  res.json({ success: true });
});

// 8. Pencarian file berdasarkan kata kunci
app.get('/api/search', (req, res) => {
  const { bucket, q = '' } = req.query;
  const keyword = q.toLowerCase();
  const results = [];

  function searchDir(currentDir, relPath = '') {
    if (!fs.existsSync(currentDir)) return;
    for (const item of fs.readdirSync(currentDir)) {
      const fullPath = path.join(currentDir, item);
      const stat = fs.statSync(fullPath);
      const itemRelPath = relPath ? `${relPath}/${item}` : item;
      if (item.toLowerCase().includes(keyword)) {
        results.push({
          name: item,
          isDirectory: stat.isDirectory(),
          size: stat.size,
          path: itemRelPath
        });
      }
      if (stat.isDirectory()) searchDir(fullPath, itemRelPath);
    }
  }

  searchDir(path.join(STORAGE_DIR, bucket));
  res.json({ items: results });
});

app.listen(PORT, () => console.log(`Server berjalan di http://localhost:${PORT}`));