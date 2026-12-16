const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js/workout-app.js'), 'utf8');
function section(start, end) {
    const first = source.indexOf(start);
    const last = source.indexOf(end, first + start.length);
    assert.ok(first >= 0 && last > first, `Missing source section ${start}`);
    return source.slice(first, last);
}

function harness({ logs = [], failRead = null } = {}) {
    const overlay = { style: { display: 'flex' }, innerHTML: '' };
    const calls = { reads: 0, rendered: 0, handlers: 0, refreshes: 0, library: 0 };
    const options = { logs, failRead };
    const c = vm.createContext({
        console: { error() {}, warn() {}, log() {} }, Date, Math,
        ...require('../js/workout-history.js'),
        recordHistoryLogs: [], recordHistoryReady: false,
        writeCachedUserConfig() {}, saveWorkoutProgress() {}, closeModal() {},
        getLocalDateKey: () => '2026-12-31', refreshUI() { calls.refreshes++; },
        activeSeason: { startDate: '2026-09-01' }, activeSeasonStatus: 'loaded',
        document: { getElementById: () => overlay },
        window: {
            firebaseReady: true, currentUser: { email: 'sspsful@gmail.com' },
            getWorkoutCollectionRef: () => ({}),
            getUserConfigDocRef() {}, firebaseSetDoc: async () => {},
            firebaseQuery: (...args) => args, firebaseWhere: (...args) => args, firebaseOrderBy: (...args) => args,
            firebaseGetDocs: async ([, where, order]) => {
                calls.reads++;
                if (options.failRead === calls.reads) throw Object.assign(new Error('unavailable'), { code: 'unavailable' });
                assert.deepEqual(where, ['date', '>=', new Date(c.activeSeason.startDate + 'T00:00:00').toISOString()]);
                assert.deepEqual(order, ['date', 'desc']);
                const docs = options.logs.filter(log => log.date >= where[2])
                    .sort((a, b) => b.date.localeCompare(a.date))
                    .map(data => ({ id: data.id, data: () => data }));
                return { docs, forEach: callback => docs.forEach(callback) };
            }
        },
        loadExerciseData: async () => true, loadTrainingPlan: async () => true,
        loadProgressionPlan: async () => true, loadActiveSeason: async () => true,
        updateSyncStatus() {}, showNotification() {},
        updateCurrentDate() {}, loadWorkoutProgress() {}, resetExtraCredit() {},
        WorkoutDate: { getScheduleDayIndex: () => 0 }, trainingPlanData: {},
        getCurrentWorkout: () => ({ name: 'Rest', exercises: [] }), getWorkoutDayBadge: () => '',
        renderExercises() { calls.rendered++; }, renderRecentLogs() {}, renderPlanView() {},
        renderLibrary() { calls.library++; }, updateStats() {}, setupTabs() {},
        setupEventHandlers() { calls.handlers++; }, openSeasonModal() {}
    });
    vm.runInContext([
        section('async function saveActiveSeasonStart()', 'function getWorkoutData('),
        section('async function withFirebaseErrorHandling(', '// Guards against rapid'),
        section('async function init()', 'function updateCurrentDate()'),
        section('function setTodaysWorkout()', 'function renderExercises()')
    ].join('\n'), c);
    return { c, calls, overlay, options };
}

test('failed initial history read leaves PR history unavailable and blocks coach UI initialization', async () => {
    const h = harness({ failRead: 1 });
    await h.c.init();
    assert.equal(h.c.recordHistoryReady, false);
    assert.equal(h.calls.reads, 1);
    assert.equal(h.calls.rendered, 0);
    assert.equal(h.calls.handlers, 0);
    assert.equal(h.overlay.style.display, 'flex');
    assert.match(h.overlay.innerHTML, /retry|refresh/i);
});

