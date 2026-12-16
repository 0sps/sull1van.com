import { app, auth, emailKey, isOwner, onAuthStateChanged, signOut } from './workout-auth.js';
import {
    getFirestore, getDocFromServer, collection, doc, getDoc, getDocs, setDoc,
    query, where, orderBy, runTransaction
} from 'https://www.gstatic.com/firebasejs/11.2.0/firebase-firestore.js';

export { runTransaction };
export const db = getFirestore(app);
export const getWorkoutCollectionRef = () => collection(db, 'users', emailKey(auth.currentUser), 'workouts');
export const getWorkoutDocRef = id => doc(getWorkoutCollectionRef(), String(id));
export const getUserConfigDocRef = id => doc(db, 'users', emailKey(auth.currentUser), 'config', id);

async function updateProfile(user) {
    // Firebase restores the same sign-in on each page. Record it only after a successful write.
    const email = emailKey(user);
    const key = 'seans-log:last-sign-in:' + user.uid;
    const time = Date.parse(user.metadata?.lastSignInTime);
    const lastLoginAt = new Date(Number.isFinite(time) ? time : Date.now()).toISOString();
    try {
        if (localStorage.getItem(key) === lastLoginAt) return;
    } catch { /* Storage is optional. */ }

    await setDoc(doc(db, 'users', email), {
        email, displayName: user.displayName || '', photoURL: user.photoURL || '', lastLoginAt
    }, { merge: true });
    try { localStorage.setItem(key, lastLoginAt); } catch { /* Retry on the next page. */ }
}

export async function logout() {
    await signOut(auth);
    window.location.href = 'index.html';
}

export function startWorkoutPage(ready, { redirect, unauthorized } = {}) {
    window.WorkoutConfig.configure({ db, doc, getDocFromServer });
    // The logger and dashboard also have classic scripts and inline handlers.
    Object.assign(window, {
        firebaseDb: db, firebaseGetDoc: getDoc, firebaseGetDocs: getDocs,
        firebaseSetDoc: setDoc, firebaseRunTransaction: runTransaction,
        firebaseQuery: query, firebaseWhere: where, firebaseOrderBy: orderBy,
        getWorkoutCollectionRef, getWorkoutDocRef, getUserConfigDocRef, logout
    });
    return onAuthStateChanged(auth, async user => {
        if (!isOwner(user)) {
            window.currentUser = null;
            window.firebaseReady = false;
            if (!user) {
                window.location.href = redirect ? 'index.html?redirect=' + redirect : 'index.html';
            } else if (unauthorized) {
                window.location.href = unauthorized;
            } else {
                await signOut(auth);
                window.location.href = 'index.html?unauthorized=1';
            }
            return;
        }
        window.currentUser = user;
        document.getElementById('userEmail').textContent = user.email;
        const avatar = document.getElementById('userAvatar');
        if (avatar) avatar.src = user.photoURL || '';
        updateProfile(user).catch(error => console.warn('Could not update user profile metadata:', error));
        return ready();
    });
}
