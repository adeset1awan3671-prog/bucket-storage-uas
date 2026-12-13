// Cek Autentikasi Login
const authToken = localStorage.getItem('bucket_token');
if (!authToken) {
  window.location.href = '/login.html';
}

// Otomatis sisipkan header Authorization ke semua fetch('/api/...')
const originalFetch = window.fetch;
window.fetch = async (url, options = {}) => {
  if (typeof url === 'string' && url.startsWith('/api/')) {
    options.headers = {
      ...(options.headers || {}),
      'Authorization': `Bearer ${authToken}`
    };
  }
  const response = await originalFetch(url, options);
  if (response.status === 401 && url !== '/api/login') {
    localStorage.removeItem('bucket_token');
    window.location.href = '/login.html';
  }
  return response;
};

function logout() {
  localStorage.removeItem('bucket_token');
  window.location.href = '/login.html';
}
window.logout = logout;

let currentBucket = '';
let currentFolder = '';

const bucketListEl = document.getElementById('bucketList');
const fileContainerEl = document.getElementById('fileContainer');
const breadcrumbEl = document.getElementById('breadcrumb');
const currentPathLabelEl = document.getElementById('currentPathLabel');
const storageStatsEl = document.getElementById('storageStats');

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024, sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

async function loadBuckets() {
  const res = await fetch('/api/buckets');
  const data = await res.json();
  if (!res.ok) return;
  bucketListEl.innerHTML = '';

  if (data.buckets.length > 0 && !data.buckets.find(b => b.name === currentBucket)) {
    currentBucket = data.buckets[0].name;
    currentFolder = '';
  }

  data.buckets.forEach(b => {
    const li = document.createElement('li');
    li.className = b.name === currentBucket ? 'active' : '';
    li.innerHTML = `<span>${b.name}</span><span>${b.fileCount}</span>`;
    li.onclick = () => {
      currentBucket = b.name;
      currentFolder = '';
      document.getElementById('searchInput').value = '';
      loadBuckets();
      loadItems();
    };
    bucketListEl.appendChild(li);
  });

  storageStatsEl.textContent = `Total terpakai: ${formatBytes(data.totalBytes)} di ${data.buckets.length} bucket`;
  if (currentBucket) loadItems();
}

async function loadItems() {
  updateHeader();
  const res = await fetch(`/api/items?bucket=${currentBucket}&folder=${encodeURIComponent(currentFolder)}`);
  const data = await res.json();
  if (!res.ok) return;
  renderItems(data.items);
}

function updateHeader() {
  const pathText = currentFolder ? `${currentBucket}/${currentFolder}/` : `${currentBucket}/`;
  currentPathLabelEl.textContent = pathText;

  let html = `<span onclick="navigateTo('')">${currentBucket}</span>`;
  if (currentFolder) {
    const parts = currentFolder.split('/');
    let acc = '';
    parts.forEach(p => {
      acc = acc ? `${acc}/${p}` : p;
      html += ` / <span onclick="navigateTo('${acc}')">${p}</span>`;
    });
  }
  breadcrumbEl.innerHTML = html;
}

window.navigateTo = (folderPath) => {
  currentFolder = folderPath;
  loadItems();
};

function renderItems(items) {
  if (!items || items.length === 0) {
    fileContainerEl.innerHTML = `<div class="empty-state">Folder ini kosong. Unggah file atau buat folder baru.</div>`;
    return;
  }

  // Urutkan folder di atas, lalu file
  items.sort((a, b) => b.isDirectory - a.isDirectory || a.name.localeCompare(b.name));

  fileContainerEl.innerHTML = items.map(item => `
    <div class="item-row">
      <div class="item-info" onclick="${item.isDirectory ? `navigateTo('${item.path}')` : `window.open('/files/${currentBucket}/${item.path}', '_blank')`}">
        <span>${item.isDirectory ? '📁' : '📄'}</span>
        <span>${item.name}</span>
      </div>
      <div class="item-meta">
        <span>${item.isDirectory ? 'Folder' : formatBytes(item.size)}</span>
        <button class="btn-edit-item" onclick="editItem('${item.path}', '${item.name.replace(/'/g, "\\'")}', ${Boolean(item.isDirectory)})">Edit</button>
        <button class="btn-del-item" onclick="deleteItem('${item.path}')">Hapus</button>
      </div>
    </div>
  `).join('');
}

// Edit / Rename File atau Folder
window.editItem = async (oldPath, currentName, isDirectory) => {
  const newName = prompt(
    `Ubah nama ${isDirectory ? 'folder' : 'file'}:`,
    currentName
  );
  if (!newName || newName.trim() === '' || newName.trim() === currentName) return;

  const res = await fetch('/api/items', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bucket: currentBucket,
      folder: currentFolder,
      oldPath,
      newName: newName.trim(),
      isDirectory
    })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    return alert(data.error || 'Gagal mengubah nama item');
  }

  loadBuckets();
};

// Buat Bucket
document.getElementById('btnCreateBucket').onclick = async () => {
  const name = prompt('Masukkan nama bucket baru (contoh: bucket-baru):');
  if (!name) return;
  const res = await fetch('/api/buckets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name })
  });
  const data = await res.json();
  if (data.error) return alert(data.error);
  currentBucket = data.name;
  currentFolder = '';
  loadBuckets();
};

// Hapus Bucket
document.getElementById('btnDeleteBucket').onclick = async () => {
  if (!currentBucket) return;
  if (!confirm(`Yakin ingin menghapus bucket "${currentBucket}" beserta seluruh isinya?`)) return;
  await fetch(`/api/buckets/${currentBucket}`, { method: 'DELETE' });
  currentBucket = '';
  currentFolder = '';
  loadBuckets();
};

// Folder Baru
document.getElementById('btnNewFolder').onclick = async () => {
  const name = prompt('Masukkan nama folder baru:');
  if (!name) return;
  await fetch('/api/folders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bucket: currentBucket, folder: currentFolder, name })
  });
  loadItems();
};

// Upload File (Tombol & Drag-Drop)
const fileInput = document.getElementById('fileInput');
document.getElementById('btnUpload').onclick = () => fileInput.click();
fileInput.onchange = () => uploadFiles(fileInput.files);

const dropZone = document.getElementById('dropZone');
dropZone.ondragover = (e) => { e.preventDefault(); dropZone.classList.add('dragover'); };
dropZone.ondragleave = () => dropZone.classList.remove('dragover');
dropZone.ondrop = (e) => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  uploadFiles(e.dataTransfer.files);
};

async function uploadFiles(files) {
  if (!files.length) return;
  const formData = new FormData();
  formData.append('bucket', currentBucket);
  formData.append('folder', currentFolder);
  for (const f of files) formData.append('files', f);

  await fetch('/api/upload', { method: 'POST', body: formData });
  fileInput.value = '';
  loadBuckets();
}

// Hapus File / Folder
window.deleteItem = async (itemPath) => {
  if (!confirm(`Hapus "${itemPath}"?`)) return;
  await fetch('/api/items', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bucket: currentBucket, itemPath })
  });
  loadBuckets();
};

// Pencarian Real-Time
document.getElementById('searchInput').oninput = async (e) => {
  const q = e.target.value.trim();
  if (!q) return loadItems();
  const res = await fetch(`/api/search?bucket=${currentBucket}&q=${encodeURIComponent(q)}`);
  const data = await res.json();
  if (!res.ok) return;
  renderItems(data.items);
};

loadBuckets();