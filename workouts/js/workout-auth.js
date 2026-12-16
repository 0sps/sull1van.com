import { initializeApp } from "https://www.gstatic.com/firebasejs/11.2.0/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/11.2.0/firebase-auth.js";
export { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/11.2.0/firebase-auth.js";

const firebaseConfig = {
    apiKey: "AIzaSyCGi3JKROngwpfXWqLIwRLrt1u3FEA7eNc",
    authDomain: window.location.hostname === 'sull1van.com' ? 'sull1van.com' : 'workout-c7be0.firebaseapp.com',
    projectId: "workout-c7be0",
    storageBucket: "workout-c7be0.firebasestorage.app",
    messagingSenderId: "625595909146",
    appId: "1:625595909146:web:c9808282e5a4c3ad0cbda3"
};

export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);

export function emailKey(user) {
    return (user?.email || '').trim().toLowerCase();
}

export function isOwner(user) {
    return emailKey(user) === 'sspsful@gmail.com' && user.emailVerified;
}
