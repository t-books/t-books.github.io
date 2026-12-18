// TuSách — Read books together.
// Auth + shared data via Firebase Realtime Database (multi-device).
// Book files stored in RTDB as base64 chunks (≤ 10 MB) + IndexedDB cache on device for fast re-opening.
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

// Register service worker for offline reading (caches app shell + CDN libraries).
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

const colors = ['#7c6cf2','#e85d75','#3fa7d6','#4caf82','#b66bc3','#d49a45','#4a90a4','#dc7b50'];
const MAX_BOOK_BYTES = 10 * 1024 * 1024; // RTDB node limit is ~10MB
const CHUNK_SIZE = 700 * 1024; // base64 chunk ~933KB, safe against the node limit

let currentUser = null;
let currentProfile = null;
let currentRoomCode = null;
let currentRoomMeta = null;
let currentBookId = null;
let currentBook = null; // { id,title,author,type }
let replyDraft = null;
let booksIndex = []; // book metadata in the room (from RTDB)
let members = {}; // uid -> { name, bookId, bookTitle, online, updatedAt }
let roomProgress = {}; // uid -> bookId -> { unit, total, percent, updatedAt }
let roomListeners = [];
let reader = null; // { type:'epub'|'pdf'|'txt', ... }
let pdfDoc = null;
let epubBook = null;
let epubRendition = null;
let readerTotalUnits = 1;
let readerCurrentUnit = 0;
let progressWriteTimer = null;
let lastProgressWrite = 0; // timestamp of last progress write — used to throttle against bandwidth blowups
let lastWrittenPercent = -1; // percent written last time — skip the write if unchanged
let lastPresenceBookKey = ''; // 'bookId|title' last mirrored to members
let readingMode = 'scroll'; // 'scroll' = vertical scrolling, 'page' = page flip (edge tap + horizontal swipe)
let lastEpubBuffer = null; // keep the EPUB buffer to rebuild the rendition when switching reading mode
let pendingRestoreBookId = null; // book to auto-open when entering a room (the one last read)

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
const readerToolbar = $('reader-toolbar');
const readerExitFocus = $('reader-exit-focus');
const readerModeSelect = $('reader-mode');
const tapPrev = $('tap-prev');
const tapNext = $('tap-next');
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
      // Account registered but profile never written (rare) — recreate it.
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
    tryRestoreLastBook();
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

  // Reading progress of ALL members per book (so everyone knows where others are).
  roomListeners.push(onValue(ref(database, `rooms/${code}/progress`), snapshot => {
    roomProgress = snapshot.val() || {};
    renderBooks();
    renderMembers();
  }, error => {
    console.error(error);
  }));

  // Presence: write only on connect/reconnect (via .info/connected — free, no data bandwidth
  // cost) instead of a 30s heartbeat. onDisconnect re-arms itself after every reconnect.
  roomListeners.push(onValue(ref(database, '.info/connected'), snapshot => {
    if (snapshot.val() !== true || currentRoomCode !== code || !currentUser) return;
    const memberRef = ref(database, `rooms/${code}/members/${currentUser.uid}`);
    set(memberRef, {
      name: currentProfile.displayName,
      bookId: currentBookId || null,
      bookTitle: currentBook?.title || '',
      online: true,
      updatedAt: serverTimestamp()
    }).catch(() => {});
    onDisconnect(memberRef).update({ online: false, updatedAt: serverTimestamp() }).catch(() => {});
  }, () => {}));

  setFocusMode(false);
  // Auto-open the book the user was last reading (the one with the latest updatedAt
  // in their own progress node). restoreProgress() then seeks to the saved position.
  pendingRestoreBookId = null;
  get(ref(database, `rooms/${code}/progress/${currentUser.uid}`)).then(snapshot => {
    const books = snapshot.val() || {};
    const latest = Object.entries(books)
      .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))[0];
    if (!latest) return;
    pendingRestoreBookId = latest[0];
    tryRestoreLastBook();
  }).catch(() => {});
}

function tryRestoreLastBook() {
  if (!pendingRestoreBookId || currentBookId) return; // nothing to restore, or a book is already open
  const book = booksIndex.find(item => item.id === pendingRestoreBookId);
  if (!book) return; // book list not loaded yet — the books listener will retry
  pendingRestoreBookId = null;
  openBook(book.id);
}

