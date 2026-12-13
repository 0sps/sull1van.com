const CONFIG_CACHE_TTL = 7 * 24 * 60 * 60 * 1000;

// App-managed config cache. This is intentionally separate from workoutProgress,
// which is the unsaved workout draft cache and keeps its own 48-hour lifecycle.
function getUserConfigCacheKey(configId) {
    const email = (window.currentUser?.email || '').trim().toLowerCase();
    return `seans-log:user-config:${email}:${configId}:v1`;
}

function readCachedUserConfig(configId) {
    try {
        const raw = localStorage.getItem(getUserConfigCacheKey(configId));
        if (!raw) return null;
        const cached = JSON.parse(raw);
        if (!cached || typeof cached.cachedAt !== 'number' || cached.data === undefined) return null;
        return {
            data: cached.data,
            isFresh: Date.now() - cached.cachedAt < CONFIG_CACHE_TTL
        };
    } catch (error) {
        console.warn(`Ignoring invalid cached config for ${configId}:`, error);
        return null;
    }
}

function writeCachedUserConfig(configId, data) {
    try {
        localStorage.setItem(getUserConfigCacheKey(configId), JSON.stringify({
            cachedAt: Date.now(),
            data
        }));
    } catch (error) {
        console.warn(`Could not cache config for ${configId}:`, error);
    }
}

async function fetchSeedConfig(jsonPath) {
    const response = await fetch(jsonPath);
    if (!response.ok) throw new Error(`Failed to load ${jsonPath}: HTTP ${response.status}`);
    return response.json();
}

// Marker error so callers can distinguish "someone else has a newer copy"
// from a generic network/permission failure.
class StaleWriteError extends Error {
    constructor() { super('STALE_WRITE'); this.name = 'StaleWriteError'; this.isStaleWrite = true; }
}

// A retry must compare the fresh server document to the originally loaded version.
// Only publish the new revision to the caller after the transaction commits.
async function commitWorkout(firebase, log, { requireExisting = false, remove = false } = {}) {
    if (!firebase.firebaseRunTransaction || !firebase.firebaseDb) {
        throw new Error('Transactional workout saving is unavailable. Reload and try again.');
    }
    const ref = firebase.getWorkoutDocRef(log.id);
    const revision = Number.isInteger(log.revision) ? log.revision : null;
    const updatedAt = log.updatedAt || null;
    const nextUpdatedAt = new Date().toISOString();
    const nextRevision = await firebase.firebaseRunTransaction(firebase.firebaseDb, async tx => {
        const snap = await tx.get(ref);
        const remote = snap.exists() ? snap.data() : null;
        const remoteRevision = Number.isInteger(remote?.revision) ? remote.revision : null;
        if (remote) {
            if (revision !== remoteRevision || (revision === null && (remote.updatedAt || null) !== updatedAt)) {
                throw new StaleWriteError();
            }
        } else if (remove || requireExisting || revision !== null || updatedAt !== null) {
            throw new StaleWriteError();
        }

        if (remove) {
            tx.delete(ref);
            return;
        }
        const next = (remoteRevision || 0) + 1;
        tx.set(ref, { ...log, revision: next, updatedAt: nextUpdatedAt });
        return next;
    });
    if (!remove) {
        log.revision = nextRevision;
        log.updatedAt = nextUpdatedAt;
    }
}

// --- Local workout drafts ---
const DRAFT_TTL = 48 * 60 * 60 * 1000;

function createDraftStore({ getStorage, getProgressStorageKey, getPlan, getWorkoutData, getScheduledDraftKey }) {
    function getUnscheduledDrafts() {
        try {
            const saved = JSON.parse(getStorage().getItem(getProgressStorageKey()) || '{}');
            const scheduled = new Set(getPlan().schedule.map((_, day) => getScheduledDraftKey(day)));
            return Object.entries(saved)
                .filter(([key, draft]) => !scheduled.has(key) && draft.workout?.exercises?.length &&
                    Date.now() - draft.timestamp <= DRAFT_TTL &&
                    (Object.keys(draft.exerciseData || {}).length || draft.extraCreditExerciseIds?.length))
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
        } catch (error) {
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
    readCachedUserConfig, writeCachedUserConfig, fetchSeedConfig, commitWorkout, createDraftStore
};
