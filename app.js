// TuSách — Đọc sách cùng nhau (không cần Firebase: dữ liệu + file sách lưu trên máy bằng IndexedDB/localStorage,
// đồng bộ thời gian thực trong phòng qua BroadcastChannel giữa các tab trên cùng máy).
import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.0/firebase-app.js";
import {
  getAuth,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  onAuthStateChanged,
  signOut
} from "https://www.gstatic.com/firebasejs/13.5.0/firebase-auth.js";

const firebaseConfig = {
  apiKey: "AIzaSyBtbv-xzgvzM2Hg_nLpHt7pstgUrMYviXE",
  authDomain: "t-hp-linh-github-io.firebaseapp.com",
  projectId: "t-hp-linh-github-io",
  appId: "1:676090035223:web:aec1a2902e7ef92df9b052"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);

const colors = ['#7c6cf2','#e85d75','#3fa7d6','#4caf82','#b66bc3','#d49a45','#4a90a4','#dc7b50'];
const MAX_BOOK_BYTES = 50 * 1024 * 1024;

let currentUser = null;
let currentProfile = null;
let currentRoomCode = null;
let currentRoomMeta = null;
let currentBookId = null;
let currentBook = null; // { id,title,author,type }
let replyDraft = null;
let booksIndex = []; // metadata của sách trong phòng này (localStorage)
let members = {}; // uid -> { name, bookId, bookTitle, progress, updatedAt }
let roomChannel = null;
let presenceChannel = null;
let presenceTimer = null;
let reader = null; // { type:'epub'|'pdf'|'txt', ... }
let pdfDoc = null;
let epubBook = null;
let epubRendition = null;
let readerTotalUnits = 1;
let readerCurrentUnit = 0;
let suppressProgressWrite = false;
let progressWriteTimer = null;

// ---------- DOM ----------
const $ = id => document.getElementById(id);
const authView = $('auth-view');
const lobbyView = $('lobby-view');
const roomView = $('room-view');
const authError = $('auth-error');
const roomList = $('rooms-list');
const booksList = $('books-list');
const commentsList = $('comments-list');
const membersList = $('members-list');
const readerCanvas = $('reader-canvas');
const readerPage = $('reader-page');
const readerEmpty = $('reader-empty');
const readerChapterSelect = $('reader-chapter');
const readerPaperSelect = $('reader-paper');
const readerFontSelect = $('reader-font');
const progressSlider = $('progress-slider');
const progressLabel = $('progress-label');
const commentInput = $('comment-input');
const commentReplyPreview = $('comment-reply-preview');
const commentReplyText = $('comment-reply-text');
const uploadModal = $('upload-modal');
const joinPasswordModal = $('join-password-modal');
const profileModal = $('profile-modal');

// ---------- Utils ----------
function escapeHtml(value) {
  const element = document.createElement('div');
  element.textContent = value ?? '';
  return element.innerHTML;
}

function hashColor(name) {
  let hash = 0;
  for (let index = 0; index < (name || '').length; index++) hash = (hash * 31 + name.charCodeAt(index)) >>> 0;
  return colors[hash % colors.length];
}

function toast(message) {
  const element = $('toast');
  element.textContent = message;
  element.classList.add('show');
  clearTimeout(window.toastTimer);
  window.toastTimer = setTimeout(() => element.classList.remove('show'), 2000);
}

function timeLabel(timestamp) {
  if (!timestamp) return '';
  return new Date(timestamp).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
}

function showView(view) {
  authView.hidden = view !== 'auth';
  lobbyView.hidden = view !== 'lobby';
  roomView.hidden = view !== 'room';
}

function setAuthError(message) {
  authError.textContent = message;
  authError.classList.remove('success');
}

function setAuthSuccess(message) {
  authError.textContent = message;
  authError.classList.add('success');
}

