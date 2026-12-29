// ============================================================
// Private 1-to-1 E2E-encrypted chat
// - Firebase v10 modular SDK (CDN)
// - AES-GCM 256 via Web Crypto, key from shared passphrase (PBKDF2)
// - Messages auto-delete 1 hour after sending (client sweep)
// ============================================================

import { firebaseConfig, VAPID_KEY, PUSH_WORKER_URL } from './firebase-config.js';

import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import {
  getAuth,
  signInWithEmailAndPassword,
  onAuthStateChanged,
  signOut
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  addDoc,
  deleteDoc,
  onSnapshot,
  query,
  orderBy,
  limit,
  where,
  serverTimestamp,
  Timestamp,
  updateDoc,
  arrayUnion,
  arrayRemove,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
import {
  getMessaging,
  getToken,
  onMessage,
  isSupported as isMessagingSupported
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging.js';

// ---------- Constants ----------
const MAX_MESSAGE_CHARS = 2000;
const MESSAGE_TTL_MS = 10 * 60 * 60 * 1000;   // 1 hour
const SWEEP_INTERVAL_MS = 60 * 1000;     // cleanup every 60s
const HISTORY_LIMIT = 200;

// PBKDF2 parameters. The salt is fixed and lives in the code on purpose:
// it is public material; the secret is the shared passphrase.
const PBKDF2_ITERATIONS = 200000;
const PBKDF2_SALT = new Uint8Array([
  0x6c, 0x09, 0x4f, 0x1a, 0xc3, 0x7d, 0x2e, 0x88,
  0x51, 0xf4, 0xb0, 0x9a, 0x33, 0xe7, 0x60, 0x1d
]);

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);

const screens = {
  login: $('screen-login'),
  passphrase: $('screen-passphrase'),
  chat: $('screen-chat')
};

const els = {
  loginEmail: $('login-email'),
  loginPassword: $('login-password'),
  loginBtn: $('login-btn'),
  loginError: $('login-error'),

  passInput: $('pass-input'),
  passConfirm: $('pass-confirm'),
  passBtn: $('pass-btn'),
  passError: $('pass-error'),

  messages: $('messages'),
  emptyState: $('empty-state'),
  chatName: $('chat-name'),
  chatSub: $('chat-sub'),
  notifyBtn: $('notify-btn'),
  lockBtn: $('lock-btn'),
  logoutBtn: $('logout-btn'),
  offlineBanner: $('offline-banner'),
  msgInput: $('msg-input'),
  sendBtn: $('send-btn'),
  msgForm: $('msg-form'),
};

// ---------- State ----------
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const state = {
  user: null,                 // firebase user
  myName: '',                 // display name from users/{uid}
  cryptoKey: null,            // CryptoKey (memory only)
  unsubMessages: null,        // onSnapshot unsubscribe
  sweepTimer: null,           // cleanup interval
  hideTimer: null,            // hide-expired interval
  swRegistration: null,       // ServiceWorkerRegistration
  messaging: null,            // Firebase Messaging instance
  fcmToken: null,             // This device's FCM Web Push token
  seenMessageIds: new Set(),  // Tracks seen IDs to avoid duplicate/old alerts
  initialSnapshotDone: false, // Prevents notifying on initial load
};

// ---------- Screen switching ----------
function showScreen(name) {
  for (const [key, el] of Object.entries(screens)) {
    el.classList.toggle('active', key === name);
  }
}

// ============================================================
// Crypto (Web Crypto API only)
// ============================================================
function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function deriveKeyFromPassphrase(passphrase) {
  const material = await window.crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return window.crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: PBKDF2_SALT, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptText(plain, key) {
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await window.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plain)
  );
  return {
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
    iv: bytesToBase64(iv)
  };
}

async function decryptText(ciphertextB64, ivB64, key) {
  const plain = await window.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(ivB64) },
    key,
    base64ToBytes(ciphertextB64)
  );
  return new TextDecoder().decode(plain);
}

/** Zero the passphrase input values. */
function scrubPassphraseInputs() {
  els.passInput.value = '';
  els.passConfirm.value = '';
}

// ============================================================
// Auth
// ============================================================
onAuthStateChanged(auth, async (user) => {
  if (user) {
    state.user = user;
    await loadDisplayName(user.uid);
    // Refresh this device's FCM token silently if permission is already granted.
    syncNotifications({ interactive: false });
    // Key survives in memory until reload / lock, so only ask for the
    // passphrase once per session.
    if (state.cryptoKey) {
      startChat();
    } else {
      showScreen('passphrase');
      els.passInput.focus();
    }
  } else {
    teardownChat();
    state.user = null;
    state.cryptoKey = null;
    state.fcmToken = null;
    updateNotifyButton();
    showScreen('login');
  }
});

