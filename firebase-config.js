// ============================================================
// Firebase configuration
// ============================================================
// 1. Go to https://console.firebase.google.com
// 2. Select your project
// 3. Project Overview (gear icon) -> Project settings
// 4. Scroll to "Your apps" -> Web app -> copy the config object
// 5. Paste the values below (replace the placeholder strings)
// ============================================================

export const firebaseConfig = {
  apiKey: "AIzaSyDiJqhvrjYBnss5cgMoomugucQIEhPJ5wQ",
  authDomain: "cloud-native-practical-509908.firebaseapp.com",
  projectId: "cloud-native-practical-509908",
  storageBucket: "cloud-native-practical-509908.appspot.com",
  messagingSenderId: "797136502539",
  appId: "1:797136502539:web:00a18251881b83483eac0e"
};

// Web Push VAPID key (required for background notifications via FCM):
// Firebase Console -> Project settings -> Cloud Messaging
// -> Web Push certificates -> Generate key pair -> paste the Public key here.
export const VAPID_KEY = "BOvYN08dvSUENY0NFip1AOhpGzCYBJZ_P7aytrxczRlvoq_0fkpVhmFlAYRgokpLnUJ-F-13inyNHELHLU_T8xk";

// Free no-card Cloudflare Worker URL that sends FCM push notifications:
// Deploy cloudflare-worker/worker.js on Cloudflare (free, no credit card)
// and paste its https://...workers.dev URL below.
export const PUSH_WORKER_URL = "https://billowing-king-bf4d.improvewithsunny.workers.dev";

// The two allowed user IDs (UIDs) go in firestore.rules and cloudflare-worker/worker.js.
