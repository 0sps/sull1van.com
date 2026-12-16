import { accountJournal, commitWorkout, sameSubmission } from './workout-storage.js';
import { withSeasonLog, withoutSeasonLog } from './workout-history.js';

// Workouts are accepted only after IndexedDB confirms the write or a server
// transaction commits. Replay uses the original document ID even after a crash.
export function createOutbox(firebase, { journal = accountJournal(firebase), changed, committed }) {
    const owner = firebase.currentUser;
    const active = new Map();
    let pending = [], storageError = !journal;
    const online = () => firebase.navigator?.onLine !== false;
    function assertOwner() {
        if (!owner || firebase.currentUser !== owner) throw new Error('Workout account changed.');
    }
    function publish() { changed({ pending, storageError, busy: active.size > 0 }); }
    async function readOrUpdate(change) {
        assertOwner();
        if (!journal) {
            publish();
            return null;
        }
        try {
            const data = await journal(change);
            assertOwner();
            pending = data.pending;
            if (change) storageError = false;
            return data;
        } catch (error) {
            if (!error?.isStaleWrite) storageError = true;
            throw error;
        } finally {
            publish();
        }
    }

    // Edits and deletions are confirmed online first. Keep the preceding
    // snapshot so an accidental change remains available in the export.
    async function backup(log, remove = false, replay = false) {
        await readOrUpdate(data => {
            if (replay) data.pending = data.pending.filter(entry => entry.log.id !== log.id);
            const season = data.season;
            if (!season) return;
            if (!replay) data.previous = season;
            const logs = remove ? withoutSeasonLog(season.logs, log.id)
                : withSeasonLog(season.logs, log, season.startDate);
            data.season = { startDate: season.startDate, savedAt: new Date().toISOString(), logs };
        });
    }

    async function send(log) {
        assertOwner();
        const saved = { ...log };
        try {
            firebase.WorkoutDate.assertNotFuture(saved.date);
            await commitWorkout(firebase, saved, { createOnly: true });
        } catch (error) {
            if (error?.isStaleWrite || ['permission-denied', 'invalid-argument', 'invalid-workout-date'].includes(error?.code)) {
                await readOrUpdate(data => {
                    const item = data.pending.find(entry => entry.log.id === log.id);
                    if (item) item.blocked = error.isStaleWrite ? 'conflict' : 'rejected';
                });
            }
            return;
        }
        await backup(saved, false, true);
        assertOwner();
        committed(saved);
        return saved;
    }
    function upload(log) {
        if (!active.has(log.id)) {
            active.set(log.id, send(log).catch(error => {
                console.warn('Workout retained for retry.', error);
            }).finally(() => { active.delete(log.id); publish(); }));
            publish();
        }
        return active.get(log.id);
    }
    async function submit(log) {
        assertOwner();
        firebase.WorkoutDate.assertNotFuture(log.date);
        let entry;
        try {
            if (!journal) throw new Error('Local workout storage unavailable.');
            const data = await readOrUpdate(data => {
                const existing = data.pending.find(item => item.log.id === log.id);
                if (!existing) data.pending.push({ log });
                else if (!sameSubmission(log, existing.log)) {
                    throw Object.assign(new Error('A different draft of this session is already pending.'), { isStaleWrite: true });
                }
            });
            entry = data.pending.find(item => item.log.id === log.id);
        } catch (error) {
            // A full disk must never produce a false local success.
            if (!online() || error?.isStaleWrite) throw error;
            assertOwner();
            await commitWorkout(firebase, log, { createOnly: true });
            return;
        }
        if (!online()) return;
        let timer;
        try {
            // If the radio is connected but the network is down, the durable
            // local save is already complete. Let the upload finish separately.
            const saved = await Promise.race([upload(entry.log), new Promise(resolve => {
                timer = setTimeout(resolve, 2500);
            })]);
            if (saved) Object.assign(log, saved);
        } finally {
            clearTimeout(timer);
        }
    }
    async function flush(manual = false) {
        await readOrUpdate();
        if (!online()) return;
        for (const entry of pending) {
            if (!entry.blocked || manual) await upload(entry.log);
        }
    }
    return { submit, flush, backup, readOrUpdate, isPending: id => pending.some(item => item.log.id === id) };
}

