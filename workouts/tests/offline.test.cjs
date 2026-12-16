const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createOutbox, buildBackup } = require('../js/offline.js');
const { loadSeasonLogs } = require('../js/workout-history.js');
const { accountJournal, commitWorkout } = require('../js/workout-storage.js');
const WorkoutDate = require('../js/workout-date.js');

const day = '2026-01-01';
const workout = (id = 'session-12345678') => ({
    id, sessionId: id, date: '2026-02-12T19:30:00Z', exercises: [{ id: 'row', sets: [{ reps: 8, weight: 60 }] }],
    durationSeconds: 600, notes: 'Bench 4'
});
function fixture() {
    const local = { pending: [], season: { startDate: day, logs: [] } };
    const remote = new Map(), writes = [], committed = [], states = [], faults = {};
    const journal = async change => {
        const copy = structuredClone(local);
        if (change) {
            if (faults.storage) throw new Error('Device full');
            change(copy);
            Object.assign(local, structuredClone(copy));
        }
        return copy;
    };
    const firebase = {
        currentUser: { uid: 'a' }, navigator: { onLine: true }, firebaseDb: {}, WorkoutDate,
        firebaseWhere() {}, firebaseOrderBy() {}, firebaseQuery() {}, getWorkoutCollectionRef() {},
        firebaseGetDocs: async () => {
            if (faults.read) throw Object.assign(new Error('read failed'), { code: faults.read });
            return {
                metadata: { fromCache: !!faults.partial },
                docs: [...remote].map(([id, log]) => ({ id, data: () => structuredClone(log) }))
            };
        },
        getWorkoutDocRef: id => id,
        firebaseRunTransaction: async (_, run) => {
            if (faults.write) throw Object.assign(new Error('write failed'), { code: faults.write });
            const result = await run({
                get: async id => ({ exists: () => remote.has(id), data: () => structuredClone(remote.get(id)) }),
                set(id, log) { writes.push(id); remote.set(id, structuredClone(log)); }
            });
            if (faults.ack) throw Object.assign(new Error('reply lost'), { code: 'unavailable' });
            return result;
        }
    };
    const open = () => createOutbox(firebase, {
        journal, committed: saved => committed.push(saved), changed: state => states.push(state)
    });
    return { firebase, journal, open, local, remote, writes, committed, states, faults };
}

test('offline completion is durable before returning and replays automatically after reopening', async () => {
    const { firebase, journal, open, local, remote, writes, committed } = fixture();
    firebase.navigator.onLine = false;
    const log = workout();
    const queue = open();
    await queue.submit(log);
    assert.equal(queue.isPending(log.id), true);
    assert.equal(remote.size, 0);
    const logs = await loadSeasonLogs(firebase, day, journal);
    assert.deepEqual(logs, [log]);
    assert.equal(firebase.workoutHistoryStatus.cached, true);
    assert.equal(firebase.workoutHistoryStatus.pending, 1);
    firebase.navigator.onLine = true;
    const restored = open();
    await Promise.all([restored.flush(), restored.flush()]);
    assert.deepEqual(writes, [log.id]);
    assert.equal(restored.isPending(log.id), false);
    assert.deepEqual(local.pending, []);
    assert.deepEqual(local.season.logs, [remote.get(log.id)]);
    assert.equal(committed.length, 1);
    assert.equal(committed[0].revision, 1);
    assert.deepEqual(committed[0].exercises, log.exercises);
});

test('a lost acknowledgement retries without a duplicate or revision bump', async () => {
    const { open, faults, local, writes, remote, journal, firebase } = fixture();
    const log = workout();
    faults.ack = true;
    await open().submit(log);
    assert.equal(local.pending.length, 1);
    faults.ack = false;
    assert.equal((await loadSeasonLogs(firebase, day, journal)).length, 1);
    await open().flush();
    assert.equal(local.pending.length, 0);
    const replay = { ...log, durationSeconds: 800, date: '2026-02-12T19:34:00Z' };
    await open().submit(replay);
    assert.equal(replay.durationSeconds, log.durationSeconds);
    assert.equal(replay.date, log.date);
    assert.deepEqual(writes, [log.id]);
    assert.equal(remote.get(log.id).revision, 1);
});

test('conflicting changes preserve the queued and remote copies, including an unversioned remote log', async () => {
    const { open, local, writes, remote, firebase } = fixture();
    const log = workout();
    const other = { ...log, notes: 'Changed on another device' };
    remote.set(log.id, other);
    await open().submit(log);
    assert.deepEqual(local.pending, [{ log, blocked: 'conflict' }]);
    await assert.rejects(open().submit({ ...log, notes: 'New draft' }), { isStaleWrite: true });
    await open().flush();
    assert.equal(writes.length, 0);
    assert.deepEqual(remote.get(log.id), other);
    await assert.rejects(commitWorkout(firebase, log, { createOnly: true }), { isStaleWrite: true });
});

test('permission errors remain pending for an explicit retry, temporary failures retry on reconnect', async () => {
    const { open, faults, local, writes } = fixture();
    const queue = open();
    faults.write = 'permission-denied';
    await queue.submit(workout('denied'));
    faults.write = 'unavailable';
    await queue.submit(workout('temporary'));
    delete faults.write;
    await queue.flush();
    assert.deepEqual(writes, ['temporary']);
    assert.equal(local.pending[0].blocked, 'rejected');
    await queue.flush(true);
    assert.deepEqual(writes, ['temporary', 'denied']);
    assert.deepEqual(local.pending, []);
});