test('successful genuinely empty history enables the workout UI', async () => {
    const h = harness();
    await h.c.init();
    assert.equal(h.c.recordHistoryReady, true);
    assert.equal(h.c.recordHistoryLogs.length, 0);
    assert.equal(h.calls.reads, 1);
    assert.equal(h.calls.rendered, 1);
    assert.equal(h.calls.handlers, 1);
    assert.equal(h.calls.library, 0);
    assert.equal(h.overlay.style.display, 'none');
});

test('season query retains season logs and excludes pre-season workouts', async () => {
    const logs = [
        { id: 'season', date: '2026-10-01T12:00:00.000Z', exercises: [] },
        { id: 'old', date: '2026-01-01T12:00:00.000Z', exercises: [] }
    ];
    const h = harness({ logs });
    await h.c.init();
    assert.equal(h.c.recordHistoryReady, true);
    assert.deepEqual(Array.from(h.c.recordHistoryLogs, log => log.id), ['season']);
    assert.equal(h.calls.rendered, 1);
});

test('deleting from a 61-workout season and changing its start retains all 60 remaining logs', async () => {
    // Equal timestamps must not drop a workout at a page boundary.
    const logs = Array.from({ length: 61 }, (_, i) => ({ id: `w${i}`, date: '2026-10-01T12:00:00.000Z', exercises: [] }));
    const { c, calls, options, overlay } = harness({ logs });
    await c.init();
    assert.equal(c.recordHistoryLogs.length, 61);
    assert.equal(calls.reads, 1);

    c.selectedSetForDeletion = { workoutId: 'w0', isEmptyWorkout: true };
    c.findSeasonLog = id => c.recordHistoryLogs.find(log => log.id === id);
    c.deleteFromFirebase = async log => {
        options.logs = options.logs.filter(entry => entry.id !== log.id);
        return true;
    };
    c.renderDeleteSetList = () => {};
    vm.runInContext(section('let isDeletingSet = false;', 'function viewLogDetail('), c);
    await c.executeDeleteSet(0);
    assert.equal(c.recordHistoryLogs.length, 60);
    overlay.value = '2026-09-02';
    await c.saveActiveSeasonStart();
    assert.equal(c.recordHistoryReady, true);
    assert.equal(calls.refreshes, 2);
    assert.deepEqual(c.recordHistoryLogs.map(log => log.id), options.logs.map(log => log.id));
});

test('expanding a season loads older workouts and a failed reload disables PRs', async () => {
    const { c, overlay, options } = harness({ logs: [
        { id: 'older', date: '2026-08-20T12:00:00.000Z' },
        { id: 'newer', date: '2026-09-03T12:00:00.000Z' }
    ] });
    await c.init();
    assert.equal(c.recordHistoryLogs.length, 1);
    overlay.value = '2026-08-01';
    await c.saveActiveSeasonStart();
    assert.deepEqual(c.recordHistoryLogs.map(log => log.id), ['newer', 'older']);
    options.failRead = 3;
    await c.saveActiveSeasonStart();
    assert.equal(c.recordHistoryReady, false);
    assert.equal(c.recordHistoryLogs.length, 0);
    assert.equal(overlay.disabled, false);
});

test('missing season skips the history query and keeps PRs disabled', async () => {
    const { c, calls } = harness();
    c.activeSeason = null;
    c.activeSeasonStatus = 'missing';
    await c.init();
    assert.equal(calls.reads, 0);
    assert.equal(c.recordHistoryReady, false);
    assert.equal(calls.handlers, 1);
});

test('retry after failed initial fetch initializes only after history succeeds', async () => {
    const h = harness({ failRead: 1 });
    await h.c.init();
    assert.equal(h.calls.handlers, 0);
    h.options.failRead = null;
    await h.c.init();
    assert.equal(h.c.recordHistoryReady, true);
    assert.equal(h.calls.reads, 2);
    assert.equal(h.calls.rendered, 1);
    assert.equal(h.calls.handlers, 1);
    assert.equal(h.calls.library, 0);
    assert.equal(h.overlay.style.display, 'none');
});