function setAuthMode(mode) {
  $('login-form').hidden = mode !== 'login';
  $('signup-form').hidden = mode !== 'signup';
  document.querySelectorAll('[data-auth-mode]').forEach(button => {
    const active = button.dataset.authMode === mode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
  setAuthError('');
}

document.querySelectorAll('[data-auth-mode]').forEach(button => {
  button.addEventListener('click', () => setAuthMode(button.dataset.authMode));
});

$('forgot-password-button').onclick = async () => {
  const emailInput = $('login-email');
  const email = emailInput.value.trim();
  if (!email || !emailInput.validity.valid) {
    setAuthError('Vui lòng nhập email hợp lệ để đặt lại mật khẩu.');
    emailInput.focus();
    return;
  }
  try {
    await sendPasswordResetEmail(auth, email);
    setAuthSuccess('Nếu email này đã đăng ký, hướng dẫn đặt lại mật khẩu sẽ được gửi đến hộp thư.');
  } catch (error) {
    setAuthError('Không thể gửi email đặt lại mật khẩu. Vui lòng thử lại.');
  }
};

$('login-form').onsubmit = async event => {
  event.preventDefault();
  try {
    await signInWithEmailAndPassword(auth, $('login-email').value.trim(), $('login-password').value);
  } catch (error) {
    setAuthError(authMessage(error));
  }
};

$('signup-form').onsubmit = async event => {
  event.preventDefault();
  const displayName = $('signup-name').value.trim();
  if (!displayName) return setAuthError('Vui lòng nhập tên hiển thị.');
  try {
    const credential = await createUserWithEmailAndPassword(auth, $('signup-email').value.trim(), $('signup-password').value);
    localStorage.setItem(`tusach-profile:${credential.user.uid}`, JSON.stringify({
      displayName,
      createdAt: Date.now()
    }));
  } catch (error) {
    setAuthError(authMessage(error));
  }
};

function authMessage(error) {
  const messages = {
    'auth/email-already-in-use': 'Email này đã được đăng ký.',
    'auth/invalid-email': 'Email không hợp lệ.',
    'auth/invalid-credential': 'Email hoặc mật khẩu không đúng.',
    'auth/weak-password': 'Mật khẩu phải có ít nhất 6 ký tự.',
    'auth/operation-not-allowed': 'Chưa bật Email/Password trong Firebase Auth.',
    'auth/configuration-not-found': 'Chưa bật Email/Password trong Firebase Auth.'
  };
  return messages[error.code] || `Không thể đăng nhập (${error.code || 'unknown'}).`;
}

function getProfile(uid) {
  try {
    return JSON.parse(localStorage.getItem(`tusach-profile:${uid}`)) || null;
  } catch (error) {
    return null;
  }
}

onAuthStateChanged(auth, user => {
  currentUser = user;
  if (!user) {
    currentProfile = null;
    leaveRoomInternal();
    showView('auth');
    return;
  }
  currentProfile = getProfile(user.uid) || { displayName: user.email?.split('@')[0] || 'Bạn đọc' };
  if (!$('profile-display-name').value) $('profile-display-name').value = currentProfile.displayName || '';
  if (currentRoomCode) enterRoomInternal(currentRoomCode);
  else showLobby();
});

$('lobby-logout').onclick = () => signOut(auth);
$('room-logout').onclick = () => signOut(auth);

// ---------- Profile ----------
$('profile-button').onclick = () => {
  $('profile-display-name').value = currentProfile?.displayName || '';
  profileModal.hidden = false;
  $('profile-display-name').focus();
};
$('profile-close').onclick = () => { profileModal.hidden = true; };
$('profile-cancel').onclick = () => { profileModal.hidden = true; };
profileModal.onclick = event => { if (event.target === profileModal) profileModal.hidden = true; };

$('profile-form').onsubmit = event => {
  event.preventDefault();
  if (!currentUser) return;
  const displayName = $('profile-display-name').value.trim();
  if (!displayName) return toast('Hãy nhập tên hiển thị.');
  currentProfile = { ...currentProfile, displayName };
  localStorage.setItem(`tusach-profile:${currentUser.uid}`, JSON.stringify(currentProfile));
  publishPresence();
  renderMembers();
  profileModal.hidden = true;
  toast('Đã lưu thông tin tài khoản.');
};

// ---------- Rooms (localStorage) ----------
function loadRoomsIndex() {
  try {
    return JSON.parse(localStorage.getItem('tusach-rooms')) || [];
  } catch (error) {
    return [];
  }
}

function saveRoomsIndex(rooms) {
  localStorage.setItem('tusach-rooms', JSON.stringify(rooms));
}

function loadRoomMeta(code) {
  try {
    return JSON.parse(localStorage.getItem(`tusach-room:${code}:meta`)) || null;
  } catch (error) {
    return null;
  }
}

function saveRoomMeta(code, meta) {
  localStorage.setItem(`tusach-room:${code}:meta`, JSON.stringify(meta));
}

function loadRoomBooks(code) {
  try {
    return JSON.parse(localStorage.getItem(`tusach-room:${code}:books`)) || [];
  } catch (error) {
    return [];
  }
}

function saveRoomBooks(code, books) {
  localStorage.setItem(`tusach-room:${code}:books`, JSON.stringify(books));
}

function loadRoomComments(code) {
  try {
    return JSON.parse(localStorage.getItem(`tusach-room:${code}:comments`)) || [];
  } catch (error) {
    return [];
  }
}

function saveRoomComments(code, comments) {
  localStorage.setItem(`tusach-room:${code}:comments`, JSON.stringify(comments.slice(-300)));
}

function loadRoomProgress(code) {
  try {
    return JSON.parse(localStorage.getItem(`tusach-room:${code}:progress`)) || {};
  } catch (error) {
    return {};
  }
}

function saveRoomProgress(code, progress) {
  localStorage.setItem(`tusach-room:${code}:progress`, JSON.stringify(progress));
}

function loadRoomMembers(code) {
  try {
    return JSON.parse(localStorage.getItem(`tusach-room:${code}:members`)) || {};
  } catch (error) {
    return {};
  }
}

function saveRoomMembers(code, storedMembers) {
  localStorage.setItem(`tusach-room:${code}:members`, JSON.stringify(storedMembers));
}

function showLobby() {
  showView('lobby');
  renderRooms();
  const code = new URLSearchParams(location.search).get('room');
  if (code) openJoinRoom(code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8));
}

function renderRooms() {
  const visited = loadRoomsIndex().sort((a, b) => (b.lastVisited || 0) - (a.lastVisited || 0));
  if (!visited.length) {
    roomList.innerHTML = '<div class="empty-list">Bạn chưa truy cập phòng nào.</div>';
    return;
  }
  roomList.innerHTML = '';
  visited.forEach(({ code }) => {
    const meta = loadRoomMeta(code);
    if (!meta) return;
    const item = document.createElement('button');
    item.className = 'room-item';
    item.innerHTML = `<div><b>${escapeHtml(meta.name)}</b><span>${meta.passwordHash ? '🔒 ' : ''}Mã ${escapeHtml(code)}</span></div><span>Vào →</span>`;
    item.onclick = () => openJoinRoom(code);
    roomList.appendChild(item);
  });
}

$('create-room-form').onsubmit = async event => {
  event.preventDefault();
  const name = $('create-room-name').value.trim();
  const password = $('create-room-password').value;
  if (!name) return toast('Vui lòng đặt tên phòng.');
  let code = '';
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = Math.random().toString(36).slice(2, 8).toUpperCase();
    if (!loadRoomMeta(candidate)) {
      code = candidate;
      break;
    }
  }
  if (!code) return toast('Không tạo được mã phòng.');
  saveRoomMeta(code, {
    name,
    passwordHash: password ? await hashPassword(password) : null,
    creatorUid: currentUser.uid,
    creatorName: currentProfile.displayName,
    createdAt: Date.now()
  });
  saveRoomBooks(code, []);
  saveRoomComments(code, []);
  markRoomJoined(code);
  enterRoom(code);
};

