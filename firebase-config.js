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
  apiKey: "PASTE_API_KEY_HERE",
  authDomain: "PASTE_PROJECT_ID.firebaseapp.com",
  projectId: "PASTE_PROJECT_ID",
  storageBucket: "PASTE_PROJECT_ID.appspot.com",
  messagingSenderId: "PASTE_SENDER_ID",
  appId: "PASTE_APP_ID"
};

// The two allowed user IDs (UIDs) go in firestore.rules, not here.