test('cold startup requires a complete matching season and never trusts a partial SDK snapshot', async () => {
    const { firebase, journal, local, faults, remote } = fixture();
    remote.set('a', workout('a'));
    await loadSeasonLogs(firebase, day, journal);
    remote.clear();
    faults.partial = true;
    assert.deepEqual(await loadSeasonLogs(firebase, day, journal), [workout('a')]);
    await assert.rejects(loadSeasonLogs(firebase, '2025-01-01', journal));
    faults.read = 'permission-denied';
    await assert.rejects(loadSeasonLogs(firebase, day, journal), { code: 'permission-denied' });
    faults.read = 'unavailable';
    assert.deepEqual(await loadSeasonLogs(firebase, day, journal), [workout('a')]);
    assert.deepEqual(local.season.logs, [workout('a')]);
});

test('the last backup survives edits and deletions', async () => {
    const { local, open } = fixture();
    const queue = open();
    const log = workout();
    await queue.submit(log);
    const revised = { ...log, notes: 'Revised' };
    await queue.backup(revised);
    assert.deepEqual(local.previous.logs, [log]);
    assert.deepEqual(local.season.logs, [revised]);
    await queue.backup(revised, true);
    assert.deepEqual(local.previous.logs, [revised]);
    assert.deepEqual(local.season.logs, []);
});

test('storage failure cannot silently drop work and allows a confirmed online save', async () => {
    const { open, firebase, faults, writes } = fixture();
    faults.storage = true;
    firebase.navigator.onLine = false;
    const queue = open();
    await assert.rejects(queue.submit(workout()), /Device full/);
    assert.equal(writes.length, 0);
    firebase.navigator.onLine = true;
    await queue.submit(workout());
    assert.equal(writes.length, 1);
});

test('a previous account cannot upload after sign-out or switch, and future dates never enter the queue', async () => {
    const { open, firebase, local, writes } = fixture();
    const queue = open();
    firebase.navigator.onLine = false;
    await assert.rejects(queue.submit({ ...workout(), date: '2100-01-01' }), { code: 'invalid-workout-date' });
    assert.equal(local.pending.length, 0);
    await queue.submit(workout());
    firebase.navigator.onLine = true;
    for (const user of [null, { uid: 'b' }]) {
        firebase.currentUser = user;
        await assert.rejects(queue.flush(), /account changed/);
        assert.equal(local.pending.length, 1);
        assert.equal(writes.length, 0);
    }
    assert.equal(accountJournal({ currentUser: null, indexedDB: {} }), null);
});

test('backup exports all server history explicitly, preserving pending copies and current plans offline', async () => {
    const { remote, firebase, local, faults } = fixture();
    const current = workout();
    const older = { ...workout('old'), date: '2025-01-01' };
    remote.set(older.id, older);
    remote.set(current.id, current);
    local.pending = [{ log: workout('queued') }];
    const snapshot = { workouts: [current], trainingPlan: { name: 'Push' }, drafts: { pull: { reps: 8 } } };
    const all = await buildBackup(firebase, snapshot, local);
    assert.equal(all.scope, 'all-workouts');
    assert.deepEqual(all.workouts, [older, current]);
    assert.deepEqual(all.pending, local.pending);
    faults.partial = true;
    const cached = await buildBackup(firebase, snapshot, local);
    assert.equal(cached.scope, 'active-season');
    assert.deepEqual(cached.workouts, [current]);
    assert.deepEqual(cached.trainingPlan, snapshot.trainingPlan);
    assert.deepEqual(cached.drafts, snapshot.drafts);
    faults.read = 'permission-denied';
    await assert.rejects(buildBackup(firebase, snapshot, local), { code: 'permission-denied' });
    firebase.navigator.onLine = false;
    assert.equal((await buildBackup(firebase, snapshot, local)).scope, 'active-season');
});

test('draft persistence warns once, recovers and restores the interrupted session timer', t => {
    t.mock.method(console, 'error', () => {});
    const warnings = [];
    let saved, full = true;
    const drafts = require('../js/workout-storage.js').createDraftStore({
        getProgressStorageKey: () => 'drafts',
        getStorage: () => ({
            getItem: key => key === 'drafts' ? saved || null : null,
            setItem(key, value) {
                if (full) throw new Error('Quota');
                saved = value;
            }
        }),
        getPlan: () => ({ schedule: [] }),
        onStorageError: failed => warnings.push(failed)
    });
    const entry = { workoutDay: 0, workout: { exercises: [{ exerciseId: 'row' }] },
        session: { sessionId: 'existing', startedAt: Date.now(), restUntil: Date.now() + 45000 } };
    drafts.save('session', entry);
    drafts.save('session', entry);
    assert.deepEqual(warnings, [true]);
    full = false;
    drafts.save('session', entry);
    assert.deepEqual(warnings, [true, false]);
    assert.deepEqual(drafts.load('session', 0).session, entry.session);
    assert.equal(drafts.getUnscheduledDrafts().length, 1);
});
