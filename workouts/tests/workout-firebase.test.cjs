const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');

test('workout pages guard access and update the profile once per sign-in across page restores', async t => {
    const writes = [], saved = new Map(), auth = {};
    const sdk = {
        initializeApp: config => config, getAuth: () => auth, getFirestore: () => ({}),
        onAuthStateChanged: (_, observe) => { auth.observe = observe; },
        signOut: async () => { auth.currentUser = null; },
        doc: (ref, ...parts) => [typeof ref === 'string' ? ref : '', ...parts].filter(Boolean).join('/'),
        collection: (_, ...parts) => parts.join('/'),
        setDoc: async (ref, data) => writes.push({ ref, data }),
        getDocFromServer() {}, getDoc() {}, getDocs() {}, query() {}, where() {}, orderBy() {}, runTransaction() {}
    };
    // Link the real browser modules against a local SDK stub. No network access.
    const hooks = registerHooks({
        resolve(specifier, context, next) {
            if (!specifier.startsWith('https://www.gstatic.com/firebasejs/')) return next(specifier, context);
            const source = 'export const { ' + Object.keys(sdk).join(', ') + ' } = globalThis.mockWorkoutSdk;';
            return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
        }
    });
    t.after(() => hooks.deregister());
    const globals = {
        mockWorkoutSdk: sdk,
        window: { location: { hostname: 'localhost' }, WorkoutConfig: { configure() {} } },
        document: { getElementById: () => ({}) },
        localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) }
    };
    for (const [key, value] of Object.entries(globals)) {
        const original = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { value, configurable: true });
        t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
    }
    const { startWorkoutPage, getWorkoutDocRef } = await import('../js/workout-firebase.js');
    let starts = 0;
    const start = () => startWorkoutPage(() => starts++, { redirect: 'progression.html' });
    start();
    await auth.observe(null);
    assert.equal(window.location.href, 'index.html?redirect=progression.html');
    const user = { uid: 'user', email: '  SSPSFUL@gmail.com ', metadata: { lastSignInTime: '2026-12-01T10:00:00Z' } };
    await auth.observe({ ...user, emailVerified: false });
    assert.equal(window.location.href, 'index.html?unauthorized=1');
    assert.equal(starts, 0);
    assert.equal(writes.length, 0);
    auth.currentUser = { ...user, emailVerified: true };
    await auth.observe(auth.currentUser);
    start();
    await auth.observe(auth.currentUser);
    assert.equal(starts, 2);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].ref, 'users/sspsful@gmail.com');
    assert.equal(getWorkoutDocRef(42), 'users/sspsful@gmail.com/workouts/42');
    auth.currentUser.metadata.lastSignInTime = '2026-12-02T10:00:00Z';
    await auth.observe(auth.currentUser);
    assert.equal(writes.length, 2);
    assert.equal(writes[1].data.lastLoginAt, '2026-12-02T10:00:00.000Z');
});
