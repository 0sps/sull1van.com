const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const clone = value => JSON.parse(JSON.stringify(value));
const source = fs.readFileSync(path.join(__dirname, '../data.html'), 'utf8');

function harness(options = {}) {
    const timers = new Map(), saves = [], deletes = [], messages = [], elements = new Map();
    let timerId = 0;
    const logs = ['A', 'B'].map(id => ({ id, date: '2026-10-06T12:00:00Z', revision: 4, exercises: [{ sets: [{ reps: 8 }] }] }));
    const store = new Map(logs.map(log => [log.id, clone(log)]));
    const context = vm.createContext({
        commitWorkout: require('../js/workout-storage.js').commitWorkout,
        db: {},
        window: {}, console: { error() {} }, activeLogId: 'A', currentLogs: clone(logs), selectedLogIds: new Set(['A']),
        document: { getElementById(id) {
            if (!elements.has(id)) elements.set(id, { style: {}, textContent: '', value: '', offsetWidth: 100 });
            return elements.get(id);
        } },
        setTimeout: callback => { timers.set(++timerId, callback); return timerId; },
        clearTimeout: id => timers.delete(id),
        showToast: (message, type) => messages.push({ message, type }), showLoading() {}, hideSaveModal() {}, renderLogList() {},
        selectLog: id => { context.activeLogId = id; context.document.getElementById('jsonEditor').value = `selected ${id}`; },
        getWorkoutDocRef: id => id,
        executeSave: async (data, id, version) => {
            saves.push({ data: clone(data), id, version: clone(version) });
            if (options.pause) await options.pause;
            context.showToast(options.saveFailure ? 'Save failed' : 'Log saved successfully', options.saveFailure ? 'error' : undefined);
        },
        runTransaction: async (db, fn) => {
            let deleted;
            await fn({
                get: async id => ({ exists: () => store.has(id), data: () => clone(store.get(id)) }),
                delete: id => { deleted = id; }
            });
            if (options.pause) await options.pause;
            if (options.deleteFailure) throw new Error('Firebase deletion failed');
            if (deleted) {
                deletes.push(deleted);
                store.delete(deleted);
            }
        }
    });
    const start = source.indexOf('        const workoutStore =');
    const save = source.indexOf('        async function executeSave', start);
    const undo = source.indexOf('        let pendingAction = null;', save);
    const end = source.indexOf('        window.deleteCurrentLog =', undo);
    assert.ok(start >= 0 && save > start && undo > save && end > undo);
    vm.runInContext(source.slice(start, save) + source.slice(undo, end), context);
    function trigger(type, id) {
        context.activeLogId = id;
        const opened = logs.find(log => log.id === id);
        context.document.getElementById('jsonEditor').dataset = {
            originalRevision: Number.isInteger(opened.revision) ? String(opened.revision) : '',
            originalUpdatedAt: opened.updatedAt || ''
        };
        context.window._pendingSaveData = clone(logs.find(log => log.id === id));
        context.window._pendingOriginalId = id;
        context.window._pendingBaseVersion = { revision: 4, updatedAt: 'original-version' };
        context.window[type === 'save' ? 'triggerSaveWithUndo' : 'triggerDeleteWithUndo']();
    }
    async function tick() {
        const [id, callback] = timers.entries().next().value;
        timers.delete(id);
        await callback();
    }
    return { context, elements, saves, deletes, messages, timers, trigger, tick, logs, store };
}

for (const [first, second] of [['save', 'save'], ['delete', 'delete'], ['save', 'delete'], ['delete', 'save']]) {
    test(`${first} A followed by ${second} B keeps A isolated and allows B after completion`, async () => {
        const h = harness();
        h.trigger(first, 'A');
        h.trigger(second, 'B');
        assert.equal(h.timers.size, 1);
        assert.ok(h.messages.some(item => item.message.includes('pending action')));
        await h.tick();
        assert.deepEqual(h.saves.map(save => save.id), first === 'save' ? ['A'] : []);
        assert.deepEqual(h.deletes, first === 'delete' ? ['A'] : []);
        assert.ok(h.context.currentLogs.some(log => log.id === 'B'));
        h.trigger(second, 'B');
        await h.tick();
        if (second === 'save') assert.equal(h.saves.at(-1).id, 'B');
        else assert.equal(h.deletes.at(-1), 'B');
    });
}

test('queued save owns an immutable copy of its data, ID, and conflict version', async () => {
    const h = harness();
    h.trigger('save', 'A');
    h.context.window._pendingSaveData.exercises[0].sets[0].reps = 12;
    h.context.window._pendingOriginalId = 'B';
    h.context.window._pendingBaseVersion.revision = 99;
    await h.tick();
    assert.equal(h.saves[0].id, 'A');
    assert.equal(h.saves[0].data.exercises[0].sets[0].reps, 8);
    assert.equal(h.saves[0].version.revision, 4);
});