$('join-room-form').onsubmit = event => {
  event.preventDefault();
  const code = $('join-room-code').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (code) openJoinRoom(code);
};

async function openJoinRoom(code) {
  const meta = loadRoomMeta(code);
  if (!meta) return toast('Không tìm thấy phòng này. (Phòng chỉ tồn tại trên máy đã tạo nó.)');
  if (meta.passwordHash) {
    const visited = loadRoomsIndex().some(room => room.code === code);
    if (!visited) {
      joinPasswordModal.hidden = false;
      joinPasswordModal.dataset.code = code;
      $('join-password').value = '';
      $('join-password').focus();
      return;
    }
  }
  markRoomJoined(code);
  enterRoom(code);
}

$('join-password-form').onsubmit = async event => {
  event.preventDefault();
  const code = joinPasswordModal.dataset.code;
  const meta = loadRoomMeta(code);
  if (!meta || meta.passwordHash !== await hashPassword($('join-password').value)) {
    return toast('Mật khẩu phòng không đúng.');
  }
  joinPasswordModal.hidden = true;
  markRoomJoined(code);
  enterRoom(code);
};

$('join-password-cancel').onclick = () => { joinPasswordModal.hidden = true; };

function markRoomJoined(code) {
  const rooms = loadRoomsIndex().filter(room => room.code !== code);
  rooms.push({ code, lastVisited: Date.now() });
  saveRoomsIndex(rooms);
}