async function loadDisplayName(uid) {
  state.myName = '';
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    if (snap.exists() && snap.data().name) {
      state.myName = snap.data().name;
    }
  } catch (err) {
    console.warn('Could not load display name');
  }
  if (!state.myName) state.myName = (state.user?.email || 'You').split('@')[0];
}

els.loginBtn.addEventListener('click', async () => {
  const email = els.loginEmail.value.trim();
  const password = els.loginPassword.value;
  els.loginError.classList.remove('visible');
  if (!email || !password) {
    els.loginError.textContent = 'Enter your email and password.';
    els.loginError.classList.add('visible');
    return;
  }
  els.loginBtn.disabled = true;
  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch (err) {
    const code = err?.code || '';
    let msg = 'Login failed. Check your email and password.';
    if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
      msg = 'Invalid email or password.';
    } else if (code === 'auth/network-request-failed') {
      msg = 'Network error. Check your connection.';
    } else if (code === 'auth/too-many-requests') {
      msg = 'Too many attempts. Try again in a minute.';
    }
    els.loginError.textContent = msg;
    els.loginError.classList.add('visible');
  } finally {
    els.loginBtn.disabled = false;
  }
});

els.loginPassword.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') els.loginBtn.click();
});

async function handleLogout() {
  await removeFcmTokenWithTimeout();
  lockApp();
  signOut(auth);
}

els.logoutBtn.addEventListener('click', handleLogout);
$('logout-btn-2').addEventListener('click', handleLogout);

// ============================================================
// Passphrase screen
// ============================================================
els.passBtn.addEventListener('click', async () => {
  const pass = els.passInput.value;
  const confirm = els.passConfirm.value;
  els.passError.classList.remove('visible');

  if (pass.length < 6) {
    els.passError.textContent = 'Use at least 6 characters.';
    els.passError.classList.add('visible');
    return;
  }
  if (pass !== confirm) {
    els.passError.textContent = 'The two entries do not match.';
    els.passError.classList.add('visible');
    return;
  }

  els.passBtn.disabled = true;
  els.passBtn.textContent = 'Unlocking…';
  try {
    state.cryptoKey = await deriveKeyFromPassphrase(pass);
    scrubPassphraseInputs();
    startChat();
  } catch (err) {
    els.passError.textContent = 'Could not create key. Try again.';
    els.passError.classList.add('visible');
  } finally {
    els.passBtn.disabled = false;
    els.passBtn.textContent = 'Unlock chat';
  }
});

els.passConfirm.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') els.passBtn.click();
});

// Lock: forget the key, drop back to the passphrase screen.
els.lockBtn.addEventListener('click', () => {
  lockApp();
});

function lockApp() {
  state.cryptoKey = null;
  teardownChat();
  els.messages.innerHTML = '';
  if (state.user) {
    showScreen('passphrase');
    els.passInput.focus();
  }
}

// ============================================================
// Chat
// ============================================================
function startChat() {
  showScreen('chat');
  els.chatName.textContent = 'Private chat';
  els.chatSub.textContent = state.myName;
  els.msgInput.focus();
  updateNotifyButton();
  listenForMessages();
  sweepExpired();
  startTimers();
  updateOnlineState();
}

function teardownChat() {
  if (state.unsubMessages) { state.unsubMessages(); state.unsubMessages = null; }
  if (state.sweepTimer) { clearInterval(state.sweepTimer); state.sweepTimer = null; }
  if (state.hideTimer) { clearInterval(state.hideTimer); state.hideTimer = null; }
  state.seenMessageIds.clear();
  state.initialSnapshotDone = false;
}

function startTimers() {
  // Hide anything expired, checked often so messages vanish on time even
  // without a new snapshot.
  state.hideTimer = setInterval(() => {
    const now = Date.now();
    document.querySelectorAll('[data-expires]').forEach((el) => {
      if (Number(el.dataset.expires) <= now) el.remove();
    });
    toggleEmptyState();
  }, 1000);

  // Delete expired messages from Firestore (both clients do this).
  state.sweepTimer = setInterval(sweepExpired, SWEEP_INTERVAL_MS);
}

