// ============================================================
// Cloudflare Worker: FREE (No-Card) FCM Push Notification Sender
// ============================================================
// Zero dependencies! Paste this entire file directly into:
//   Cloudflare Dashboard -> Workers & Pages -> Create Worker -> Edit code
//
// Required Worker Secret (Settings -> Variables and Secrets -> Add -> Secret):
//   Name:  FIREBASE_SERVICE_ACCOUNT_JSON
//   Value: Paste the full JSON file downloaded from:
//          Firebase Console -> Project settings -> Service accounts
//          -> Generate new private key
//
// Optional Worker Variables (Plaintext):
//   APP_URL        e.g. https://your-site.netlify.app/index.html
//   ALLOWED_ORIGIN e.g. https://your-site.netlify.app  (default: *)
//
// Privacy: This Worker NEVER receives or sends message plaintext.
// It verifies the sender's Firebase Auth ID token, checks that the UID is
// one of the two allowed chat users, reads the other user's FCM token(s)
// from Firestore, and sends a high-priority Web Push via FCM HTTP v1.
// ============================================================

const FIREBASE_WEB_API_KEY = 'AIzaSyDiJqhvrjYBnss5cgMoomugucQIEhPJ5wQ';
const DEFAULT_PROJECT_ID = 'cloud-native-practical-509908';

// Keep in sync with firestore.rules.
const CHAT_USER_UIDS = [
  'Xgcq4zsWMZhQL8iW7kwSmavxgNc2',
  'nkgPzsNqZ2T5G24rRob6ZgsIY8j2'
];

const OAUTH_SCOPE =
  'https://www.googleapis.com/auth/firebase.messaging https://www.googleapis.com/auth/datastore';

let cachedAccessToken = null;
let cachedTokenExpiryMs = 0;

export default {
  async fetch(request, env) {
    const allowedOrigin = (env.ALLOWED_ORIGIN || '*').trim();
    const corsHeaders = {
      'Access-Control-Allow-Origin': allowedOrigin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400'
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method === 'GET') {
      return jsonResponse({ ok: true, service: 'private-chat-push-worker' }, 200, corsHeaders);
    }

    if (request.method !== 'POST') {
      return jsonResponse({ error: 'Method not allowed' }, 405, corsHeaders);
    }

    try {
      // 1. Verify Firebase Auth ID token from Authorization header.
      const authHeader = request.headers.get('Authorization') || '';
      const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!idToken) {
        return jsonResponse({ error: 'Missing Authorization Bearer token' }, 401, corsHeaders);
      }

      const senderUid = await verifyFirebaseIdToken(idToken);
      if (!senderUid || !CHAT_USER_UIDS.includes(senderUid)) {
        return jsonResponse({ error: 'Forbidden' }, 403, corsHeaders);
      }

      // 2. Parse sanitized senderName only (never accept message content).
      let body = {};
      try {
        body = await request.json();
      } catch {
        body = {};
      }
      const rawName = typeof body?.senderName === 'string' ? body.senderName.trim() : '';
      const title = rawName ? rawName.slice(0, 60) : 'Private Chat';
      const notifBody = 'New encrypted message';

      // 3. Load service account secret & get cached Google OAuth2 token.
      if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) {
        return jsonResponse(
          { error: 'Worker secret FIREBASE_SERVICE_ACCOUNT_JSON is missing' },
          500,
          corsHeaders
        );
      }
      const serviceAccount = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
      const projectId = serviceAccount.project_id || DEFAULT_PROJECT_ID;
      const accessToken = await getGoogleAccessToken(serviceAccount);

      // 4. Send push to the other chat user(s).
      const recipients = CHAT_USER_UIDS.filter((uid) => uid !== senderUid);
      const appUrl = typeof env.APP_URL === 'string' ? env.APP_URL.trim() : '';
      let sent = 0;
      let failed = 0;
      let removedStale = 0;

      for (const recipientUid of recipients) {
        const tokens = await readRecipientTokens(projectId, recipientUid, accessToken);
        if (tokens.length === 0) continue;

        const invalidTokens = [];
        for (const token of tokens) {
          const result = await sendFcmMessage(projectId, accessToken, token, title, notifBody, senderUid, appUrl);
          if (result.ok) {
            sent += 1;
          } else {
            failed += 1;
            if (result.stale) invalidTokens.push(token);
          }
        }

        if (invalidTokens.length > 0) {
          const remaining = tokens.filter((t) => !invalidTokens.includes(t));
          await writeRecipientTokens(projectId, recipientUid, accessToken, remaining);
          removedStale += invalidTokens.length;
        }
      }

      return jsonResponse({ ok: true, sent, failed, removedStale }, 200, corsHeaders);
    } catch (err) {
      return jsonResponse(
        { error: 'Push failed', detail: String(err?.message || err) },
        500,
        corsHeaders
      );
    }
  }
};