async function hashPassword(password) {
  const bytes = new TextEncoder().encode(password);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function canManageCurrentRoom() {
  return currentRoomMeta?.creatorUid === currentUser?.uid;
}

// ---------- Room lifecycle ----------
function enterRoom(code) {
  leaveRoomInternal();
  currentRoomCode = code;
  currentRoomMeta = loadRoomMeta(code);
  if (!currentRoomMeta) {
    toast('Phòng không còn tồn tại.');
    showLobby();
    return;
  }
  booksIndex = loadRoomBooks(code);
  currentBookId = null;
  currentBook = null;
  $('room-name').textContent = currentRoomMeta.name;
  $('room-code-chip').textContent = `Mã ${code}`;
  $('delete-room-button').hidden = !canManageCurrentRoom();
  history.replaceState({}, '', location.pathname + '?room=' + code);
  showView('room');
  setupChannels(code);
  members = loadRoomMembers(code);
  renderBooks();
  renderComments();
  renderMembers();
  openBook(null);
  publishPresence();
  presenceTimer = setInterval(publishPresence, 15000);
}

function leaveRoomInternal() {
  if (roomChannel) {
    roomChannel.close();
    roomChannel = null;
  }
  if (presenceChannel) {
    presenceChannel.close();
    presenceChannel = null;
  }
  clearInterval(presenceTimer);
  presenceTimer = null;
  currentRoomCode = null;
  currentRoomMeta = null;
  members = {};
}

$('room-brand').onclick = () => {
  leaveRoomInternal();
  history.replaceState({}, '', location.pathname);
  showLobby();
};
$('room-brand').onkeydown = event => {
  if (event.key === 'Enter' || event.key === ' ') $('room-brand').onclick();
};

$('delete-room-button').onclick = async () => {
  if (!canManageCurrentRoom()) return toast('Bạn không có quyền xoá phòng này.');
  if (!confirm('Xoá phòng này? Sách và bình luận của phòng cũng sẽ bị xoá khỏi máy này.')) return;
  const code = currentRoomCode;
  localStorage.removeItem(`tusach-room:${code}:meta`);
  localStorage.removeItem(`tusach-room:${code}:books`);
  localStorage.removeItem(`tusach-room:${code}:comments`);
  localStorage.removeItem(`tusach-room:${code}:progress`);
  localStorage.removeItem(`tusach-room:${code}:members`);
  const books = loadRoomBooks(code);
  for (const book of books) await deleteBookBlob(book.id);
  saveRoomsIndex(loadRoomsIndex().filter(room => room.code !== code));
  leaveRoomInternal();
  history.replaceState({}, '', location.pathname);
  showLobby();
  toast('Đã xoá phòng.');
};

$('copy-room').onclick = async () => {
  const url = new URL(location.href);
  url.searchParams.set('room', currentRoomCode);
  try {
    await navigator.clipboard.writeText(url.href);
    toast('Đã sao chép liên kết phòng');
  } catch (error) {
    toast(url.href);
  }
};

// ---------- Realtime sync (BroadcastChannel giữa các tab cùng máy) ----------
function setupChannels(code) {
  if (!('BroadcastChannel' in window)) return;
  roomChannel = new BroadcastChannel(`tusach-room:${code}`);
  roomChannel.onmessage = event => {
    const message = event.data || {};
    if (message.kind === 'books') {
      booksIndex = loadRoomBooks(code);
      renderBooks();
    } else if (message.kind === 'comments') {
      renderComments();
    } else if (message.kind === 'presence') {
      members[message.uid] = message.member;
      renderMembers();
    } else if (message.kind === 'leave') {
      delete members[message.uid];
      renderMembers();
    } else if (message.kind === 'book-open') {
      if (message.uid !== currentUser.uid && message.bookId !== currentBookId) {
        openBook(message.bookId, { fromRemote: true });
      }
    } else if (message.kind === 'progress') {
      if (message.uid !== currentUser.uid) {
        members[message.uid] = { ...(members[message.uid] || {}), ...message.member };
        renderMembers();
      }
    }
  };
  presenceChannel = new BroadcastChannel(`tusach-presence:${code}`);
  presenceChannel.onmessage = event => {
    const message = event.data || {};
    if (message.kind === 'ping' && message.uid !== currentUser.uid) {
      publishPresence();
    }
  };
  presenceChannel.postMessage({ kind: 'ping', uid: currentUser.uid });
}

function publishPresence() {
  if (!roomChannel || !currentUser || !currentRoomCode) return;
  const member = {
    name: currentProfile.displayName,
    bookId: currentBookId,
    bookTitle: currentBook?.title || '',
    progress: readerCurrentUnit > 0 ? Math.round((readerCurrentUnit / readerTotalUnits) * 100) : 0,
    updatedAt: Date.now()
  };
  members[currentUser.uid] = member;
  const storedMembers = loadRoomMembers(currentRoomCode);
  storedMembers[currentUser.uid] = member;
  saveRoomMembers(currentRoomCode, storedMembers);
  roomChannel.postMessage({ kind: 'presence', uid: currentUser.uid, member });
  renderMembers();
}

// ---------- Books storage (IndexedDB) ----------
function openBookStore() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('tusach-books', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('books');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveBookBlob(id, blob) {
  const database = await openBookStore();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('books', 'readwrite');
    transaction.objectStore('books').put(blob, id);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}

async function getBookBlob(id) {
  const database = await openBookStore();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('books', 'readonly');
    const request = transaction.objectStore('books').get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}

async function deleteBookBlob(id) {
  const database = await openBookStore();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction('books', 'readwrite');
    transaction.objectStore('books').delete(id);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}

// ---------- Books UI ----------
function renderBooks() {
  if (!booksIndex.length) {
    booksList.innerHTML = '<div class="empty-list">Chưa có sách nào trong phòng.</div>';
    return;
  }
  const progress = loadRoomProgress(currentRoomCode);
  booksList.innerHTML = '';
  booksIndex.forEach(book => {
    const own = progress[currentUser.uid]?.[book.id];
    const percent = own && own.total > 0 ? Math.round((own.unit / Math.max(1, own.total)) * 100) : 0;
    const item = document.createElement('div');
    item.className = 'book-item' + (book.id === currentBookId ? ' active' : '');
    item.innerHTML = `
      <div class="book-cover">${book.cover ? `<img src="${book.cover}" alt="">` : escapeHtml((book.title || 'S')[0].toUpperCase())}</div>
      <div class="book-meta">
        <div class="book-title">${escapeHtml(book.title)}</div>
        <div class="book-sub">${escapeHtml(book.author || '')}${book.author ? ' · ' : ''}${book.type.toUpperCase()} · ${formatBytes(book.size)}</div>
        <div class="book-progressbar"><i style="width:${percent}%"></i></div>
      </div>
      <div class="book-actions">
        <button class="book-action-btn book-open" title="Đọc sách" aria-label="Đọc sách">📖</button>
        <button class="book-action-btn book-delete" title="Xoá sách" aria-label="Xoá sách">🗑</button>
      </div>`;
    item.querySelector('.book-open').onclick = () => openBook(book.id);
    item.querySelector('.book-delete').onclick = () => deleteBook(book.id);
    item.querySelector('.book-meta').onclick = () => openBook(book.id);
    booksList.appendChild(item);
  });
}

function formatBytes(bytes) {
  if (!bytes) return '';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function deleteBook(bookId) {
  const book = booksIndex.find(item => item.id === bookId);
  if (!book) return;
  if (!confirm(`Xoá sách "${book.title}" khỏi phòng?`)) return;
  await deleteBookBlob(bookId);
  booksIndex = booksIndex.filter(item => item.id !== bookId);
  saveRoomBooks(currentRoomCode, booksIndex);
  if (currentBookId === bookId) openBook(null);
  renderBooks();
  roomChannel?.postMessage({ kind: 'books' });
  toast('Đã xoá sách.');
}

// ---------- Upload ----------
$('upload-book-btn').onclick = () => {
  $('book-title').value = '';
  $('book-author').value = '';
  $('book-file').value = '';
  $('drop-zone-hint').textContent = 'hoặc bấm để chọn file — EPUB / PDF / TXT';
  uploadModal.hidden = false;
};
$('empty-upload-btn').onclick = () => $('upload-book-btn').onclick();

const dropZone = $('drop-zone');
const bookFileInput = $('book-file');
dropZone.onclick = () => bookFileInput.click();
let pendingFile = null;

dropZone.ondragover = event => {
  event.preventDefault();
  dropZone.classList.add('dragover');
};
dropZone.ondragleave = () => dropZone.classList.remove('dragover');
dropZone.ondrop = event => {
  event.preventDefault();
  dropZone.classList.remove('dragover');
  if (event.dataTransfer.files?.length) handleFileSelected(event.dataTransfer.files[0]);
};
bookFileInput.onchange = () => {
  if (bookFileInput.files?.length) handleFileSelected(bookFileInput.files[0]);
};

function handleFileSelected(file) {
  const extension = (file.name.split('.').pop() || '').toLowerCase();
  if (!['epub', 'pdf', 'txt'].includes(extension)) {
    return toast('Chỉ hỗ trợ file EPUB, PDF hoặc TXT.');
  }
  if (file.size > MAX_BOOK_BYTES) return toast('File quá lớn (tối đa 50 MB).');
  pendingFile = file;
  $('drop-zone-hint').textContent = `Đã chọn: ${file.name} (${formatBytes(file.size)})`;
  if (!$('book-title').value) $('book-title').value = file.name.replace(/\.(epub|pdf|txt)$/i, '');
}

$('upload-close').onclick = () => { uploadModal.hidden = true; };
$('upload-cancel').onclick = () => { uploadModal.hidden = true; };
uploadModal.onclick = event => { if (event.target === uploadModal) uploadModal.hidden = true; };

$('upload-form').onsubmit = async event => {
  event.preventDefault();
  if (!pendingFile) return toast('Hãy chọn file sách trước.');
  const title = $('book-title').value.trim();
  if (!title) return toast('Vui lòng nhập tên sách.');
  const extension = (pendingFile.name.split('.').pop() || '').toLowerCase();
  const bookId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const submitButton = $('upload-form').querySelector('button[type="submit"]');
  submitButton.disabled = true;
  try {
    await saveBookBlob(bookId, pendingFile);
    booksIndex.push({
      id: bookId,
      title,
      author: $('book-author').value.trim(),
      type: extension,
      size: pendingFile.size,
      addedBy: currentUser.uid,
      addedAt: Date.now()
    });
    saveRoomBooks(currentRoomCode, booksIndex);
    renderBooks();
    roomChannel?.postMessage({ kind: 'books' });
    uploadModal.hidden = true;
    pendingFile = null;
    toast('Đã thêm sách vào phòng.');
    openBook(bookId);
  } catch (error) {
    console.error(error);
    toast('Không thể lưu sách. Thử lại nhé.');
  } finally {
    submitButton.disabled = false;
  }
};

// ---------- Reader ----------
async function openBook(bookId, options = {}) {
  closeReader();
  currentBookId = bookId;
  currentBook = bookId ? booksIndex.find(item => item.id === bookId) || null : null;
  readerEmpty.hidden = !!currentBook;
  readerChapterSelect.innerHTML = '';
  readerChapterSelect.hidden = !currentBook;
  readerTotalUnits = 1;
  readerCurrentUnit = 0;
  updateProgressUI(0);
  if (!currentBook) {
    readerPage.innerHTML = '';
    publishPresence();
    return;
  }
  readerPage.innerHTML = '<p style="color:var(--muted)">Đang mở sách…</p>';
  try {
    const blob = await getBookBlob(currentBook.id);
    if (!blob) throw new Error('missing blob');
    const buffer = await blob.arrayBuffer();
    if (currentBook.type === 'epub') await openEpub(buffer);
    else if (currentBook.type === 'pdf') await openPdf(buffer);
    else await openTxt(buffer);
    restoreProgress();
    if (!options.fromRemote) {
      roomChannel?.postMessage({ kind: 'book-open', uid: currentUser.uid, bookId });
    }
    publishPresence();
  } catch (error) {
    console.error(error);
    readerPage.innerHTML = '<p style="color:var(--danger)">Không mở được sách này. File có thể đã bị xoá khỏi trình duyệt.</p>';
  }
}

function closeReader() {
  if (epubRendition) {
    try { epubRendition.destroy(); } catch (error) {}
    epubRendition = null;
  }
  if (epubBook) {
    try { epubBook.destroy(); } catch (error) {}
    epubBook = null;
  }
  if (pdfDoc) {
    try { pdfDoc.destroy(); } catch (error) {}
    pdfDoc = null;
  }
  reader = null;
}

async function openEpub(buffer) {
  epubBook = ePub(buffer);
  const navigation = await epubBook.loaded.navigation;
  const chapters = navigation.toc || [];
  readerChapterSelect.innerHTML = chapters.length
    ? chapters.map((chapter, index) => `<option value="${index}">${escapeHtml(chapter.label.trim().slice(0, 60) || `Chương ${index + 1}`)}</option>`).join('')
    : '<option value="0">Đầu sách</option>';
  reader = { type: 'epub', chapters };
  readerTotalUnits = Math.max(1, chapters.length || 1);
  readerPage.innerHTML = '';
  const holder = document.createElement('div');
  holder.style.height = '100%';
  readerPage.appendChild(holder);
  epubRendition = epubBook.renderTo(holder, {
    width: '100%',
    height: '100%',
    flow: 'scrolled',
    spread: 'none'
  });
  applyReaderPaper(readerPaperSelect.value, false);
  applyReaderFont(readerFontSelect.value, false);
  await epubRendition.display(chapters.length ? chapters[0].href : undefined);
  epubRendition.on('relocated', location => {
    if (!reader) return;
    const index = chapters.findIndex(chapter => chapter.href === location.start.href);
    readerCurrentUnit = index >= 0 ? index : readerCurrentUnit;
    if (readerChapterSelect.value !== String(readerCurrentUnit)) {
      readerChapterSelect.value = String(readerCurrentUnit);
    }
    updateProgressUI(readerCurrentUnit / readerTotalUnits);
    scheduleProgressWrite();
  });
  readerChapterSelect.onchange = async () => {
    const chapter = chapters[Number(readerChapterSelect.value)];
    if (chapter) await epubRendition.display(chapter.href);
  };
}

async function openPdf(buffer) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  pdfDoc = await pdfjsLib.getDocument({ data: buffer }).promise;
  reader = { type: 'pdf' };
  readerTotalUnits = pdfDoc.numPages;
  readerChapterSelect.innerHTML = Array.from({ length: pdfDoc.numPages }, (_, index) =>
    `<option value="${index + 1}">Trang ${index + 1}</option>`).join('');
  readerPage.innerHTML = '';
  await renderPdfPage(1);
  readerChapterSelect.onchange = () => renderPdfPage(Number(readerChapterSelect.value));
}

async function renderPdfPage(pageNumber) {
  if (!pdfDoc) return;
  const page = await pdfDoc.getPage(Math.min(Math.max(1, pageNumber), pdfDoc.numPages));
  readerCurrentUnit = page.pageNumber;
  readerChapterSelect.value = String(page.pageNumber);
  const scale = 1.6;
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.className = 'pdf-page';
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  readerPage.replaceChildren(canvas);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  updateProgressUI((page.pageNumber - 1) / Math.max(1, readerTotalUnits - 1));
  scheduleProgressWrite();
}

async function openTxt(buffer) {
  const text = new TextDecoder('utf-8').decode(buffer);
  const paragraphs = text.split(/\r?\n\s*\r?\n/).map(part => part.trim()).filter(Boolean);
  const chapterSize = 40;
  const chapters = [];
  for (let index = 0; index < paragraphs.length; index += chapterSize) {
    chapters.push(paragraphs.slice(index, index + chapterSize));
  }
  if (!chapters.length) chapters.push(['(File trống)']);
  reader = { type: 'txt', chapters };
  readerTotalUnits = chapters.length;
  readerChapterSelect.innerHTML = chapters.map((_, index) => `<option value="${index}">Đoạn ${index + 1}</option>`).join('');
  readerChapterSelect.onchange = () => renderTxtChapter(Number(readerChapterSelect.value));
  renderTxtChapter(0);
}

function renderTxtChapter(index) {
  if (!reader || reader.type !== 'txt') return;
  const chapter = reader.chapters[Math.min(Math.max(0, index), reader.chapters.length - 1)];
  readerCurrentUnit = index;
  readerPage.innerHTML = chapter.map(paragraph => `<p>${escapeHtml(paragraph)}</p>`).join('');
  updateProgressUI(index / Math.max(1, readerTotalUnits - 1));
  scheduleProgressWrite();
}

function applyReaderPaper(paper, save = true) {
  const selected = ['paper', 'white', 'black'].includes(paper) ? paper : 'paper';
  readerCanvas.dataset.paper = selected;
  readerPaperSelect.value = selected;
  if (save) localStorage.setItem('tusach-paper', selected);
}

readerPaperSelect.onchange = () => applyReaderPaper(readerPaperSelect.value);

function applyReaderFont(size, save = true) {
  const selected = ['16', '18', '20', '22', '24'].includes(size) ? size : '18';
  readerPage.style.fontSize = `${selected}px`;
  readerFontSelect.value = selected;
  if (save) localStorage.setItem('tusach-font-size', selected);
}

readerFontSelect.onchange = () => applyReaderFont(readerFontSelect.value);

$('reader-prev').onclick = () => stepReader(-1);
$('reader-next').onclick = () => stepReader(1);

function stepReader(direction) {
  if (!reader) return;
  if (reader.type === 'epub' && epubRendition) {
    direction < 0 ? epubRendition.prev() : epubRendition.next();
  } else if (reader.type === 'pdf') {
    renderPdfPage(readerCurrentUnit + direction);
  } else if (reader.type === 'txt') {
    renderTxtChapter(readerCurrentUnit + direction);
  }
}

document.addEventListener('keydown', event => {
  if (roomView.hidden || !reader) return;
  if (event.target.matches('input,textarea,select')) return;
  if (event.key === 'ArrowLeft') stepReader(-1);
  else if (event.key === 'ArrowRight') stepReader(1);
});

$('reader-fullscreen').onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await readerCanvas.requestFullscreen();
  } catch (error) {
    toast('Trình duyệt không hỗ trợ toàn màn hình.');
  }
};