function listenForMessages() {
  if (state.unsubMessages) state.unsubMessages();
  state.seenMessageIds.clear();
  state.initialSnapshotDone = false;

  const q = query(
    collection(db, 'messages'),
    orderBy('createdAt', 'asc'),
    limit(HISTORY_LIMIT)
  );

  state.unsubMessages = onSnapshot(q, async (snap) => {
    const now = Date.now();
    const tasks = [];
    let newestIncoming = null;

    snap.forEach((d) => {
      const data = d.data();
      const expiresAtMs = toMillis(data.expiresAt);
      if (expiresAtMs !== null && expiresAtMs <= now) return;
      tasks.push({ id: d.id, data, expiresAtMs });

      if (!state.seenMessageIds.has(d.id)) {
        state.seenMessageIds.add(d.id);
        if (state.initialSnapshotDone && data.senderId !== state.user?.uid) {
          newestIncoming = data;
        }
      }
    });

    state.initialSnapshotDone = true;

    // Decrypt all in parallel
    const rendered = await Promise.all(
      tasks.map(({ id, data, expiresAtMs }) => renderMessage(id, data, expiresAtMs))
    );

    els.messages.innerHTML = '';
    const frag = document.createDocumentFragment();
    rendered.forEach((el) => frag.appendChild(el));
    els.messages.appendChild(frag);
    toggleEmptyState(rendered.length);

    if (newestIncoming && document.hidden) {
      showLocalNotification(
        newestIncoming.senderName || 'Private Chat',
        'New encrypted message'
      );
    }

    scrollToBottom();
  }, (err) => {
    console.warn('Snapshot error', err);
  });
}

function toMillis(value) {
  if (!value) return null;
  if (typeof value.toMillis === 'function') return value.toMillis();
  return null;
}

async function renderMessage(id, data, expiresAtMs) {
  const mine = data.senderId === state.user?.uid;
  const wrap = document.createElement('div');

  let text = null;
  if (state.cryptoKey && data.ciphertext && data.iv) {
    try {
      text = await decryptText(data.ciphertext, data.iv, state.cryptoKey);
    } catch {
      text = null; // wrong passphrase or corrupted data
    }
  }

  if (text === null) {
    wrap.className = 'msg failed';
    wrap.textContent = 'Unable to decrypt';
    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    meta.textContent = shortTime(data.createdAt);
    wrap.appendChild(meta);
    return wrap;
  }

  wrap.className = 'msg ' + (mine ? 'mine' : 'theirs');
  if (expiresAtMs !== null) wrap.dataset.expires = String(expiresAtMs);

  const body = document.createElement('div');
  body.textContent = text; // textContent: never innerHTML (XSS-safe)
  wrap.appendChild(body);

  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  // meta.textContent =
  //   (mine ? '' : (data.senderName || '') + ' · ') + shortTime(data.createdAt);
  let tick = '';
if (mine) {
  const seen = (data.seenBy || []).some(uid => uid !== state.user.uid);
  tick = seen
    ? ' <span class="tick green">✓✓</span>'
    : (data.delivered
        ? ' <span class="tick grey">✓✓</span>'
        : ' <span class="tick grey">✓</span>');
}
meta.innerHTML = (mine ? '' : (data.senderName || '') + ' · ') + shortTime(data.createdAt) + tick;

  wrap.appendChild(meta);
  if (!mine && state.user) {
  const seenBy = data.seenBy || [];
  if (!seenBy.includes(state.user.uid)) {
   updateDoc(doc(db, 'messages', id), {
  seenBy: arrayUnion(state.user.uid)
}).catch(() => {});

  }
}


  return wrap;
}

