import { compareLogIds } from './workout-logic.js';

// Both pages read one complete season, ordered newest first. Recent is a view of it.
export async function loadSeasonLogs(firebase, startDate) {
    const start = new Date(`${startDate}T00:00:00`).toISOString();
    const query = firebase.firebaseQuery(
        firebase.getWorkoutCollectionRef(),
        firebase.firebaseWhere('date', '>=', start),
        firebase.firebaseOrderBy('date', 'desc')
    );
    const snapshot = await firebase.firebaseGetDocs(query);
    return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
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