progressSlider.addEventListener('input', () => {
  const ratio = Number(progressSlider.value) / 1000;
  updateProgressUI(ratio, false);
});

progressSlider.addEventListener('change', () => {
  const ratio = Number(progressSlider.value) / 1000;
  if (!reader) return;
  if (reader.type === 'epub' && reader.chapters?.length) {
    const chapter = reader.chapters[Math.min(reader.chapters.length - 1, Math.floor(ratio * reader.chapters.length))];
    epubRendition?.display(chapter.href);
  } else if (reader.type === 'pdf') {
    renderPdfPage(Math.max(1, Math.round(ratio * (readerTotalUnits - 1)) + 1));
  } else if (reader.type === 'txt') {
    renderTxtChapter(Math.round(ratio * (readerTotalUnits - 1)));
  }
});

function updateProgressUI(ratio, fromSlider = true) {
  const percent = Math.round(Math.max(0, Math.min(1, ratio)) * 100);
  progressLabel.textContent = `${percent}%`;
  if (fromSlider) progressSlider.value = String(Math.round(Math.max(0, Math.min(1, ratio)) * 1000));
}

function scheduleProgressWrite() {
  clearTimeout(progressWriteTimer);
  progressWriteTimer = setTimeout(saveOwnProgress, 800);
}

