/* ==========================================================================
   FIREBASE CONFIG
   Replace the placeholder values below with the config object from:
   Firebase Console → Project Settings → General → Your apps → SDK setup

   Required services (enable in Firebase Console):
   - Authentication → Sign-in method → Email/Password (enable it)
   - Firestore Database → Create database (start in production mode,
     then apply the security rules shown at the bottom of this file)
   ========================================================================== */

const firebaseConfig = {
  apiKey: "AIzaSyDUZA0n0Uv1Qt4OJFOB0RXVGKqUnl4y56I",
  authDomain: "smart-fire-detection-53bd7.firebaseapp.com",
  projectId: "smart-fire-detection-53bd7",
  storageBucket: "smart-fire-detection-53bd7.firebasestorage.app",
  messagingSenderId: "891517444710",
  appId: "1:891517444710:web:eaca99d93835e9a66903a7",
  measurementId: "G-7QTGPXNDTF"
};

firebase.initializeApp(firebaseConfig);

const auth = firebase.auth();
const db   = firebase.firestore();

/* ==========================================================================
   RECOMMENDED FIRESTORE SECURITY RULES
   (Paste into Firebase Console → Firestore → Rules)

   rules_version = '2';
   service cloud.firestore {
     match /databases/{database}/documents {

       // Live/historical sensor readings — any signed-in user may read;
       // only the app's own writes (client-side, authenticated) may write.
       match /readings/{readingId} {
         allow read:  if request.auth != null;
         allow create: if request.auth != null;
         allow update, delete: if false; // readings are immutable
       }

       // Alert log — same pattern, immutable once written
       match /alerts/{alertId} {
         allow read:  if request.auth != null;
         allow create: if request.auth != null;
         allow update: if request.auth != null
                        && request.resource.data.acknowledgedBy == request.auth.uid;
         allow delete: if false;
       }
     }
   }
   ========================================================================== */
