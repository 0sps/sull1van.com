(function (root) {
    'use strict';

    // The production publisher also uses these checks and the same canonical JSON.
    const CACHE_KEY = 'seans-log:workout-c7be0:exercises:v1';

    function validateExercises(exercises) {
        if (!exercises || typeof exercises !== 'object' || Array.isArray(exercises) || !Object.keys(exercises).length) {
            throw new Error('Empty or invalid exercise catalog.');
        }
        for (const [id, entry] of Object.entries(exercises)) {
            if (!/^ex\d+$/.test(id) || typeof entry?.name !== 'string' || !entry.name.trim()
                || !Array.isArray(entry.muscles) || !entry.muscles.every(value => typeof value === 'string')
                || !Number.isFinite(entry.multiplier) || entry.multiplier <= 0
                || ['category', 'equipment', 'instructions', 'notes', 'exportName', '1repmaxformula', 'oneRepMaxFormula']
                    .some(key => key in entry && typeof entry[key] !== 'string')) {
                throw new Error('Invalid exercise entry: ' + id);
            }
        }
    }

    function canonicalJSON(exercises) {
        return JSON.stringify(exercises, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
    }

    function validateMetadata(data) {
        if (data?.schemaVersion !== 1 || !Number.isSafeInteger(data.revision) || data.revision < 1
            || !Number.isSafeInteger(data.exerciseCount) || data.exerciseCount < 1 || !/^[a-f0-9]{64}$/.test(data.hash)) {
            throw new Error('Invalid exercise catalog metadata.');
        }
    }

    async function verify(data) {
        validateMetadata(data);
        validateExercises(data.exercises);
        const bytes = new TextEncoder().encode(canonicalJSON(data.exercises));
        const digest = await root.crypto.subtle.digest('SHA-256', bytes);
        const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
        if (hash !== data.hash || Object.keys(data.exercises).length !== data.exerciseCount) {
            throw new Error('Exercise catalog failed its integrity check.');
        }
        return data;
    }

    let readServer, current, pending;
    function configure({ db, doc, getDocFromServer }) {
        readServer = async id => {
            const snapshot = await getDocFromServer(doc(db, 'exercises', id));
            if (!snapshot.exists()) throw new Error('Missing exercises/' + id);
            return snapshot.data();
        };
    }

    async function readCache() {
        try {
            const raw = root.localStorage.getItem(CACHE_KEY);
            return raw ? await verify(JSON.parse(raw)) : null;
        } catch (error) {
            console.warn('Ignoring unusable exercise cache.', error);
            return null;
        }
    }

    async function offlineCatalog() {
        // Only use an already installed fallback. Never fetch the site JSON at runtime.
        const response = await root.caches?.match(new URL('exercises.json', root.location.href).href);
        if (!response?.ok) return null;
        const { _catalog, lastUpdatedDate, ...exercises } = await response.json();
        if (!_catalog) {
            // Development builds and the previous worker have no verified revision.
            if (current) return null;
            validateExercises(exercises);
            return { revision: 0, exercises };
        }
        if (current && current.revision >= _catalog.revision) return null;
        return verify({ ..._catalog, exercises });
    }

    async function latest() {
        if (root.navigator.onLine === false) return offlineCatalog();
        try {
            // A deployment may land between the metadata and catalog reads.
            for (let attempt = 0; attempt < 2; attempt++) {
                const meta = await readServer('metadata');
                validateMetadata(meta);
                if (current && (current.revision > meta.revision ||
                    (current.revision === meta.revision && current.hash === meta.hash))) return null;
                const catalog = await readServer('catalog');
                if (catalog.revision === meta.revision && catalog.schemaVersion === meta.schemaVersion) {
                    return verify({ schemaVersion: 1, revision: meta.revision, hash: meta.hash,
                        exerciseCount: meta.exerciseCount, exercises: catalog.exercises });
                }
            }
            throw new Error('Exercise catalog changed during refresh.');
        } catch (error) {
            if (root.navigator.onLine === false || error.code === 'unavailable') return offlineCatalog();
            throw error;
        }
    }

    function showCatalog(data) {
        current = data;
        root.dispatchEvent(new CustomEvent('exercises-updated', { detail: data.exercises }));
    }

    async function refresh() {
        try {
            const next = await latest();
            if (next) {
                // Recheck persistent storage in case another tab finished first.
                const saved = await readCache();
                const selected = saved && saved.revision > next.revision ? saved : next;
                if (current && current.revision > selected.revision) return current.exercises;
                if (selected === next && next.revision > 0) {
                    try { root.localStorage.setItem(CACHE_KEY, JSON.stringify(next)); }
                    catch (error) { console.warn('Exercise catalog is available for this session only.', error); }
                }
                showCatalog(selected);
            }
        } catch (error) {
            if (!current) throw error;
            console.warn('Keeping the saved exercise catalog.', error);
        }
        if (!current) throw new Error('Connect to the internet to download the exercise library.');
        return current.exercises;
    }

    async function loadExercises({ waitForRefresh = false } = {}) {
        if (!current) {
            const saved = await readCache();
            current ??= saved;
        }
        if (!pending) pending = refresh().finally(() => { pending = null; });
        if (current && !waitForRefresh && root.navigator.onLine !== false) return current.exercises;
        return pending;
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { validateExercises, canonicalJSON, validateMetadata };
    } else {
        const resume = () => {
            if (current && !root.document.hidden) loadExercises().catch(error => console.warn(error));
        };
        root.addEventListener('storage', async event => {
            if (!current || event.key !== CACHE_KEY || !event.newValue) return;
            const saved = await readCache();
            if (saved && saved.revision > current.revision) showCatalog(saved);
        });
        root.addEventListener('online', resume);
        root.document.addEventListener('visibilitychange', resume);
        root.WorkoutConfig = Object.freeze({ configure, loadExercises });
    }
})(globalThis);
