class StaleWriteError extends Error {
    constructor(remote) {
        super(remote ? 'Workout changed on another device. Reload before trying again.' : 'This workout no longer exists.');
        this.name = 'StaleWriteError';
        this.isStaleWrite = true;
        this.remote = remote;
    }
}

// Firestore maps need not preserve insertion order. An acknowledged retry may
// differ in completion time, but may never replace a different set or note.
export function sameSubmission(a, b) {
    function content({ revision, updatedAt, ...record }) {
        if (record.sessionId) {
            delete record.date;
            delete record.durationSeconds;
        }
        return JSON.stringify(record, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
    }
    return content(a) === content(b);
}

// Compare against the original version on every retry, even when the JSON
// editor changes the ID, revision, or timestamp in the proposed payload.
async function commitWorkout(firebase, log, {
    createOnly = false, requireExisting = false, remove = false, originalId = log.id, baseVersion = log
} = {}) {
    if (!firebase.firebaseRunTransaction || !firebase.firebaseDb) {
        throw new Error('Transactional workout saving is unavailable. Reload and try again.');
    }
    const ref = firebase.getWorkoutDocRef(originalId);
    const moving = !remove && String(originalId) !== String(log.id);
    const destination = moving ? firebase.getWorkoutDocRef(log.id) : ref;
    const revision = Number.isInteger(baseVersion.revision) ? baseVersion.revision : null;
    const updatedAt = baseVersion.updatedAt || null;
    const nextUpdatedAt = new Date().toISOString();
    const nextRevision = await firebase.firebaseRunTransaction(firebase.firebaseDb, async tx => {
        const snap = await tx.get(ref);
        const remote = snap.exists() ? snap.data() : null;
        const remoteRevision = Number.isInteger(remote?.revision) ? remote.revision : null;
        if (remote && createOnly) {
            if (sameSubmission(log, remote)) return remote;
            throw new StaleWriteError(remote);
        }
        if (remote) {
            if (revision !== remoteRevision || (revision === null && (remote.updatedAt || null) !== updatedAt)) {
                throw new StaleWriteError(remote);
            }
        } else if (remove || moving || requireExisting || revision !== null || updatedAt !== null) {
            throw new StaleWriteError(null);
        }

        if (remove) {
            tx.delete(ref);
            return;
        }
        if (moving && (await tx.get(destination)).exists()) {
            throw Object.assign(new Error('A workout already exists with that ID. Choose a different ID.'), {
                code: 'workout-id-taken'
            });
        }
        const next = (remoteRevision || 0) + 1;
        tx.set(destination, { ...log, revision: next, updatedAt: nextUpdatedAt });
        if (moving) tx.delete(ref);
        return next;
    });
    if (createOnly && typeof nextRevision === 'object') {
        Object.assign(log, nextRevision);
    } else if (!remove) {
        log.revision = nextRevision;
        log.updatedAt = nextUpdatedAt;
    }
}

// --- Local workout drafts ---
const DRAFT_TTL = 48 * 60 * 60 * 1000;

function createDraftStore({ getStorage, getProgressStorageKey, getPlan, getWorkoutData, getScheduledDraftKey, onStorageError }) {
    let failed = false;
    function getUnscheduledDrafts() {
        try {
            const saved = JSON.parse(getStorage().getItem(getProgressStorageKey()) || '{}');
            const scheduled = new Set(getPlan().schedule.map((_, day) => getScheduledDraftKey(day)));
            return Object.entries(saved)
                .filter(([key, draft]) => !scheduled.has(key) && draft.workout?.exercises?.length &&
                    Date.now() - draft.timestamp <= DRAFT_TTL &&
                    (draft.session?.startedAt || Object.keys(draft.exerciseData || {}).length || draft.extraCreditExerciseIds?.length))
                .map(([key, draft]) => ({ key, workout: draft.workout, day: draft.workoutDay }));
        } catch {
            return [];
        }
    }

    // One-time move of any pre-scoping global draft into the current user's key.
    function migrateLegacyProgressKey() {
        try {
            const legacy = getStorage().getItem('workoutProgress');
            if (legacy === null) return;
            const userKey = getProgressStorageKey();
            if (userKey !== 'workoutProgress' && getStorage().getItem(userKey) === null) {
                getStorage().setItem(userKey, legacy);
            }
            getStorage().removeItem('workoutProgress');
        } catch (e) { /* non-fatal */ }
    }

    function save(dayKey, draft) {
        try {
            const storage = getStorage();
            const key = getProgressStorageKey();
            let progress = {};
            try {
                const saved = JSON.parse(storage.getItem(key));
                if (saved && typeof saved === 'object' && !Array.isArray(saved) && !('workoutDay' in saved)) {
                    progress = saved;
                }
            } catch (error) {
                console.warn('Ignoring unreadable workout drafts:', error);
            }
            progress[dayKey] = { ...draft, timestamp: Date.now() };
            storage.setItem(key, JSON.stringify(progress));
            if (failed) onStorageError?.(false);
            failed = false;
            return true;
        } catch (error) {
            if (!failed) onStorageError?.(true);
            failed = true;
            console.error('Error saving workout progress:', error);
        }
    }

    // Older drafts used a day index or "lastGeneratedAt:day" and had no
    // workout snapshot. Recover the original lifts even if the plan has changed.
    function migrateDayDrafts(progress) {
        const legacy = Object.entries(progress).filter(([key, draft]) =>
            !draft.workout && /(?:^|:)[0-9]+$/.test(key));
        if (!legacy.length) return false;
        const days = getPlan().schedule.map((_, day) => getWorkoutData(day));
        // When several earlier rotations have drafts, prefer the latest edit.
        for (const [key, draft] of legacy.sort((a, b) => b[1].timestamp - a[1].timestamp)) {
            const oldDay = Number(key.split(':').pop());
            const prefix = oldDay + '_';
            const counts = draft.setCounts || {};
            const ids = [...new Set([...Object.keys(counts), ...Object.keys(draft.exerciseData || {})])]
                .filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length));
            const matches = days.map((_, i) => i).filter(i => days[i].exercises.length === ids.length &&
                days[i].exercises.every(ex => ids.includes(ex.exerciseId)));
            const day = matches.includes(oldDay) ? oldDay : matches.length === 1 ? matches[0] : null;
            const sameMode = key.includes(':') === !!getPlan().cycleLengthDays;
            const target = sameMode && day !== null ? getScheduledDraftKey(day) : null;
            draft.workoutDay = oldDay;
            if (target && !progress[target]) {
                draft.workout = days[day];
                progress[target] = draft;
                delete progress[key];
            } else {
                draft.workout = {
                    name: `Day ${oldDay + 1}`, subtitle: 'Previous plan',
                    exercises: ids.map(id => ({ exerciseId: id, sets: Number(counts[prefix + id]) || 3 }))
                };
            }
        }
        return true;
    }

    function load(dayKey, currentWorkoutDay) {
        try {
            migrateLegacyProgressKey();
            const saved = getStorage().getItem(getProgressStorageKey());
            if (!saved) return null;
            let allProgress = JSON.parse(saved);

            // Handle legacy format (single workout object)
            if (allProgress.hasOwnProperty('workoutDay')) {
                const legacyData = allProgress;
                allProgress = {};

                // Migrate string days to indices if needed
                if (typeof legacyData.workoutDay === 'string') {
                    const legacyMap = { 'day1': 0, 'day2': 1, 'day3': 2, 'rest': 3, 'day4': 4, 'day5': 5, 'day6': 6 };
                    legacyData.workoutDay = legacyMap[legacyData.workoutDay] ?? legacyData.workoutDay;
                }
                allProgress[legacyData.workoutDay] = {
                    workoutDay: legacyData.workoutDay,
                    exerciseData: legacyData.exerciseData,
                    setCounts: legacyData.setCounts,
                    extraCreditExerciseIds: legacyData.extraCreditExerciseIds,
                    completedExercises: legacyData.completedExercises || {},
                    prResults: legacyData.prResults || {},
                    timestamp: legacyData.timestamp
                };
                getStorage().setItem(getProgressStorageKey(), JSON.stringify(allProgress));
            }

            const now = Date.now();
            let hasChanges = false;

            // GC old items (> 48h)
            for (const day in allProgress) {
                if (now - allProgress[day].timestamp > DRAFT_TTL) {
                    delete allProgress[day];
                    hasChanges = true;
                }
            }

            if (migrateDayDrafts(allProgress)) hasChanges = true;

            if (hasChanges) {
                if (Object.keys(allProgress).length === 0) {
                    getStorage().removeItem(getProgressStorageKey());
                } else {
                    getStorage().setItem(getProgressStorageKey(), JSON.stringify(allProgress));
                }
            }

            const currentData = allProgress[dayKey];
            if (!currentData) return null;
            // Exercise keys include the original day number, including bonus rows.
            const remap = values => Object.fromEntries(Object.entries(values || {}).map(([key, value]) =>
                [key.replace(/^(bonus_)?[0-9]+_/, (_, bonus) => `${bonus || ''}${currentWorkoutDay}_`), value]));
            return {
                ...(currentData.session ? { session: currentData.session } : {}),
                exerciseData: remap(currentData.exerciseData),
                setCounts: remap(currentData.setCounts),
                extraCreditExerciseIds: Array.isArray(currentData.extraCreditExerciseIds) ? currentData.extraCreditExerciseIds : [],
                completedExercises: remap(currentData.completedExercises),
                prResults: remap(currentData.prResults)
            };
        } catch (error) {
            console.error('Error loading workout progress:', error);
            return null;
        }
    }

    function getStoredDraft(dayKey) {
        try {
            const saved = getStorage().getItem(getProgressStorageKey());
            return saved ? JSON.stringify(JSON.parse(saved)[dayKey]) : undefined;
        } catch {
            return undefined;
        }
    }

    function clearWorkoutProgress(dayKey, submittedDraft) {
        try {
            const key = getProgressStorageKey();
            const saved = getStorage().getItem(key);
            if (!saved) return;
            const allProgress = JSON.parse(saved);
            // Another tab can still write a draft while the card is locked.
            if (JSON.stringify(allProgress[dayKey]) !== submittedDraft) return;

            if (allProgress[dayKey]) {
                delete allProgress[dayKey];
                if (Object.keys(allProgress).length === 0) {
                    getStorage().removeItem(key);
                } else {
                    getStorage().setItem(key, JSON.stringify(allProgress));
                }
            }
        } catch (e) {
            console.error('Error clearing workout progress:', e);
        }
    }

    return { save, load, getUnscheduledDrafts, getStoredDraft, clearWorkoutProgress };
}

export {
    commitWorkout, createDraftStore
};

// Store one atomic record per account. Acknowledging an upload advances the
// season snapshot and removes its queued copy in the same disk transaction.
// This path runs on history reads and completed workouts, never per keystroke.
export function accountJournal(firebase) {
    const user = firebase.currentUser;
    const key = user?.uid || user?.email?.trim().toLowerCase();
    if (!key) return null;
    let idb;
    try { idb = firebase.indexedDB; } catch { return null; }
    if (!idb) return null;

    return change => new Promise((resolve, reject) => {
        const request = idb.open('seans-log:workouts:v1', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('accounts');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const db = request.result;
            try {
                const tx = db.transaction('accounts', change ? 'readwrite' : 'readonly');
                const store = tx.objectStore('accounts');
                const read = store.get(key);
                let data;
                tx.oncomplete = () => resolve(data);
                tx.onabort = () => reject(tx.error);
                read.onsuccess = () => {
                    try {
                        data = read.result || { pending: [] };
                        if (change) {
                            change(data);
                            store.put(data, key);
                        }
                    } catch (error) {
                        reject(error);
                        tx.abort();
                    }
                };
            } catch (error) {
                reject(error);
            } finally {
                db.close();
            }
        };
    });
}