function jsonResponse(data, status, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...extraHeaders
    }
  });
}

async function verifyFirebaseIdToken(idToken) {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_WEB_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken })
    }
  );
  if (!res.ok) return null;
  const data = await res.json();
  return data?.users?.[0]?.localId || null;
}

async function readRecipientTokens(projectId, uid, accessToken) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/fcmTokens/${encodeURIComponent(uid)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  if (res.status === 404) return [];
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Firestore read failed (${res.status}): ${txt}`);
  }
  const doc = await res.json();
  const values = doc?.fields?.tokens?.arrayValue?.values;
  if (!Array.isArray(values)) return [];
  return values.map((v) => v?.stringValue).filter((t) => typeof t === 'string' && t.length > 0);
}

async function writeRecipientTokens(projectId, uid, accessToken, tokens) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/fcmTokens/${encodeURIComponent(uid)}?updateMask.fieldPaths=tokens&updateMask.fieldPaths=updatedAt`;
  const body = {
    fields: {
      tokens: {
        arrayValue: {
          values: tokens.map((t) => ({ stringValue: t }))
        }
      },
      updatedAt: {
        timestampValue: new Date().toISOString()
      }
    }
  };
  await fetch(url, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
}

async function sendFcmMessage(projectId, accessToken, token, title, body, senderId, appUrl) {
  const webpush = {
    headers: {
      Urgency: 'high', // Wakes closed Android Chrome PWAs immediately
      TTL: '86400'     // Holds for 24h if recipient's mobile data is briefly off
    },
    notification: {
      title,
      body,
      tag: 'private-chat-msg',
      renotify: true
    }
  };

  // FCM HTTP v1 strictly requires absolute https:// URLs for fcm_options.link & icons.
  if (appUrl && appUrl.startsWith('https://')) {
    webpush.fcm_options = { link: appUrl };
    try {
      const iconUrl = new URL('./icon.svg', appUrl).href;
      webpush.notification.icon = iconUrl;
      webpush.notification.badge = iconUrl;
    } catch {
      // Ignore malformed APP_URL
    }
  }

  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      message: {
        token,
        notification: { title, body },
        data: {
          type: 'new_message',
          senderId,
          title,
          body,
          url: './index.html'
        },
        webpush
      }
    })
  });

  if (res.ok) return { ok: true, stale: false };

  let errJson = {};
  try {
    errJson = await res.json();
  } catch {
    errJson = {};
  }
  const details = Array.isArray(errJson?.error?.details) ? errJson.error.details : [];
  const fcmCode = details.find((d) => d?.errorCode)?.errorCode || '';
  const stale =
    res.status === 404 ||
    fcmCode === 'UNREGISTERED' ||
    fcmCode === 'SENDER_ID_MISMATCH';

  return { ok: false, stale };
}

// ---------- Google OAuth2 Service Account JWT (Web Crypto API) ----------
async function getGoogleAccessToken(serviceAccount) {
  const nowMs = Date.now();
  if (cachedAccessToken && nowMs < cachedTokenExpiryMs) {
    return cachedAccessToken;
  }

  const nowSec = Math.floor(nowMs / 1000);
  const header = base64UrlEncodeJson({ alg: 'RS256', typ: 'JWT' });
  const claimSet = base64UrlEncodeJson({
    iss: serviceAccount.client_email,
    scope: OAUTH_SCOPE,
    aud: 'https://oauth2.googleapis.com/token',
    iat: nowSec,
    exp: nowSec + 3600
  });

  const unsignedJwt = `${header}.${claimSet}`;
  const key = await importPrivateKey(serviceAccount.private_key);
  const sigBuf = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(unsignedJwt)
  );
  const signedJwt = `${unsignedJwt}.${base64UrlEncodeBytes(new Uint8Array(sigBuf))}`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${signedJwt}`
  });

  if (!tokenRes.ok) {
    const txt = await tokenRes.text();
    throw new Error(`OAuth2 token exchange failed (${tokenRes.status}): ${txt}`);
  }

  const tokenData = await tokenRes.json();
  cachedAccessToken = tokenData.access_token;
  cachedTokenExpiryMs = nowMs + ((tokenData.expires_in || 3600) - 120) * 1000;
  return cachedAccessToken;
}

async function importPrivateKey(pem) {
  const cleaned = pem
    .replace('-----BEGIN PRIVATE KEY-----', '')
    .replace('-----END PRIVATE KEY-----', '')
    .replace(/\s+/g, '');
  const binary = atob(cleaned);
  const der = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) der[i] = binary.charCodeAt(i);

  return crypto.subtle.importKey(
    'pkcs8',
    der.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

function base64UrlEncodeJson(obj) {
  return base64UrlEncodeBytes(new TextEncoder().encode(JSON.stringify(obj)));
}

function base64UrlEncodeBytes(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
