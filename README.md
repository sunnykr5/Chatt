# Private 1-to-1 Chat

A tiny, private chat app for exactly two people. Plain HTML + CSS + vanilla JS, Firebase (free Spark plan) for accounts and message storage, and end-to-end encryption in the browser. Every message self-destructs 1 hour after it is sent.

No frameworks, no npm, no build step. The whole app is the files in this folder.

---

## What you get

- **Login** with email + password (Firebase Auth). No signup page — you create both accounts yourself.
- **One shared chat screen**, text only, max 2000 characters per message.
- **End-to-end encryption (AES-GCM 256-bit)** using the browser Web Crypto API. The key comes from a shared passphrase you both type on your own device. Firebase only ever sees ciphertext.
- **Auto-delete:** messages are hidden the moment they expire and deleted from Firestore by whichever app is open, checked every 60 seconds.
- **PWA:** installable on your phone's home screen, opens full screen, works offline for the app shell.
- **Dark, mobile-first design**, one accent color.

---

## 1. Create the Firebase project

1. Go to <https://console.firebase.google.com> and click **Add project**.
2. Name it anything, disable Google Analytics (recommended — you want as little telemetry as possible).
3. The free **Spark plan** is all you need. Do **not** add a billing account; nothing here requires it.

## 2. Enable Email/Password auth

1. Console → **Build → Authentication → Get started**.
2. Under **Sign-in method**, enable **Email/Password** (leave "Email link" off).

## 3. Create your two users

There is no signup page by design.

1. Console → **Authentication → Users → Add user**.
2. Create an account for yourself (e.g. `you@example.com` + a strong password).
3. Create a second account for the other person.
4. Copy each account's **User UID** (click the user to see it) — you need both for the security rules.

## 4. Create the Firestore database

1. Console → **Build → Firestore Database → Create database**.
2. Choose **Start in production mode** (locked down), any region near you.
3. Do **not** add any TTL policies — this app handles expiry itself on the free plan.

## 5. Add display names

1. Firestore → **Start collection**: collection ID `users`.
2. Add a document with **document ID = UID** of user 1, field `name` (string) = their display name.
3. Repeat for user 2.

## 6. Paste your web config

1. Console → **Project settings (gear icon)** → scroll to **Your apps** → **Web** (`</>`).
2. Register the app (any nickname, no hosting needed yet).
3. Copy the `firebaseConfig` object it shows.
4. Open **`firebase-config.js`** and replace the placeholder values with your real ones. That is the only place config goes.

## 7. Deploy the security rules

1. Open **`firestore.rules`** and replace `PASTE_YOUR_UID_1` and `PASTE_YOUR_UID_2` with the two UIDs from step 3.
2. Console → **Firestore Database → Rules**, paste the file's contents, click **Publish**.
   (Or, if you use the Firebase CLI: `firebase deploy --only firestore:rules`.)

These rules mean only your two accounts can read or write anything. Everyone else, including anonymous visitors, gets denied.

## 8. Host it

Everything is static, so any static host works.

**Netlify (drag & drop):**

1. Go to <https://app.netlify.com/drop>.
2. Drag this whole folder onto the page.
3. Your app is live at the URL it gives you. (For a permanent address, sign up free and claim a subdomain.)

**GitHub Pages:**

1. Create a repo, push these files to it.
2. Repo **Settings → Pages → Source: deploy from branch**, pick `main`, root, save.
3. The site appears at `https://<username>.github.io/<repo>/` (free, no card).

Firebase Hosting also works (`firebase deploy`), but the two options above need no CLI.

## 9. Share the passphrase safely

On each phone: open the app, sign in, and type the **same** shared passphrase. It is never sent to Firebase and never stored anywhere — it only lives in the tab's memory until you press **Lock** or reload.

How to agree on it without leaking it through this app:

- **In person:** say it out loud, or type it on one phone while the other person watches.
- **On a different channel:** a phone call, Signal, WhatsApp, or a piece of paper. Never send it inside this chat app — that defeats the point (and the channel you send it on would then know it).
- Make it long and random: 4-6 unrelated words is good (`river-tin-morning-kettle`), a diceware-style passphrase is better.

If one of you types a different passphrase, that person's screen will show **"Unable to decrypt"** under the other's messages. Re-lock and re-enter the agreed passphrase.

### Lock button

Pressing **Lock** (top right) forgets the key and hides the chat. You'll be asked for the passphrase again — that's normal, it's the point of the button.

---

## How the encryption works

- Both devices derive the same AES-256-GCM key from the shared passphrase using **PBKDF2-SHA256, 200,000 iterations**, with a fixed salt compiled into the code (the salt is public by design; the passphrase is the secret).
- Every message is encrypted in the browser with a fresh random 12-byte IV. Only `ciphertext` (base64) and `iv` (base64) are written to Firestore, plus `senderId`, `senderName`, `createdAt`, and `expiresAt` (metadata).
- Decryption happens locally before display. A message that fails to decrypt (wrong passphrase, corrupted data) shows as "Unable to decrypt" instead of crashing.
- There is **no server-side key storage, no key recovery, and no password reset**. Lose the passphrase = lose every message, past and future.

## How auto-delete works

- `expiresAt` is set to `createdAt + 60 minutes` when the message is written.
- The client hides any message whose `expiresAt` has passed — even mid-conversation, without a refresh.
- Every open app deletes expired messages from Firestore on load and every 60 seconds (query: `expiresAt <= now`, then delete each). No Cloud Functions, no TTL policy, no billing.
- The service worker only caches the app's own HTML/CSS/JS files — never Firestore traffic — so nothing encrypted can reappear from a cache, and decrypted text lives only in the DOM.

## The honest limits

Please read these — this app is private, not magic.

- **Firebase still sees metadata.** For each message Google can observe: who sent it (account), exactly when, the message size, and both accounts' login IPs and times. The *content* is unreadable ciphertext, but the *pattern* (who, when, how much) is visible to the provider.
- **Expired messages can linger in the database.** Deletion runs in whichever app is open. If **both** of you are offline (or neither opens the app for days), expired messages sit encrypted in Firestore until someone's app next loads and sweeps them. They're invisible in the app either way, but the ciphertext rows still exist until then.
- **Screenshots cannot be prevented.** Any phone can photograph or screenshot the decrypted chat. E2E encryption protects data in transit and at rest, not what's displayed on a screen.
- **Clock trust:** `expiresAt` is stamped from the sender's device clock. A wildly wrong phone clock shifts expiry by the same amount.
- **No forward secrecy:** one shared passphrase forever. If it's ever leaked, every message captured before the leak (e.g. in Firestore) becomes readable. Rotating the passphrase doesn't re-protect old ciphertexts — it only means new messages use the new key, and old ones will show "Unable to decrypt".
- **No push notifications** in v1 — the chat updates in real time only while open.
- **No analytics, no logging of message content.** Keep Google Analytics off in the Firebase project to preserve this.

## File map

| File | Purpose |
|---|---|
| `index.html` | Screens: login, passphrase, chat |
| `style.css` | Dark mobile-first theme |
| `app.js` | Auth, crypto, Firestore, real-time updates, expiry sweep |
| `firebase-config.js` | Your Firebase credentials (paste them here) |
| `manifest.json` + `icon.svg` | PWA install |
| `service-worker.js` | Offline app-shell cache (never caches messages) |
| `firestore.rules` | Access restricted to your two UIDs |