function shortTime(createdAt) {
  if (!createdAt || typeof createdAt.toDate !== 'function') return '';
  return createdAt.toDate().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function toggleEmptyState(visibleCount) {
  const count = visibleCount !== undefined
    ? visibleCount
    : document.querySelectorAll('.msg').length;
  els.emptyState.style.display = count === 0 ? 'block' : 'none';
}

function scrollToBottom() {
  els.messages.scrollTop = els.messages.scrollHeight;
}
// ============================================================
// Sending
// ============================================================
let isSending = false;
async function sendMessage() {
  const plain = els.msgInput.value;
  if (isSending || !plain.trim() || !state.cryptoKey || !state.user) return;
  if (plain.length > MAX_MESSAGE_CHARS) {
    els.msgInput.value = plain.slice(0, MAX_MESSAGE_CHARS);
    return;
  }

  
  isSending = true;
els.sendBtn.disabled = true;
  try {
    const { ciphertext, iv } = await encryptText(plain, state.cryptoKey);
    await addDoc(collection(db, 'messages'), {
      senderId: state.user.uid,
      senderName: state.myName,
      ciphertext,
      iv,
      createdAt: serverTimestamp(),
      // Server-side createdAt isn't known at write time, so expiresAt is
      // derived from the client clock (approx. createdAt + 60 minutes).
      expiresAt: Timestamp.fromMillis(Date.now() + 10 * 60 * 60 * 1000),
      delivered: false,
      seenBy: [],

    });
    // Trigger free Cloudflare Worker to send FCM push if recipient's app is closed.
    notifyRecipientViaWorker();
    els.msgInput.value = '';
    } catch (err) {
  console.error('Send failed:', err);
alert(err?.code === 'permission-denied'
  ? 'Permission denied: your account is not allowed in firestore.rules.'
  : 'Failed to send message. Please try again.'); // restore the draft on failure
  } finally {
    isSending = false;
    updateOnlineState();
    els.msgInput.focus();
  }
}

els.msgForm.addEventListener('submit', (e) => {
  e.preventDefault();
  sendMessage();
});
els.msgInput.addEventListener('input', () => {
  if (els.msgInput.value.length > MAX_MESSAGE_CHARS) {
    els.msgInput.value = els.msgInput.value.slice(0, MAX_MESSAGE_CHARS);
  }
});

// ============================================================
// Expired-message sweep (deletes from Firestore)
// ============================================================
async function sweepExpired() {
  if (!state.user) return;
  try {
    const now = Timestamp.fromMillis(Date.now());
    const q = query(collection(db, 'messages'), where('expiresAt', '<=', now));
    const snap = await getDocsSafe(q);
    const del = snap.docs.map((d) => deleteDoc(d.ref));
    await Promise.allSettled(del);
  } catch (err) {
    // Offline or permission issue; try again next tick.
  }
}

async function getDocsSafe(q) {
  return getDocs(q);
}

// ============================================================
// Online / offline
// ============================================================
function updateOnlineState() {
  const online = navigator.onLine;
  els.offlineBanner.classList.toggle('visible', !online);
  els.sendBtn.disabled = !online || !state.cryptoKey;
  els.msgInput.disabled = !online;
}

window.addEventListener('online', updateOnlineState);
window.addEventListener('offline', updateOnlineState);

// ============================================================
// Service worker & Push notifications (FCM)
// ============================================================
const swReadyPromise = ('serviceWorker' in navigator)
  ? navigator.serviceWorker.register('./service-worker.js')
      .then((reg) => {
        state.swRegistration = reg;
        return reg;
      })
      .catch((err) => {
        console.warn('Service worker registration failed:', err);
        return null;
      })
  : Promise.resolve(null);

function isVapidConfigured() {
  return typeof VAPID_KEY === 'string' &&
    VAPID_KEY.trim().length > 0 &&
    VAPID_KEY !== 'PASTE_YOUR_VAPID_KEY_HERE';
}

function isPushWorkerConfigured() {
  return typeof PUSH_WORKER_URL === 'string' &&
    PUSH_WORKER_URL.trim().startsWith('https://') &&
    PUSH_WORKER_URL !== 'PASTE_YOUR_CLOUDFLARE_WORKER_URL_HERE';
}

async function notifyRecipientViaWorker() {
  if (!isPushWorkerConfigured() || !state.user) return;
  try {
    const idToken = await state.user.getIdToken();
    await fetch(PUSH_WORKER_URL.trim(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`
      },
      // Privacy: never send message text or ciphertext — only senderName.
      body: JSON.stringify({
        senderName: state.myName || 'Private Chat'
      })
    });
  } catch (err) {
    console.warn('Push worker notify failed:', err);
  }
}

function updateNotifyButton() {
  if (!els.notifyBtn) return;
  els.notifyBtn.classList.remove('notify-on', 'notify-blocked');

  if (!('Notification' in window) || !('serviceWorker' in navigator)) {
    els.notifyBtn.textContent = '🔕';
    els.notifyBtn.title = 'Push notifications are not supported in this browser';
    els.notifyBtn.disabled = true;
    return;
  }

  els.notifyBtn.disabled = false;
  if (Notification.permission === 'denied') {
    els.notifyBtn.textContent = '🔕';
    els.notifyBtn.title = 'Notifications blocked — enable them in browser settings';
    els.notifyBtn.classList.add('notify-blocked');
  } else if (Notification.permission === 'granted' && state.fcmToken) {
    els.notifyBtn.textContent = '🔔';
    els.notifyBtn.title = 'Push notifications are active';
    els.notifyBtn.classList.add('notify-on');
  } else if (Notification.permission === 'granted') {
    els.notifyBtn.textContent = '🔔';
    els.notifyBtn.title = 'Tap to sync push notifications';
  } else {
    els.notifyBtn.textContent = '🔕';
    els.notifyBtn.title = 'Enable push notifications';
  }
}

async function initMessaging() {
  if (state.messaging) return state.messaging;
  const supported = await isMessagingSupported().catch(() => false);
  if (!supported) return null;

  const messaging = getMessaging(app);
  onMessage(messaging, (payload) => {
    // When the tab is visible, onSnapshot already displays the decrypted message.
    // Only surface a system alert if the tab/app is hidden.
    if (!document.hidden) return;
    const title = payload?.notification?.title || payload?.data?.title || 'Private Chat';
    const body = payload?.notification?.body || payload?.data?.body || 'New encrypted message';
    showLocalNotification(title, body);
  });

  state.messaging = messaging;
  return messaging;
}

async function showLocalNotification(title, body) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker.ready;
    await reg.showNotification(title, {
      body,
      icon: './icon.svg',
      badge: './icon.svg',
      tag: 'private-chat-msg',
      renotify: true,
      data: { url: './index.html' }
    });
  } catch (err) {
    console.warn('Could not show notification:', err);
  }
}

async function saveFcmToken(uid, token) {
  await setDoc(
    doc(db, 'fcmTokens', uid),
    {
      tokens: arrayUnion(token),
      updatedAt: serverTimestamp()
    },
    { merge: true }
  );
}

async function removeFcmTokenWithTimeout() {
  const uid = state.user?.uid;
  const token = state.fcmToken;
  if (!uid || !token) return;

  const task = updateDoc(doc(db, 'fcmTokens', uid), {
    tokens: arrayRemove(token),
    updatedAt: serverTimestamp()
  }).catch(() => {});

  const timeout = new Promise((resolve) => setTimeout(resolve, 1500));
  await Promise.race([task, timeout]);
  state.fcmToken = null;
}

async function syncNotifications({ interactive = false } = {}) {
  try {
    if (!state.user) return;
    if (!('Notification' in window) || !('serviceWorker' in navigator)) {
      updateNotifyButton();
      if (interactive) {
        alert('Push notifications are not supported in this browser. On iPhone, add this app to your Home Screen first (iOS 16.4+).');
      }
      return;
    }

    if (Notification.permission === 'denied') {
      updateNotifyButton();
      if (interactive) {
        alert('Notifications are blocked. Open your browser or phone app settings and allow notifications for this site.');
      }
      return;
    }

    if (Notification.permission !== 'granted') {
      if (!interactive) {
        updateNotifyButton();
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        updateNotifyButton();
        return;
      }
    }

    if (!isVapidConfigured()) {
      updateNotifyButton();
      if (interactive) {
        alert('Push setup incomplete: paste your Firebase Web Push VAPID key into firebase-config.js.');
      }
      return;
    }

    const messaging = await initMessaging();
    if (!messaging) {
      updateNotifyButton();
      if (interactive) {
        alert('Background push messaging is not supported in this browser. On iPhone, add this app to your Home Screen first.');
      }
      return;
    }

    await swReadyPromise;
    const reg = await navigator.serviceWorker.ready;
    const token = await getToken(messaging, {
      vapidKey: VAPID_KEY,
      serviceWorkerRegistration: reg
    });

    if (!token) {
      updateNotifyButton();
      if (interactive) {
        alert('Could not register for notifications. Please try again.');
      }
      return;
    }

    await saveFcmToken(state.user.uid, token);
    state.fcmToken = token;
    updateNotifyButton();

    if (interactive) {
      await showLocalNotification('Private Chat', 'Background notifications are enabled.');
    }
  } catch (err) {
    console.warn('Notification setup failed:', err);
    updateNotifyButton();
    if (interactive) {
      const msg = err?.code === 'permission-denied'
        ? 'Permission denied: deploy updated firestore.rules for fcmTokens.'
        : 'Could not enable push notifications. Check your connection and VAPID key.';
      alert(msg);
    }
  }
}

if (els.notifyBtn) {
  els.notifyBtn.addEventListener('click', () => {
    syncNotifications({ interactive: true });
  });
}

updateNotifyButton();

// ============================================================
// Plaintext-cache hygiene: the app keeps decrypted text only in the
// DOM. When a message expires it is removed from the DOM, and
// Firestore's local persistence is not enabled, so nothing lingers.
// ============================================================
