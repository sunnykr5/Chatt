// ============================================================
// Cloud Function: send push notification on new chat message
//
// Privacy note: This function NEVER reads or sends message plaintext
// (the app is E2E-encrypted). It only sends senderName + a generic alert
// so the other user gets woken up when the app is closed and mobile data is on.
//
// Deploy:
//   cd functions
//   npm install
//   cd ..
//   firebase deploy --only firestore:rules,functions
// ============================================================

const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');
const logger = require('firebase-functions/logger');

initializeApp();

const db = getFirestore();
const messaging = getMessaging();

// Keep in sync with firestore.rules.
const CHAT_USER_UIDS = [
  'Xgcq4zsWMZhQL8iW7kwSmavxgNc2',
  'nkgPzsNqZ2T5G24rRob6ZgsIY8j2'
];

// Optional: set your deployed HTTPS app URL (e.g. "https://your-app.netlify.app/index.html")
// via environment variable APP_URL or directly below. Must start with https:// or be empty.
const APP_URL = process.env.APP_URL || '';

const STALE_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token'
]);

exports.sendMessageNotification = onDocumentCreated(
  {
    document: 'messages/{messageId}',
    maxInstances: 5
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const msg = snap.data();
    const senderId = msg?.senderId;

    if (!CHAT_USER_UIDS.includes(senderId)) {
      logger.warn('Ignoring message from unknown senderId', { senderId });
      return;
    }

    const recipients = CHAT_USER_UIDS.filter((uid) => uid !== senderId);
    const rawSenderName = typeof msg?.senderName === 'string' ? msg.senderName.trim() : '';
    const title = rawSenderName ? rawSenderName.slice(0, 60) : 'Private Chat';
    const body = 'New encrypted message';

    for (const recipientUid of recipients) {
      const tokenRef = db.collection('fcmTokens').doc(recipientUid);
      const tokenDoc = await tokenRef.get();
      const tokens = Array.isArray(tokenDoc.data()?.tokens)
        ? tokenDoc.data().tokens.filter((t) => typeof t === 'string' && t.length > 0)
        : [];

      if (tokens.length === 0) {
        logger.info('No FCM tokens registered for recipient', { recipientUid });
        continue;
      }

      const webpush = {
        headers: {
          Urgency: 'high', // Wakes closed Android Chrome PWAs immediately
          TTL: '86400'     // Keep for 24h if recipient's mobile data is briefly off
        },
        notification: {
          title,
          body,
          tag: 'private-chat-msg',
          renotify: true
        }
      };

      // FCM HTTP v1 strictly requires absolute https:// URLs for fcmOptions.link & icons.
      if (APP_URL.startsWith('https://')) {
        webpush.fcmOptions = { link: APP_URL };
        try {
          const iconUrl = new URL('./icon.svg', APP_URL).href;
          webpush.notification.icon = iconUrl;
          webpush.notification.badge = iconUrl;
        } catch {
          // Skip icon URL if APP_URL cannot be parsed
        }
      }

      const payload = {
        tokens,
        notification: {
          title,
          body
        },
        data: {
          type: 'new_message',
          messageId: event.params.messageId,
          senderId,
          title,
          body,
          url: './index.html'
        },
        webpush
      };

      const res = await messaging.sendEachForMulticast(payload);
      logger.info('Push notification sent', {
        recipientUid,
        successCount: res.successCount,
        failureCount: res.failureCount
      });

      // Clean up invalid / unregistered device tokens automatically.
      const invalidTokens = [];
      res.responses.forEach((resp, idx) => {
        if (!resp.success && STALE_TOKEN_CODES.has(resp.error?.code)) {
          invalidTokens.push(tokens[idx]);
        }
      });

      if (invalidTokens.length > 0) {
        await tokenRef.update({
          tokens: FieldValue.arrayRemove(...invalidTokens),
          updatedAt: FieldValue.serverTimestamp()
        });
        logger.info('Removed stale FCM tokens', { recipientUid, count: invalidTokens.length });
      }
    }
  }
);
