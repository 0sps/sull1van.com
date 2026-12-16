import { compareLogIds } from './workout-logic.js';
import { accountJournal } from './workout-storage.js';

// Only a complete server query can populate the snapshot. Firestore's
// in-memory fallback can look like an empty season on a cold offline launch.
export async function loadSeasonLogs(firebase, startDate, journal = accountJournal(firebase)) {
    const start = new Date(`${startDate}T00:00:00`).toISOString();
    const user = firebase.currentUser;
    const requestedAt = new Date().toISOString();
    const query = firebase.firebaseQuery(
        firebase.getWorkoutCollectionRef(),
        firebase.firebaseWhere('date', '>=', start),
        firebase.firebaseOrderBy('date', 'desc')
    );
    let logs, local, cached = false;
    try {
        const offline = firebase.navigator?.onLine === false;
        const snapshot = offline && journal ? null : await firebase.firebaseGetDocs(query);
        if (!snapshot || snapshot.metadata?.fromCache) throw Object.assign(new Error('Offline'), { code: 'unavailable' });
        logs = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    } catch (error) {
        if (!journal || !['unavailable', 'deadline-exceeded', 'network-request-failed'].includes(error.code)) throw error;
        local = await journal();
        if (local.season?.startDate !== startDate) throw error;
        logs = local.season.logs;
        cached = true;
    }
    if (firebase.currentUser !== user) throw new Error('Account changed while loading workouts.');
    if (journal && !cached) {
        try {
            local = await journal(data => {
                // Do not replace a locally acknowledged write with an older in-flight read.
                if (data.season?.startDate === startDate && data.season.savedAt > requestedAt) {
                    logs = data.season.logs;
                    return;
                }
                if (data.season && data.season.startDate !== startDate) data.previous = data.season;
                data.season = { startDate, savedAt: requestedAt, logs };
            });
        } catch (error) {
            // Read queued workouts even if the new snapshot exceeds the quota.
            console.warn('Could not store workout history on this device.', error);
            local = await journal().catch(() => null);
        }
    }
    if (firebase.currentUser !== user) throw new Error('Account changed while loading workouts.');
    const pending = local?.pending || [];
    firebase.workoutHistoryStatus = { cached, pending: pending.length, backedUp: !!local?.season };
    for (const { log } of pending) {
        if (!logs.some(entry => compareLogIds(entry.id, log.id))) logs = withSeasonLog(logs, log, startDate);
    }
    return logs;
}

export function withoutSeasonLog(logs, id) {
    return logs.filter(log => !compareLogIds(log.id, id));
}

// Publish a new array after a successful commit. The rest of the season is already sorted.
export function withSeasonLog(logs, log, startDate) {
    const next = withoutSeasonLog(logs, log.id);
    const time = Date.parse(log.date);
    if (!startDate || !(time >= Date.parse(`${startDate}T00:00:00`))) return next;
    const index = next.findIndex(entry => Date.parse(entry.date) < time);
    next.splice(index === -1 ? next.length : index, 0, log);
    return next;
}