function saveOwnProgress() {
  if (!currentRoomCode || !currentBookId || !currentUser) return;
  const progress = loadRoomProgress(currentRoomCode);
  progress[currentUser.uid] = progress[currentUser.uid] || {};
  progress[currentUser.uid][currentBookId] = {
    unit: readerCurrentUnit,
    total: readerTotalUnits,
    updatedAt: Date.now()
  };
  saveRoomProgress(currentRoomCode, progress);
  publishPresence();
  renderBooks();
}

function restoreProgress() {
  if (!currentRoomCode || !currentBookId || !currentUser) return;
  const saved = loadRoomProgress(currentRoomCode)[currentUser.uid]?.[currentBookId];
  if (!saved || !reader) return;
  const ratio = saved.total > 1 ? saved.unit / (saved.total - 1) : 0;
  if (reader.type === 'epub' && reader.chapters?.length) {
    const chapter = reader.chapters[Math.min(reader.chapters.length - 1, Math.round(ratio * (reader.chapters.length - 1)))];
    epubRendition?.display(chapter.href);
  } else if (reader.type === 'pdf') {
    renderPdfPage(Math.min(readerTotalUnits, Math.max(1, saved.unit)));
  } else if (reader.type === 'txt') {
    renderTxtChapter(Math.min(readerTotalUnits - 1, Math.max(0, saved.unit)));
  }
}