for (const type of ['save', 'delete']) {
    test(`undo ${type} cancels Firebase work and preserves another workout's draft`, async () => {
        const h = harness();
        h.trigger(type, 'A');
        h.context.activeLogId = 'B';
        h.context.currentLogs.find(log => log.id === 'B').revision = 99;
        h.context.document.getElementById('jsonEditor').value = 'unsaved B draft';
        h.context.window.handleUndoClick();
        assert.equal(h.timers.size, 0);
        assert.equal(h.saves.length + h.deletes.length, 0);
        assert.equal(h.context.activeLogId, 'B');
        assert.equal(h.elements.get('jsonEditor').value, 'unsaved B draft');
        assert.equal(h.context.currentLogs.find(log => log.id === 'B').revision, 99);
        assert.ok(h.context.currentLogs.some(log => log.id === 'A'));
        h.trigger('save', 'B');
        await h.tick();
        assert.equal(h.saves[0].id, 'B');
    });
}

test('failed deletion restores only its own log and keeps newer local changes', async () => {
    const h = harness({ deleteFailure: true });
    h.trigger('delete', 'A');
    h.context.currentLogs.find(log => log.id === 'B').revision = 99;
    h.context.activeLogId = 'B';
    h.context.document.getElementById('jsonEditor').value = 'unsaved B draft';
    await h.tick();
    assert.equal(h.context.currentLogs.find(log => log.id === 'B').revision, 99);
    assert.equal(h.context.currentLogs.filter(log => log.id === 'A').length, 1);
    assert.equal(h.context.activeLogId, 'B');
    assert.equal(h.elements.get('jsonEditor').value, 'unsaved B draft');
    assert.ok(h.messages.some(item => item.message === 'Deletion failed' && item.type === 'error'));
});

test('successful deletion clears a target reloaded during the undo countdown', async () => {
    const h = harness();
    h.trigger('delete', 'A');
    h.context.currentLogs.push(clone(h.logs[0]));
    h.context.activeLogId = 'A';
    await h.tick();
    assert.ok(!h.context.currentLogs.some(log => log.id === 'A'));
    assert.equal(h.context.activeLogId, null);
    assert.equal(h.context.selectedLogIds.has('A'), false);
});

test('undo and new actions stay blocked while Firebase is committing; success appears after confirmation', async () => {
    let release;
    const h = harness({ pause: new Promise(resolve => { release = resolve; }) });
    h.trigger('save', 'A');
    assert.equal(h.elements.get('undoTitle').textContent, 'SAVE QUEUED');
    assert.equal(h.messages.length, 0);
    const committing = h.tick();
    h.context.window.handleUndoClick();
    h.trigger('delete', 'B');
    assert.equal(h.timers.size, 0);
    assert.equal(h.deletes.length, 0);
    assert.ok(!h.messages.some(item => item.message === 'Log saved successfully'));
    release();
    await committing;
    assert.ok(h.messages.some(item => item.message === 'Log saved successfully'));
    h.trigger('delete', 'B');
    await h.tick();
    assert.deepEqual(h.deletes, ['B']);
});

test('a failed queued save never reports success and releases the next action', async () => {
    const h = harness({ saveFailure: true });
    h.trigger('save', 'A');
    await h.tick();
    assert.ok(h.messages.some(item => item.message === 'Save failed'));
    assert.ok(!h.messages.some(item => item.message === 'Log saved successfully'));
    h.trigger('delete', 'B');
    await h.tick();
    assert.deepEqual(h.deletes, ['B']);
});

for (const legacy of [false, true]) {
    test('delayed delete preserves concurrent ' + (legacy ? 'legacy timestamp' : 'revision') + ' changes', async () => {
        const h = harness();
        const log = h.logs[0];
        if (legacy) {
            delete log.revision;
            log.updatedAt = '2026-10-07T00:00:00.000Z';
            h.context.currentLogs[0] = clone(log);
            h.store.set(log.id, clone(log));
        }
        h.trigger('delete', 'A');
        const changed = { ...clone(log), workoutName: 'Renamed' };
        if (legacy) changed.updatedAt = '2026-10-07T00:02:00.000Z';
        else changed.revision++;
        h.store.set(log.id, changed);
        h.context.activeLogId = 'B';
        h.elements.get('jsonEditor').value = 'draft for B';
        await h.tick();
        assert.deepEqual(h.deletes, []);
        assert.deepEqual(h.store.get('A'), changed);
        assert.deepEqual(clone(h.context.currentLogs.find(log => log.id === 'A')), changed);
        assert.equal(h.elements.get('jsonEditor').value, 'draft for B');
        assert.ok(h.messages.some(item => item.type === 'error' && /changed/.test(item.message)));
    });
}

test('a list refresh before deletion cannot replace the version opened in the editor', async () => {
    const h = harness();
    const changed = { ...h.logs[0], revision: 5 };
    h.store.set('A', changed);
    h.context.currentLogs[0] = clone(changed);
    h.trigger('delete', 'A');
    await h.tick();
    assert.deepEqual(h.deletes, []);
    assert.deepEqual(h.store.get('A'), changed);
    assert.equal(h.context.currentLogs.find(log => log.id === 'A').revision, 5);
});

test('missing record during delayed delete stays absent from the list and selection', async () => {
    const h = harness();
    h.trigger('delete', 'A');
    h.store.delete('A');
    await h.tick();
    assert.deepEqual(h.deletes, []);
    assert.equal(h.context.currentLogs.some(log => log.id === 'A'), false);
    assert.equal(h.context.selectedLogIds.has('A'), false);
    assert.ok(h.messages.some(item => item.type === 'error' && /no longer exists/.test(item.message)));
});