// The broader query runs only on an explicit export. Keep unsynced and
// conflicting copies separate from the server records in the same file.
export async function buildBackup(firebase, snapshot, local) {
    const owner = firebase.currentUser;
    if (!owner) throw new Error('Sign in to download a backup.');
    let scope = 'active-season', workouts = snapshot.workouts;
    if (firebase.navigator.onLine !== false) {
        try {
            const result = await firebase.firebaseGetDocs(firebase.getWorkoutCollectionRef());
            if (!result.metadata?.fromCache) {
                workouts = result.docs.map(doc => ({ ...doc.data(), id: doc.id }));
                scope = 'all-workouts';
            }
        } catch (error) {
            if (error.code === 'permission-denied') throw error;
        }
    }
    if (firebase.currentUser !== owner) throw new Error('Workout account changed.');
    return {
        format: 'seans-log/v1', exportedAt: new Date().toISOString(), scope,
        ...snapshot, workouts, previous: local?.previous || null, pending: local?.pending || []
    };
}

function downloadJson(data) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${data.scope || 'workout'}-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function offlineControls(firebase, { snapshot, committed, reload, status, notify }) {
    let queue, timer, lastState, delay = 15000, draftError = false;
    function online() { return firebase.navigator.onLine !== false; }
    async function exportBackup(button) {
        button.disabled = true;
        try {
            const local = await queue.readOrUpdate();
            const data = await buildBackup(firebase, snapshot(), local);
            downloadJson(data);
            if (data.scope === 'active-season') notify('SEASON BACKUP', 'Only the local season is available. Export online for all workout history.');
        } finally {
            button.disabled = false;
        }
    }
    async function keepServer(entry) {
        const name = entry.log.workoutName;
        if (!firebase.confirm(`Export your local copy of ${name} and keep the server version? This stops retrying the local copy.`)) return;
        downloadJson({ format: 'seans-log/v1', workouts: [entry.log] });
        await queue.readOrUpdate(data => {
            data.pending = data.pending.filter(item => item.log.id !== entry.log.id || !item.blocked);
        });
        await reload();
    }
    function render({ pending, storageError, busy }) {
        lastState = { pending, storageError, busy };
        const element = document.getElementById('offlineStatus');
        if (!element) return;
        const items = [];
        if (draftError) items.push('Draft could not be saved. Keep this tab open until you finish.');
        const blocked = pending.find(entry => entry.blocked);
        const cached = firebase.workoutHistoryStatus?.cached;
        if (!online()) items.push(storageError ? 'Offline.' : 'Offline. New workouts sync when you reconnect.');
        else if (cached) items.push('Showing the last saved season.');
        if (pending.length) items.push(`${pending.length} workout${pending.length === 1 ? '' : 's'} pending sync.`);
        if (blocked) {
            items.push(blocked.blocked === 'conflict'
                ? `${blocked.log.workoutName} differs from the server. Both copies are preserved.`
                : `${blocked.log.workoutName} could not sync. Check your account and retry.`);
        }
        if (storageError) items.push('Device backup unavailable. Stay online to save.');
        const summary = document.createElement('span');
        summary.textContent = items.join(' ');
        summary.setAttribute('role', 'status');
        element.hidden = !items.length;
        element.textContent = '';
        element.appendChild(summary);
        function action(label, run) {
            const button = document.createElement('button');
            button.className = 'btn btn-secondary btn-small';
            button.textContent = label;
            button.onclick = () => run().catch(error => notify('SYNC ERROR', error.message));
            element.appendChild(button);
        }
        if (online() && !busy) {
            if (pending.length || cached || storageError) action('Retry sync', () => reconnect(true));
            if (blocked?.blocked === 'conflict') action('Export mine and keep server', () => keepServer(blocked));
        }
        status(busy ? 'syncing' : 'synced');
        clearTimeout(timer);
        if (online() && !busy && (pending.some(entry => !entry.blocked) || cached)) {
            timer = setTimeout(() => {
                delay = Math.min(240000, delay * 2);
                reconnect();
            }, delay);
        } else if (!pending.length && !cached) delay = 15000;
    }
    async function reconnect(manual = false) {
        try {
            await queue.flush(manual);
            if (online() && (firebase.workoutHistoryStatus?.cached || manual)) await reload();
            if (lastState) render(lastState);
        } catch (error) {
            if (manual) notify('SYNC ERROR', error.message);
            else console.warn('Workout sync paused.', error);
        }
    }
    function start() {
        if (queue) return;
        queue = createOutbox(firebase, { committed, changed: render });
        document.getElementById('exportBackupBtn')?.addEventListener('click', event =>
            exportBackup(event.currentTarget).catch(error => notify('BACKUP ERROR', error.message)));
        firebase.addEventListener('online', () => reconnect());
        firebase.addEventListener('offline', () => lastState && render(lastState));
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) reconnect();
        });
        reconnect();
    }
    return {
        start, submit: log => queue.submit(log), isPending: id => queue?.isPending(id),
        count: () => lastState?.pending.length || 0,
        draftError(failed) {
            draftError = failed;
            if (lastState) render(lastState);
        },
        backup: (log, remove) => queue.backup(log, remove).catch(error => console.warn('Backup unavailable.', error))
    };
}