$('sync-progress-btn').onclick = () => {
  if (!currentRoomCode || !currentBookId) return toast('Hãy mở một cuốn sách trước.');
  const entries = Object.entries(loadRoomProgress(currentRoomCode))
    .map(([uid, books]) => ({ uid, saved: books[currentBookId] }))
    .filter(entry => entry.saved && entry.uid !== currentUser.uid)
    .sort((a, b) => (b.saved.updatedAt || 0) - (a.saved.updatedAt || 0));
  if (!entries.length) return toast('Chưa ai đọc cuốn sách này.');
  const latest = entries[0].saved;
  if (reader?.type === 'epub' && reader.chapters?.length) {
    const ratio = latest.total > 1 ? latest.unit / (latest.total - 1) : 0;
    const chapter = reader.chapters[Math.min(reader.chapters.length - 1, Math.round(ratio * (reader.chapters.length - 1)))];
    epubRendition?.display(chapter.href);
  } else if (reader?.type === 'pdf') {
    renderPdfPage(Math.min(readerTotalUnits, Math.max(1, latest.unit)));
  } else if (reader?.type === 'txt') {
    renderTxtChapter(Math.min(readerTotalUnits - 1, Math.max(0, latest.unit)));
  }
  toast('Đã nhảy tới vị trí đọc mới nhất.');
};