function cleanupRoomListeners() {
  roomListeners.forEach(unsubscribe => unsubscribe());
  roomListeners = [];
}

function leaveRoomInternal() {
  // Flush pending progress before leaving the room (bypass throttle).
  clearTimeout(progressWriteTimer);
  progressWriteTimer = null;
  saveOwnProgress(true);
  cleanupRoomListeners();
  if (currentRoomCode && currentUser) {
    // Mark offline instead of removing so others still see your last reading progress.
    update(ref(database, `rooms/${currentRoomCode}/members/${currentUser.uid}`), {
      online: false,
      updatedAt: serverTimestamp()
    }).catch(() => {});
  }
  currentRoomCode = null;
  currentRoomMeta = null;
  members = {};
  roomProgress = {};
  pendingRestoreBookId = null;
  setFocusMode(false);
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
  // 1) Local cache first
  const cached = await getCachedBookBlob(book.id).catch(() => null);
  if (cached) return cached;
  // 2) Download all chunks in a SINGLE request
  const snapshot = await get(ref(database, `bookFiles/${book.id}`));
  if (!snapshot.exists()) throw new Error('không tìm thấy dữ liệu file trên server — hãy xoá sách và tải lên lại');
  const data = snapshot.val();
  const chunkMap = data.chunks || {};
  const total = data.chunkCount || Object.keys(chunkMap).length;
  const chunks = [];
  for (let index = 0; index < total; index++) {
    const chunk = chunkMap[index];
    if (!chunk) throw new Error(`thiếu phần dữ liệu ${index + 1}/${total} — hãy xoá sách và tải lên lại`);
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
  const percentOf = saved => {
    if (!saved) return 0;
    if (typeof saved.percent === 'number') return Math.min(100, saved.percent);
    return saved.total > 0 ? Math.min(100, Math.round((saved.unit / Math.max(1, saved.total)) * 100)) : 0;
  };
  booksIndex.forEach(book => {
    const ownPercent = percentOf(roomProgress[currentUser?.uid]?.[book.id]);
    const others = Object.entries(roomProgress)
      .filter(([uid, books]) => uid !== currentUser?.uid && books[book.id])
      .map(([uid, books]) => ({
        name: members[uid]?.name || 'Bạn đọc',
        percent: percentOf(books[book.id]),
        updatedAt: books[book.id]?.updatedAt || 0
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const othersLabel = others.length
      ? others.slice(0, 3).map(entry => `${entry.name} ${entry.percent}%`).join(' · ') + (others.length > 3 ? ` · +${others.length - 3}` : '')
      : '';
    const item = document.createElement('div');
    item.className = 'book-item' + (book.id === currentBookId ? ' active' : '');
    item.innerHTML = `
      <div class="book-cover">${book.cover ? `<img src="${book.cover}" alt="">` : escapeHtml((book.title || 'S')[0].toUpperCase())}</div>
      <div class="book-meta">
        <div class="book-title">${escapeHtml(book.title)}</div>
        <div class="book-sub">${escapeHtml(book.author || '')}${book.author ? ' · ' : ''}${String(book.type).toUpperCase()} · ${formatBytes(book.size)}</div>
        <div class="book-progressbar"><i style="width:${ownPercent}%"></i></div>
        ${othersLabel ? `<div class="book-others" title="${escapeHtml(others.map(entry => `${entry.name}: ${entry.percent}%`).join(', '))}">👥 ${escapeHtml(othersLabel)}</div>` : ''}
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
      [`bookFiles/${bookId}/chunkCount`]: chunkCount,
      [`bookFiles/${bookId}/ownerRoom`]: currentRoomCode,
      [`bookFiles/${bookId}/addedBy`]: currentUser.uid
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
  // Flush progress of the book being read before switching (bypass throttle).
  if (currentBookId && currentBookId !== bookId) {
    clearTimeout(progressWriteTimer);
    progressWriteTimer = null;
    saveOwnProgress(true);
  }
  closeReader();
  readerPage.classList.remove('is-epub');
  currentBookId = bookId;
  lastWrittenPercent = -1;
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
    readerPage.innerHTML = `<p style="color:var(--danger)">Không mở được sách: ${escapeHtml(error?.message || 'lỗi không xác định')}</p>`;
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
  if (typeof ePub === 'undefined') {
    throw new Error('chưa tải được thư viện đọc EPUB (epub.js) — kiểm tra kết nối mạng rồi thử lại');
  }
  lastEpubBuffer = buffer;
  epubBook = ePub(buffer);
  const navigation = await epubBook.loaded.navigation;
  let chapters = (navigation.toc || []).filter(chapter => chapter?.href);
  if (!chapters.length) {
    // Book has no table of contents: use the spine items as chapters.
    const spine = await epubBook.loaded.spine;
    chapters = (spine?.items || []).map((item, index) => ({ href: item.href, label: `Phần ${index + 1}` }));
  }
  readerChapterSelect.innerHTML = chapters.length
    ? chapters.map((chapter, index) => `<option value="${index}">${escapeHtml(chapter.label.trim().slice(0, 60) || `Chương ${index + 1}`)}</option>`).join('')
    : '<option value="0">Đầu sách</option>';
  reader = { type: 'epub', chapters };
  readerTotalUnits = Math.max(1, chapters.length || 1);
  // epub.js needs a container with a DEFINITE height — otherwise the iframe is 0px tall and shows nothing.
  readerPage.classList.add('is-epub');
  readerPage.innerHTML = '';
  const holder = document.createElement('div');
  holder.className = 'epub-holder';
  readerPage.appendChild(holder);
  epubRendition = epubBook.renderTo(holder, {
    width: '100%',
    height: '100%',
    flow: readingMode === 'page' ? 'paginated' : 'scrolled',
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

const epubPaperStyles = {
  paper: { color: '#3b2f1e', background: '#f5ecd9', fontFamily: 'Georgia, serif' },
  white: { color: '#1c1c1e', background: '#ffffff' },
  black: { color: '#c9c9cf', background: '#0a0a0c' }
};

function applyEpubTheme() {
  if (!epubRendition) return;
  const styles = epubPaperStyles[readerCanvas.dataset.paper] || epubPaperStyles.paper;
  try {
    epubRendition.themes.override('color', styles.color);
    epubRendition.themes.override('background', styles.background);
    if (styles.fontFamily) epubRendition.themes.override('font-family', styles.fontFamily);
    epubRendition.themes.fontSize(`${readerFontSelect.value}px`);
  } catch (error) {}
}

function applyReaderPaper(paper, save = true) {
  const selected = ['paper', 'white', 'black'].includes(paper) ? paper : 'paper';
  readerCanvas.dataset.paper = selected;
  readerPaperSelect.value = selected;
  if (save) localStorage.setItem('tusach-paper', selected);
  applyEpubTheme();
}

readerPaperSelect.onchange = () => applyReaderPaper(readerPaperSelect.value);

function applyReaderFont(size, save = true) {
  const selected = ['16', '18', '20', '22', '24'].includes(size) ? size : '18';
  readerPage.style.fontSize = `${selected}px`;
  readerFontSelect.value = selected;
  if (save) localStorage.setItem('tusach-font-size', selected);
  applyEpubTheme();
}

readerFontSelect.onchange = () => applyReaderFont(readerFontSelect.value);

window.addEventListener('resize', () => {
  try { epubRendition?.resize(); } catch (error) {}
});

// ---------- Reading mode: vertical scroll / page flip ----------
function applyReadingMode() {
  const selected = readerModeSelect.value === 'page' ? 'page' : 'scroll';
  readingMode = selected;
  localStorage.setItem('tusach-reading-mode', selected);
  const pageMode = selected === 'page';
  tapPrev.hidden = !pageMode;
  tapNext.hidden = !pageMode;
  // EPUB needs a rendition rebuild because flow is an init-time-only option.
  if (reader?.type === 'epub' && currentBookId) {
    const buffer = lastEpubBuffer;
    if (buffer) {
      const chapterIndex = readerCurrentUnit;
      openEpub(buffer).then(() => {
        const chapter = reader?.chapters?.[Math.min(chapterIndex, (reader?.chapters?.length || 1) - 1)];
        if (chapter) epubRendition?.display(chapter.href);
      }).catch(error => console.error(error));
    }
  }
}

readerModeSelect.onchange = applyReadingMode;

tapPrev.onclick = () => stepReader(-1);
tapNext.onclick = () => stepReader(1);

// Horizontal swipe to flip pages (in "Page flip" mode) — works for PDF/TXT too.
let touchStartX = null;
let touchStartY = null;
readerCanvas.addEventListener('touchstart', event => {
  if (readingMode !== 'page' || event.touches.length !== 1) return;
  touchStartX = event.touches[0].clientX;
  touchStartY = event.touches[0].clientY;
}, { passive: true });
readerCanvas.addEventListener('touchend', event => {
  if (readingMode !== 'page' || touchStartX === null) return;
  const touch = event.changedTouches[0];
  const deltaX = touch.clientX - touchStartX;
  const deltaY = touch.clientY - touchStartY;
  touchStartX = null;
  touchStartY = null;
  if (Math.abs(deltaX) < 60 || Math.abs(deltaX) < Math.abs(deltaY) * 1.5) return;
  stepReader(deltaX < 0 ? 1 : -1);
}, { passive: true });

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

$('reader-fullscreen').onclick = () => setFocusMode(!document.body.classList.contains('focus-mode'));

function setFocusMode(on) {
  document.body.classList.toggle('focus-mode', !!on);
  if (on) {
    // Hide toolbar + progress bar + sidebar, leaving only the book page.
    readerToolbar.classList.add('hidden');
    document.querySelector('.reader-progress').classList.add('hidden');
    document.querySelector('.sidebar').classList.add('hidden');
    document.querySelector('.stage').classList.add('full');
    readerExitFocus.hidden = false;
    readerExitFocus.classList.remove('faded');
    clearTimeout(window.focusFadeTimer);
    window.focusFadeTimer = setTimeout(() => readerExitFocus.classList.add('faded'), 2600);
    // Real Fullscreen API: hides the status bar + browser address bar (Android/Chrome).
    // iOS Safari does not support it for regular elements → skip, focus mode still applies.
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    }
    try { epubRendition?.resize(); } catch (error) {}
  } else {
    readerToolbar.classList.remove('hidden');
    document.querySelector('.reader-progress').classList.remove('hidden');
    document.querySelector('.sidebar').classList.remove('hidden');
    document.querySelector('.stage').classList.remove('full');
    readerExitFocus.hidden = true;
    clearTimeout(window.focusFadeTimer);
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
    try { epubRendition?.resize(); } catch (error) {}
  }
}

$('reader-exit-focus').onclick = () => setFocusMode(false);

// Tap/swipe while in focus mode → re-show the exit button for 2.6s, then fade it out.
readerCanvas.addEventListener('pointerdown', () => {
  if (!document.body.classList.contains('focus-mode') || readerExitFocus.hidden) return;
  readerExitFocus.classList.remove('faded');
  clearTimeout(window.focusFadeTimer);
  window.focusFadeTimer = setTimeout(() => readerExitFocus.classList.add('faded'), 2600);
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && document.body.classList.contains('focus-mode')) {
    setFocusMode(false);
  }
});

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

// RTDB bandwidth saving: every write by one user pushes the whole progress node to every
// client in the room → write at most once per 30s and skip entirely if the % is unchanged.
const PROGRESS_WRITE_INTERVAL = 30000;

function scheduleProgressWrite() {
  if (progressWriteTimer) return; // a scheduled write is already pending (fires within 30s at the latest)
  const wait = Math.max(0, lastProgressWrite + PROGRESS_WRITE_INTERVAL - Date.now());
  progressWriteTimer = setTimeout(() => {
    progressWriteTimer = null;
    saveOwnProgress();
  }, wait);
}

function saveOwnProgress(force = false) {
  if (!currentRoomCode || !currentBookId || !currentUser) return;
  const percent = Math.round(Math.max(0, Math.min(1, readerTotalUnits > 1 ? readerCurrentUnit / (readerTotalUnits - 1) : 0)) * 100);
  const now = Date.now();
  if (!force && percent === lastWrittenPercent && now - lastProgressWrite < 60000) return;
  lastProgressWrite = now;
  lastWrittenPercent = percent;
  const updates = {};
  updates[`rooms/${currentRoomCode}/progress/${currentUser.uid}/${currentBookId}`] = {
    unit: readerCurrentUnit,
    total: readerTotalUnits,
    percent,
    updatedAt: now
  };
  // Light mirror into members (only when the BOOK CHANGES) so the member list shows the latest
  // progress even while offline.
  const bookKey = `${currentBookId}|${currentBook?.title || ''}`;
  if (bookKey !== lastPresenceBookKey || force) {
    lastPresenceBookKey = bookKey;
    updates[`rooms/${currentRoomCode}/members/${currentUser.uid}/bookId`] = currentBookId;
    updates[`rooms/${currentRoomCode}/members/${currentUser.uid}/bookTitle`] = currentBook?.title || '';
  }
  updates[`rooms/${currentRoomCode}/members/${currentUser.uid}/percent`] = percent;
  update(ref(database), updates).catch(error => {
    // Offline: queue the write and resend when back online.
    console.warn('Không ghi được tiến độ (offline?) — xếp vào hàng đợi.', error);
    pendingProgressQueue.push(updates);
    if (pendingProgressQueue.length > 20) pendingProgressQueue.shift(); // keep the 20 most recent
  });
}

// Queue of progress writes made while offline — flushed when the connection returns.
const pendingProgressQueue = [];
document.addEventListener('online', flushPendingProgress);
onValue(ref(database, '.info/connected'), snapshot => {
  if (snapshot.val() === true) flushPendingProgress();
}, () => {});

function flushPendingProgress() {
  if (!pendingProgressQueue.length) return;
  const queued = pendingProgressQueue.splice(0, pendingProgressQueue.length);
  queued.forEach(updates => update(ref(database), updates).catch(() => {}));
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
    online: true,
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
  const onlineCount = rows.filter(([, member]) => member.online !== false).length;
  $('member-count').textContent = `${onlineCount}/${rows.length}`;
  if (!rows.length) {
    membersList.innerHTML = '<div class="empty-list">Chưa có ai trong phòng.</div>';
    return;
  }
  membersList.innerHTML = '';
  rows.forEach(([uid, member]) => {
    const online = member.online !== false;
    const saved = member.bookId ? roomProgress[uid]?.[member.bookId] : null;
    const percent = saved ? Math.min(100, saved.percent ?? (saved.total > 0 ? Math.round((saved.unit / Math.max(1, saved.total)) * 100) : 0)) : null;
    const row = document.createElement('div');
    row.className = 'member-row' + (online ? '' : ' offline');
    row.innerHTML = `
      <div class="avatar" style="background:${hashColor(member.name)}">${escapeHtml((member.name || 'B')[0].toUpperCase())}<i class="presence-dot ${online ? 'on' : 'off'}"></i></div>
      <div class="member-info">
        <div class="member-name">${escapeHtml(member.name)}${uid === currentUser.uid ? ' (bạn)' : ''}${online ? '' : ' <span class="offline-tag">ngoại tuyến</span>'}</div>
        <div class="member-book">${member.bookTitle ? `Đang đọc: ${escapeHtml(member.bookTitle)}` : 'Chưa mở sách'}</div>
      </div>
      <div class="member-progress"><b>${percent === null ? '—' : `${percent}%`}</b><span>${percent === null ? '' : 'tiến độ'}</span></div>`;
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
readerModeSelect.value = localStorage.getItem('tusach-reading-mode') === 'page' ? 'page' : 'scroll';
applyReadingMode();
setAuthMode('login');
// Flush pending progress as soon as the tab is hidden (app switch, screen lock) — more reliable
// than beforeunload on mobile.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && progressWriteTimer) {
    clearTimeout(progressWriteTimer);
    progressWriteTimer = null;
    saveOwnProgress();
  }
});

window.addEventListener('beforeunload', () => {
  if (currentRoomCode && currentUser) {
    navigator.sendBeacon?.(location.href);
    // Mark offline but KEEP the current book + progress so others can still see them.
    update(ref(database, `rooms/${currentRoomCode}/members/${currentUser.uid}`), {
      online: false,
      updatedAt: Date.now()
    }).catch(() => {});
  }
});
