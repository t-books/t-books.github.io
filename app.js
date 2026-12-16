// TuSách — Đọc sách cùng nhau.
// Auth + dữ liệu dùng chung qua Firebase Realtime Database (đa thiết bị).
// File sách lưu trên RTDB dạng base64 chia chunk (≤ 10 MB) + cache IndexedDB trên máy để mở lại nhanh.
import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.0/firebase-app.js";
import {
  getAuth,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  onAuthStateChanged,
  signOut
} from "https://www.gstatic.com/firebasejs/13.5.0/firebase-auth.js";
import {
  getDatabase,
  ref,
  onValue,
  set,
  update,
  push,
  remove,
  get,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/13.5.0/firebase-database.js";

const firebaseConfig = {
  apiKey: "AIzaSyBOY4Zjdw-f9WxRMjn9JjSPsnKIr53BO2U",
  authDomain: "t-books-36c77.firebaseapp.com",
  projectId: "t-books-36c77",
  databaseURL: "https://t-books-36c77-default-rtdb.asia-southeast1.firebasedatabase.app",
  storageBucket: "t-books-36c77.firebasestorage.app",
  messagingSenderId: "118478367286",
  appId: "1:118478367286:web:cf3366ef2a9718ce13c697",
  measurementId: "G-5BF5H4BJYF"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const database = getDatabase(app);

const colors = ['#7c6cf2','#e85d75','#3fa7d6','#4caf82','#b66bc3','#d49a45','#4a90a4','#dc7b50'];
const MAX_BOOK_BYTES = 10 * 1024 * 1024; // RTDB giới hạn ~10MB mỗi node
const CHUNK_SIZE = 700 * 1024; // base64 chunk ~933KB, an toàn với giới hạn node

let currentUser = null;
let currentProfile = null;
let currentRoomCode = null;
let currentRoomMeta = null;
let currentBookId = null;
let currentBook = null; // { id,title,author,type }
let replyDraft = null;
let booksIndex = []; // metadata sách trong phòng (từ RTDB)
let members = {}; // uid -> { name, bookId, bookTitle, updatedAt }
let roomListeners = [];
let reader = null; // { type:'epub'|'pdf'|'txt', ... }
let pdfDoc = null;
let epubBook = null;
let epubRendition = null;
let readerTotalUnits = 1;
let readerCurrentUnit = 0;
let progressWriteTimer = null;
let presenceInterval = null;
let lastPresenceWrite = 0;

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
  window.toastTimer = setTimeout(() => element.classList.remove('show'), 2200);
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
    await set(ref(database, `users/${credential.user.uid}`), {
      displayName,
      createdAt: serverTimestamp()
    });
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

onAuthStateChanged(auth, user => {
  cleanupRoomListeners();
  currentUser = user;
  if (!user) {
    currentProfile = null;
    leaveRoomInternal();
    showView('auth');
    return;
  }
  const profileRef = ref(database, `users/${user.uid}`);
  roomListeners.push(onValue(profileRef, snapshot => {
    const profile = snapshot.val();
    if (!profile) {
      // Tài khoản đăng ký nhưng chưa ghi profile (hiếm) — tự tạo lại.
      set(profileRef, { displayName: user.email?.split('@')[0] || 'Bạn đọc', createdAt: serverTimestamp() });
      return;
    }
    currentProfile = profile;
    if (!$('profile-display-name').value) $('profile-display-name').value = profile.displayName || '';
    if (currentRoomCode) enterRoomInternal(currentRoomCode);
    else showLobby();
  }, error => {
    console.error(error);
    toast('Không tải được hồ sơ tài khoản.');
  }));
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

$('profile-form').onsubmit = async event => {
  event.preventDefault();
  if (!currentUser) return;
  const displayName = $('profile-display-name').value.trim();
  if (!displayName) return toast('Hãy nhập tên hiển thị.');
  try {
    await update(ref(database, `users/${currentUser.uid}`), { displayName });
    profileModal.hidden = true;
    toast('Đã lưu thông tin tài khoản.');
  } catch (error) {
    console.error(error);
    toast('Không thể lưu thông tin.');
  }
};

// ---------- Rooms (RTDB) ----------
function showLobby() {
  showView('lobby');
  renderRooms();
  const code = new URLSearchParams(location.search).get('room');
  if (code) openJoinRoom(code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8));
}

function renderRooms() {
  if (!currentUser) return;
  const historyRef = ref(database, `users/${currentUser.uid}/roomHistory`);
  onValue(historyRef, snapshot => {
    if (currentUser === null) return;
    const visited = [];
    snapshot.forEach(child => visited.push({ code: child.key, lastVisited: child.val()?.lastVisited || 0 }));
    visited.sort((a, b) => b.lastVisited - a.lastVisited);
    if (!visited.length) {
      roomList.innerHTML = '<div class="empty-list">Bạn chưa truy cập phòng nào.</div>';
      return;
    }
    roomList.innerHTML = '';
    let count = 0;
    visited.forEach(({ code }) => {
      get(ref(database, `rooms/${code}/meta`)).then(metaSnapshot => {
        const meta = metaSnapshot.val();
        if (!meta) return;
        count++;
        const item = document.createElement('button');
        item.className = 'room-item';
        item.innerHTML = `<div><b>${escapeHtml(meta.name)}</b><span>${meta.passwordHash ? '🔒 ' : ''}Mã ${escapeHtml(code)}</span></div><span>Vào →</span>`;
        item.onclick = () => openJoinRoom(code);
        roomList.appendChild(item);
      }).catch(() => {});
    });
    if (!visited.length) roomList.innerHTML = '<div class="empty-list">Bạn chưa truy cập phòng nào.</div>';
  }, error => {
    console.error(error);
    roomList.innerHTML = '<div class="empty-list">Không thể tải danh sách phòng.</div>';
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
    const exists = await get(ref(database, `rooms/${candidate}/meta`));
    if (!exists.exists()) {
      code = candidate;
      break;
    }
  }
  if (!code) return toast('Không tạo được mã phòng.');
  try {
    await set(ref(database, `rooms/${code}/meta`), {
      name,
      passwordHash: password ? await hashPassword(password) : null,
      creatorUid: currentUser.uid,
      creatorName: currentProfile.displayName,
      createdAt: serverTimestamp()
    });
    await markRoomJoined(code);
    enterRoom(code);
  } catch (error) {
    console.error(error);
    toast('Không tạo được phòng. Kiểm tra quy tắc bảo mật RTDB.');
  }
};

$('join-room-form').onsubmit = event => {
  event.preventDefault();
  const code = $('join-room-code').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (code) openJoinRoom(code);
};

async function openJoinRoom(code) {
  try {
    const snapshot = await get(ref(database, `rooms/${code}/meta`));
    if (!snapshot.exists()) return toast('Không tìm thấy phòng này.');
    const meta = snapshot.val();
    if (meta.passwordHash) {
      const history = await get(ref(database, `users/${currentUser.uid}/roomHistory/${code}`));
      if (!history.exists()) {
        joinPasswordModal.hidden = false;
        joinPasswordModal.dataset.code = code;
        $('join-password').value = '';
        $('join-password').focus();
        return;
      }
    }
    await markRoomJoined(code);
    enterRoom(code);
  } catch (error) {
    console.error(error);
    toast('Không thể mở phòng.');
  }
}

$('join-password-form').onsubmit = async event => {
  event.preventDefault();
  const code = joinPasswordModal.dataset.code;
  try {
    const snapshot = await get(ref(database, `rooms/${code}/meta/passwordHash`));
    if (snapshot.val() !== await hashPassword($('join-password').value)) {
      return toast('Mật khẩu phòng không đúng.');
    }
    joinPasswordModal.hidden = true;
    await markRoomJoined(code);
    enterRoom(code);
  } catch (error) {
    console.error(error);
    toast('Không thể tham gia phòng.');
  }
};

$('join-password-cancel').onclick = () => { joinPasswordModal.hidden = true; };

async function markRoomJoined(code) {
  await set(ref(database, `users/${currentUser.uid}/roomHistory/${code}`), { lastVisited: serverTimestamp() });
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
  currentBookId = null;
  currentBook = null;
  history.replaceState({}, '', location.pathname + '?room=' + code);
  showView('room');
  enterRoomInternal(code);
}

function enterRoomInternal(code) {
  if (currentRoomCode !== code) return;
  cleanupRoomListeners();
  const metaRef = ref(database, `rooms/${code}/meta`);
  roomListeners.push(onValue(metaRef, snapshot => {
    currentRoomMeta = snapshot.val();
    if (!currentRoomMeta) {
      toast('Phòng đã bị xoá.');
      leaveRoomInternal();
      history.replaceState({}, '', location.pathname);
      showLobby();
      return;
    }
    $('room-name').textContent = currentRoomMeta.name;
    $('room-code-chip').textContent = `Mã ${code}`;
    $('delete-room-button').hidden = !canManageCurrentRoom();
  }, error => {
    console.error(error);
    toast('Không tải được thông tin phòng.');
  }));

  roomListeners.push(onValue(ref(database, `rooms/${code}/books`), snapshot => {
    const data = snapshot.val() || {};
    booksIndex = Object.entries(data).map(([id, book]) => ({ ...book, id }))
      .sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
    renderBooks();
  }, error => {
    console.error(error);
    toast('Không tải được danh sách sách.');
  }));

  roomListeners.push(onValue(ref(database, `rooms/${code}/comments`), snapshot => {
    const data = snapshot.val() || {};
    const comments = Object.entries(data).map(([id, comment]) => ({ ...comment, id }))
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    renderComments(comments);
  }, error => {
    console.error(error);
    toast('Không tải được bình luận.');
  }));

  roomListeners.push(onValue(ref(database, `rooms/${code}/members`), snapshot => {
    members = snapshot.val() || {};
    renderMembers();
  }, error => {
    console.error(error);
  }));

  // Presence: ghi thành viên + tự xoá khi ngắt kết nối.
  const memberRef = ref(database, `rooms/${code}/members/${currentUser.uid}`);
  set(memberRef, {
    name: currentProfile.displayName,
    bookId: currentBookId || null,
    bookTitle: currentBook?.title || '',
    updatedAt: serverTimestamp()
  });
  onDisconnect(memberRef).remove();

  clearInterval(presenceInterval);
  presenceInterval = setInterval(() => {
    if (!currentRoomCode || !currentUser) return;
    update(ref(database, `rooms/${currentRoomCode}/members/${currentUser.uid}`), {
      name: currentProfile.displayName,
      bookId: currentBookId || null,
      bookTitle: currentBook?.title || '',
      updatedAt: serverTimestamp()
    }).catch(() => {});
  }, 30000);

  openBook(null);
}

function cleanupRoomListeners() {
  roomListeners.forEach(unsubscribe => unsubscribe());
  roomListeners = [];
}

function leaveRoomInternal() {
  cleanupRoomListeners();
  if (currentRoomCode && currentUser) {
    remove(ref(database, `rooms/${currentRoomCode}/members/${currentUser.uid}`)).catch(() => {});
  }
  clearInterval(presenceInterval);
  presenceInterval = null;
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
  if (!confirm('Xoá phòng này? Sách và bình luận của phòng cũng sẽ bị xoá.')) return;
  try {
    await remove(ref(database, `rooms/${currentRoomCode}`));
    leaveRoomInternal();
    history.replaceState({}, '', location.pathname);
    showLobby();
    toast('Đã xoá phòng.');
  } catch (error) {
    console.error(error);
    toast('Không thể xoá phòng.');
  }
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

// ---------- Book file storage: RTDB chunks + IndexedDB cache ----------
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

async function cacheBookBlob(id, blob) {
  const db = await openBookStore();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('books', 'readwrite');
    transaction.objectStore('books').put(blob, id);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}

async function getCachedBookBlob(id) {
  const db = await openBookStore();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('books', 'readonly');
    const request = transaction.objectStore('books').get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}

function base64ToBlob(base64, type) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type });
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result);
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function downloadBookFile(book) {
  // 1) Cache trước
  const cached = await getCachedBookBlob(book.id).catch(() => null);
  if (cached) return cached;
  // 2) Tải các chunk từ RTDB
  const snapshot = await get(ref(database, `bookFiles/${book.id}`));
  if (!snapshot.exists()) throw new Error('File không tồn tại trên server.');
  const data = snapshot.val();
  const chunks = [];
  const total = data.chunkCount || 0;
  for (let index = 0; index < total; index++) {
    const chunkSnapshot = await get(ref(database, `bookFiles/${book.id}/chunks/${index}`));
    const chunk = chunkSnapshot.val();
    if (!chunk) throw new Error(`Thiếu phần dữ liệu ${index + 1}/${total}.`);
    chunks.push(chunk);
  }
  const blob = base64ToBlob(chunks.join(''), book.mimeType || 'application/octet-stream');
  cacheBookBlob(book.id, blob).catch(() => {});
  return blob;
}

// ---------- Books UI ----------
function renderBooks() {
  if (!booksIndex.length) {
    booksList.innerHTML = '<div class="empty-list">Chưa có sách nào trong phòng.</div>';
    return;
  }
  booksList.innerHTML = '';
  booksIndex.forEach(book => {
    const item = document.createElement('div');
    item.className = 'book-item' + (book.id === currentBookId ? ' active' : '');
    item.innerHTML = `
      <div class="book-cover">${book.cover ? `<img src="${book.cover}" alt="">` : escapeHtml((book.title || 'S')[0].toUpperCase())}</div>
      <div class="book-meta">
        <div class="book-title">${escapeHtml(book.title)}</div>
        <div class="book-sub">${escapeHtml(book.author || '')}${book.author ? ' · ' : ''}${String(book.type).toUpperCase()} · ${formatBytes(book.size)}</div>
        <div class="book-progressbar"><i id="pb-${book.id}" style="width:0%"></i></div>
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
  refreshOwnProgressBars();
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
  try {
    await remove(ref(database, `bookFiles/${bookId}`));
    await remove(ref(database, `rooms/${currentRoomCode}/books/${bookId}`));
    if (currentBookId === bookId) openBook(null);
    toast('Đã xoá sách.');
  } catch (error) {
    console.error(error);
    toast('Không thể xoá sách.');
  }
}

// ---------- Upload ----------
$('upload-book-btn').onclick = () => {
  $('book-title').value = '';
  $('book-author').value = '';
  $('book-file').value = '';
  $('drop-zone-hint').textContent = 'hoặc bấm để chọn file — EPUB / PDF / TXT (tối đa 10 MB)';
  uploadModal.hidden = false;
};
$('empty-upload-btn').onclick = () => $('upload-book-btn').onclick();

const dropZone = $('drop-zone');
const bookFileInput = $('book-file');
let pendingFile = null;

dropZone.onclick = () => bookFileInput.click();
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
  if (file.size > MAX_BOOK_BYTES) return toast('File quá lớn (tối đa 10 MB do giới hạn Realtime Database).');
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
  $('drop-zone-hint').textContent = 'Đang tải lên…';
  try {
    const base64 = await blobToBase64(pendingFile);
    const chunkCount = Math.ceil(base64.length / CHUNK_SIZE);
    const updates = {
      [`rooms/${currentRoomCode}/books/${bookId}`]: {
        title,
        author: $('book-author').value.trim(),
        type: extension,
        mimeType: pendingFile.type || 'application/octet-stream',
        size: pendingFile.size,
        addedBy: currentUser.uid,
        addedByName: currentProfile.displayName,
        addedAt: Date.now()
      },
      [`bookFiles/${bookId}/chunkCount`]: chunkCount
    };
    for (let index = 0; index < chunkCount; index++) {
      updates[`bookFiles/${bookId}/chunks/${index}`] = base64.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE);
    }
    await update(ref(database), updates);
    cacheBookBlob(bookId, pendingFile).catch(() => {});
    uploadModal.hidden = true;
    pendingFile = null;
    toast('Đã thêm sách vào phòng.');
    openBook(bookId);
  } catch (error) {
    console.error(error);
    toast('Không thể tải sách lên. Thử lại nhé.');
  } finally {
    submitButton.disabled = false;
    $('drop-zone-hint').textContent = 'hoặc bấm để chọn file — EPUB / PDF / TXT (tối đa 10 MB)';
  }
};

// ---------- Reader ----------
async function openBook(bookId) {
  closeReader();
  currentBookId = bookId;
  currentBook = bookId ? booksIndex.find(item => item.id === bookId) || null : null;
  readerEmpty.hidden = !!currentBook;
  readerChapterSelect.innerHTML = '';
  readerChapterSelect.hidden = !currentBook;
  readerTotalUnits = 1;
  readerCurrentUnit = 0;
  updateProgressUI(0);
  updatePresenceBook();
  if (!currentBook) {
    readerPage.innerHTML = '';
    return;
  }
  readerPage.innerHTML = '<p style="color:var(--muted)">Đang tải sách…</p>';
  try {
    const blob = await downloadBookFile(currentBook);
    const buffer = await blob.arrayBuffer();
    if (currentBook.type === 'epub') await openEpub(buffer);
    else if (currentBook.type === 'pdf') await openPdf(buffer);
    else await openTxt(buffer);
    restoreProgress();
  } catch (error) {
    console.error(error);
    readerPage.innerHTML = '<p style="color:var(--danger)">Không tải được sách này. Thử mở lại sau.</p>';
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
  set(ref(database, `rooms/${currentRoomCode}/progress/${currentUser.uid}/${currentBookId}`), {
    unit: readerCurrentUnit,
    total: readerTotalUnits,
    updatedAt: Date.now()
  }).catch(error => console.error(error));
  refreshOwnProgressBars();
}

function refreshOwnProgressBars() {
  if (!currentRoomCode || !currentUser) return;
  get(ref(database, `rooms/${currentRoomCode}/progress/${currentUser.uid}`)).then(snapshot => {
    const books = snapshot.val() || {};
    booksIndex.forEach(book => {
      const saved = books[book.id];
      const percent = saved && saved.total > 0 ? Math.round((saved.unit / Math.max(1, saved.total)) * 100) : 0;
      const bar = document.getElementById(`pb-${book.id}`);
      if (bar) bar.style.width = `${Math.min(100, percent)}%`;
    });
  }).catch(() => {});
}

function restoreProgress() {
  if (!currentRoomCode || !currentBookId || !currentUser || !reader) return;
  get(ref(database, `rooms/${currentRoomCode}/progress/${currentUser.uid}/${currentBookId}`)).then(snapshot => {
    const saved = snapshot.val();
    if (!saved) return;
    const ratio = saved.total > 1 ? saved.unit / (saved.total - 1) : 0;
    if (reader.type === 'epub' && reader.chapters?.length) {
      const chapter = reader.chapters[Math.min(reader.chapters.length - 1, Math.round(ratio * (reader.chapters.length - 1)))];
      epubRendition?.display(chapter.href);
    } else if (reader.type === 'pdf') {
      renderPdfPage(Math.min(readerTotalUnits, Math.max(1, saved.unit)));
    } else if (reader.type === 'txt') {
      renderTxtChapter(Math.min(readerTotalUnits - 1, Math.max(0, saved.unit)));
    }
  }).catch(() => {});
}

$('sync-progress-btn').onclick = async () => {
  if (!currentRoomCode || !currentBookId) return toast('Hãy mở một cuốn sách trước.');
  try {
    const snapshot = await get(ref(database, `rooms/${currentRoomCode}/progress`));
    const all = snapshot.val() || {};
    const entries = Object.entries(all)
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
  } catch (error) {
    console.error(error);
    toast('Không thể đồng bộ tiến độ.');
  }
};

function updatePresenceBook() {
  if (!currentRoomCode || !currentUser) return;
  update(ref(database, `rooms/${currentRoomCode}/members/${currentUser.uid}`), {
    name: currentProfile.displayName,
    bookId: currentBookId || null,
    bookTitle: currentBook?.title || '',
    updatedAt: serverTimestamp()
  }).catch(() => {});
}

// ---------- Comments ----------
function renderComments(comments) {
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

async function sendComment() {
  const text = commentInput.value.trim();
  if (!text || !currentRoomCode) return;
  try {
    await push(ref(database, `rooms/${currentRoomCode}/comments`), {
      uid: currentUser.uid,
      name: currentProfile.displayName,
      text,
      bookId: currentBookId,
      bookTitle: currentBook?.title || '',
      chapter: currentChapterLabel(),
      replyTo: replyDraft,
      createdAt: Date.now()
    });
    commentInput.value = '';
    replyDraft = null;
    commentReplyPreview.hidden = true;
  } catch (error) {
    console.error(error);
    toast('Không gửi được bình luận.');
  }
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
  const rows = Object.entries(members || {}).sort((a, b) => String(a[1].name).localeCompare(String(b[1].name)));
  $('member-count').textContent = rows.length;
  if (!rows.length) {
    membersList.innerHTML = '<div class="empty-list">Chưa có ai trong phòng.</div>';
    return;
  }
  membersList.innerHTML = '';
  rows.forEach(([uid, member]) => {
    const row = document.createElement('div');
    row.className = 'member-row';
    row.innerHTML = `
      <div class="avatar" style="background:${hashColor(member.name)}">${escapeHtml((member.name || 'B')[0].toUpperCase())}</div>
      <div class="member-info">
        <div class="member-name">${escapeHtml(member.name)}${uid === currentUser.uid ? ' (bạn)' : ''}</div>
        <div class="member-book">${member.bookTitle ? `Đang đọc: ${escapeHtml(member.bookTitle)}` : 'Chưa mở sách'}</div>
      </div>
      <div class="member-progress" data-uid="${escapeHtml(uid)}"><b>…</b><span></span></div>`;
    membersList.appendChild(row);
    if (member.bookId) {
      get(ref(database, `rooms/${currentRoomCode}/progress/${uid}/${member.bookId}`)).then(snapshot => {
        const saved = snapshot.val();
        const cell = membersList.querySelector(`[data-uid="${uid}"]`);
        if (!cell) return;
        if (saved && saved.total > 0) {
          const percent = Math.min(100, Math.round((saved.unit / Math.max(1, saved.total)) * 100));
          cell.innerHTML = `<b>${percent}%</b><span>tiến độ</span>`;
        } else {
          cell.innerHTML = '<b>—</b><span></span>';
        }
      }).catch(() => {});
    }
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
  if (currentRoomCode && currentUser) {
    navigator.sendBeacon?.(location.href);
    remove(ref(database, `rooms/${currentRoomCode}/members/${currentUser.uid}`));
  }
});