// ---------- Comments ----------
function renderComments() {
  const comments = loadRoomComments(currentRoomCode);
  if (!comments.length) {
    commentsList.innerHTML = '<div class="comment-empty">Chưa có bình luận nào.</div>';
    return;
  }
  commentsList.innerHTML = '';
  comments.forEach(comment => {
    const row = document.createElement('div');
    row.className = 'comment' + (comment.uid === currentUser.uid ? ' own' : '');
    const quote = comment.replyTo
      ? `<div class="comment-quote"><b>${escapeHtml(comment.replyTo.name)}</b>: ${escapeHtml(comment.replyTo.text)}</div>`
      : '';
    const chapter = comment.chapter ? `<div class="comment-chapter">📍 ${escapeHtml(comment.chapter)}</div>` : '';
    row.innerHTML = `
      <div class="avatar" style="background:${hashColor(comment.name)}">${escapeHtml((comment.name || 'B')[0].toUpperCase())}</div>
      <div>
        <div class="comment-head"><span class="comment-name">${escapeHtml(comment.name)}</span><span class="comment-time">${escapeHtml(timeLabel(comment.createdAt))}</span></div>
        ${quote}
        <div class="comment-text">${escapeHtml(comment.text)}</div>
        ${chapter}
        <div class="book-actions" style="margin-top:4px"><button class="book-action-btn comment-reply" title="Trả lời">❞</button></div>
      </div>`;
    row.querySelector('.comment-reply').onclick = () => {
      replyDraft = { name: comment.name, text: comment.text };
      commentReplyText.textContent = `Trả lời ${comment.name}: ${comment.text.slice(0, 60)}`;
      commentReplyPreview.hidden = false;
      commentInput.focus();
    };
    commentsList.appendChild(row);
  });
  commentsList.scrollTop = commentsList.scrollHeight;
}

function currentChapterLabel() {
  if (!reader) return '';
  if (reader.type === 'epub') return readerChapterSelect.selectedOptions[0]?.textContent || '';
  if (reader.type === 'pdf') return `Trang ${readerCurrentUnit}`;
  if (reader.type === 'txt') return `Đoạn ${readerCurrentUnit + 1}`;
  return '';
}

function sendComment() {
  const text = commentInput.value.trim();
  if (!text || !currentRoomCode) return;
  const comments = loadRoomComments(currentRoomCode);
  comments.push({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    uid: currentUser.uid,
    name: currentProfile.displayName,
    text,
    bookId: currentBookId,
    bookTitle: currentBook?.title || '',
    chapter: currentChapterLabel(),
    replyTo: replyDraft,
    createdAt: Date.now()
  });
  saveRoomComments(currentRoomCode, comments);
  commentInput.value = '';
  replyDraft = null;
  commentReplyPreview.hidden = true;
  renderComments();
  roomChannel?.postMessage({ kind: 'comments' });
}

$('comment-send').onclick = sendComment;
commentInput.addEventListener('keydown', event => {
  if (event.key === 'Enter') sendComment();
});
$('comment-reply-close').onclick = () => {
  replyDraft = null;
  commentReplyPreview.hidden = true;
};

// ---------- Members ----------
function renderMembers() {
  if (!currentRoomCode) return;
  const progress = loadRoomProgress(currentRoomCode);
  const online = { ...members };
  if (currentUser) online[currentUser.uid] = online[currentUser.uid] || {
    name: currentProfile.displayName,
    bookId: currentBookId,
    bookTitle: currentBook?.title || '',
    progress: 0
  };
  const rows = Object.entries(online).sort((a, b) => a[1].name.localeCompare(b[1].name));
  $('member-count').textContent = rows.length;
  if (!rows.length) {
    membersList.innerHTML = '<div class="empty-list">Chưa có ai trong phòng.</div>';
    return;
  }
  membersList.innerHTML = '';
  rows.forEach(([uid, member]) => {
    const bookProgress = progress[uid]?.[member.bookId];
    const percent = bookProgress && bookProgress.total > 0
      ? Math.round((bookProgress.unit / Math.max(1, bookProgress.total)) * 100)
      : (member.progress || 0);
    const row = document.createElement('div');
    row.className = 'member-row';
    row.innerHTML = `
      <div class="avatar" style="background:${hashColor(member.name)}">${escapeHtml((member.name || 'B')[0].toUpperCase())}</div>
      <div class="member-info">
        <div class="member-name">${escapeHtml(member.name)}${uid === currentUser.uid ? ' (bạn)' : ''}</div>
        <div class="member-book">${member.bookTitle ? `Đang đọc: ${escapeHtml(member.bookTitle)}` : 'Chưa mở sách'}</div>
        <div class="member-progressbar"><i style="width:${Math.min(100, percent)}%"></i></div>
      </div>
      <div class="member-progress"><b>${Math.min(100, percent)}%</b><span>${member.bookTitle ? 'tiến độ' : ''}</span></div>`;
    membersList.appendChild(row);
  });
}

// ---------- Sidebar tabs ----------
document.querySelectorAll('[data-sidebar-tab]').forEach(button => {
  button.onclick = () => {
    document.querySelectorAll('[data-sidebar-tab]').forEach(tab => tab.classList.toggle('active', tab === button));
    $('books-panel').hidden = button.dataset.sidebarTab !== 'books';
    $('comments-panel').hidden = button.dataset.sidebarTab !== 'comments';
    $('members-panel').hidden = button.dataset.sidebarTab !== 'members';
  };
});

// ---------- Init ----------
applyReaderPaper(localStorage.getItem('tusach-paper') || 'paper', false);
applyReaderFont(localStorage.getItem('tusach-font-size') || '18', false);
setAuthMode('login');
window.addEventListener('beforeunload', () => {
  if (roomChannel && currentUser) roomChannel.postMessage({ kind: 'leave', uid: currentUser.uid });
});
