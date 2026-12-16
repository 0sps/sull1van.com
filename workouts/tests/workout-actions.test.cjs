const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../js/workout-app.js'), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));
function section(start, end) {
    const a = source.indexOf(start), b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a);
    return source.slice(a, b);
}
function deletionHarness({ pause, failure = false } = {}) {
    const elements = new Map(), writes = [], notices = [];
    const context = vm.createContext({
        console: { error() {} }, selectedSetForDeletion: null,
        CONFIG: { SET_DELETION_LOG_SLICE: 10, MAX_RECENT_SETS: 50 },
        ...require('../js/workout-history.js'), activeSeason: { startDate: '2026-09-01' },
        recordHistoryLogs: [{ id: 'log', date: '2026-10-01T12:00:00Z', exercises: [{ id: 'ex001', sets: [1, 2, 3].map(reps => ({ reps, weight: 10 })) }] }],
        getSeasonWorkoutLogs: () => context.recordHistoryLogs,
        findSeasonLog: id => context.recordHistoryLogs.find(log => log.id === id),
        getExercise: () => ({ name: 'Bench' }),
        document: { getElementById(id) {
            if (!elements.has(id)) elements.set(id, { innerHTML: '', style: {} });
            return elements.get(id);
        } },
        compareLogIds: (a, b) => String(a) === String(b), formatDate: date => date.toISOString(),
        DateFormats: { SHORT: {} }, displayWeight: x => x, escapeHtml: String,
        emptyStateHtml: () => 'No sets found', openModal() {}, closeModal() {},
        saveToFirebase: async log => { writes.push(clone(log)); if (pause) await pause; return !failure; },
        deleteFromFirebase: async () => true, refreshUI() {},
        renderRecentLogs() {}, updateStats() {}, renderFullHistory() {},
        showNotification: (...args) => notices.push(args)
    });
    vm.runInContext(section('function flattenRecentSets()', 'function viewLogDetail('), context);
    context.renderDeleteSetList();
    return { context, elements, writes, notices };
}

test('successive deletions in one modal use the newly rendered row indices', async () => {
    const h = deletionHarness();
    h.context.selectSetForDeletion(0);
    await h.context.executeDeleteSet(0);
    assert.deepEqual(clone(h.context.flattenRecentSets()).map(set => set.reps), [2, 1]);
    assert.match(h.elements.get('deleteSetList').innerHTML, /selectSetForDeletion\(0\)/);
    assert.doesNotMatch(h.elements.get('deleteSetList').innerHTML, /selectSetForDeletion\(2\)/);
    h.context.selectSetForDeletion(0);
    assert.equal(h.context.selectedSetForDeletion.reps, 2);
    await h.context.executeDeleteSet(0);
    assert.deepEqual(clone(h.context.recordHistoryLogs[0].exercises[0].sets).map(set => set.reps), [1]);
});

test('repeated deletion clicks cannot commit twice while a deletion is pending', async () => {
    let release;
    const h = deletionHarness({ pause: new Promise(resolve => { release = resolve; }) });
    h.context.selectSetForDeletion(0);
    const first = h.context.executeDeleteSet(0);
    h.context.selectSetForDeletion(1);
    await h.context.executeDeleteSet(0);
    assert.equal(h.writes.length, 1);
    assert.equal(h.context.selectedSetForDeletion.reps, 3);
    release();
    await first;
    assert.deepEqual(clone(h.context.recordHistoryLogs[0].exercises[0].sets).map(set => set.reps), [1, 2]);
});

test('failed deletion preserves the row and releases the pending guard for retry', async () => {
    const h = deletionHarness({ failure: true });
    h.context.selectSetForDeletion(0);
    await h.context.executeDeleteSet(0);
    assert.equal(h.context.selectedSetForDeletion.reps, 3);
    assert.equal(h.context.recordHistoryLogs[0].exercises[0].sets.length, 3);
    await h.context.executeDeleteSet(0);
    assert.equal(h.writes.length, 2);
    assert.equal(h.notices.length, 2);
});

test('exercise history resolves exact IDs even when another exercise name contains the requested name', () => {
    const elements = new Map();
    const context = vm.createContext({
        getExerciseForUI: () => ({ id: 'ex013', name: 'Leg Press' }),
        getSeasonWorkoutLogs: () => [
            { date: '2026-10-02T12:00:00Z', exercises: [{ id: 'ex365', name: 'Leg Press Calf Raise', sets: [{ weight: 300, reps: 10 }] }] },
            { date: '2026-10-01T12:00:00Z', exercises: [{ id: 'ex013', name: 'Renamed exercise', sets: [{ weight: 200, reps: 8 }] }] }
        ],
        document: { getElementById(id) { if (!elements.has(id)) elements.set(id, {}); return elements.get(id); } },
        formatDateFull: date => date.toISOString(), displayWeight: x => x, escapeHtml: String,
        formatLiftVolumeLbs: String, emptyStateHtml: () => '', openModal() {}
    });
    const window = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../js/coach.js'), 'utf8'), { window });
    const coach = window.WorkoutCoach.create({
        getSeasonStartDate: () => '2026-09-01',
        getWorkoutLogs: context.getSeasonWorkoutLogs
    });
    context.getCoachSeason = () => coach.createSeason(new Date('2026-10-03'));
    vm.runInContext(section('function showExerciseHistory(', 'function updateStats()'), context);
    context.showExerciseHistory('ex013');
    assert.equal(elements.get('historyModalTitle').textContent, 'LEG PRESS HISTORY');
    assert.match(elements.get('historyModalContent').innerHTML, /<strong>200 lbs<\/strong>/);
    assert.doesNotMatch(elements.get('historyModalContent').innerHTML, /300 lbs/);
});

test('History buttons carry catalog IDs for delegated clicks', () => {
    const { generateExerciseHTML } = require('../js/workout-logic.js');
    const html = generateExerciseHTML({ id: 'ex013', name: 'Leg Press' }, 'day_ex013', '');
    assert.match(html, /class="btn-history" data-exercise-id="ex013"/);
    assert.match(source, /const exerciseId = historyBtn.dataset.exerciseId;\s+if \(exerciseId\) showExerciseHistory\(exerciseId\);/);
});

test('Manual Log puts empty-set confirmation on top and clears the pending write on cancel', async () => {
    const stack = [];
    const document = {
        getElementById: id => stack.find(m => m.id === id),
        querySelectorAll: () => stack.filter(m => m.classList.contains('active')),
        body: { appendChild(m) { stack.splice(stack.indexOf(m), 1); stack.push(m); } }
    };
    for (const id of ['zeroRepsModal', 'manualLogModal']) {
        const classes = new Set();
        const button = { focus() { document.activeElement = button; } };
        stack.push({
            id, classList: { contains: key => classes.has(key), add: key => classes.add(key), remove: key => classes.delete(key) },
            setAttribute() {}, removeAttribute() {}, querySelector: selector => selector.startsWith('button') ? button : null
        });
    }
    const [confirmation, manual] = stack;
    const c = vm.createContext({
        document, pendingWorkoutData: null, selectedManualExerciseId: 'ex001', manualSetCount: 2,
        exercisesData: { ex001: { name: 'Bench' } }, manualLogData: { ex001: { 0: { reps: '8' } } },
        ...require('../js/workout-logic.js'),
        finalizeManualLogSave: () => assert.fail('Canceled log was saved')
    });
    vm.runInContext(section('const FOCUSABLE_SELECTOR', 'function showNotification('), c);
    for (const name of ['submitManualLog', 'closeZeroRepsModal', 'confirmCompleteWorkout']) {
        vm.runInContext(source.match(new RegExp('^( *)(?:async )?function ' + name + '\\([^]*?\\n\\1}', 'm'))[0], c);
    }
    c.openModal('manualLogModal');
    const opener = document.activeElement;
    await c.submitManualLog();
    assert.equal(c.pendingWorkoutData.isManual, true);
    assert.equal(stack.at(-1), confirmation);
    assert.equal(manual.inert, true);
    c.dispatchCloseModal('zeroRepsModal');
    assert.equal(document.activeElement, opener);
    assert.equal(manual.inert, false);
    assert.equal(c.pendingWorkoutData, null);
    await c.submitManualLog();
    c.closeModal('manualLogModal');
    assert.equal(document.querySelectorAll().length, 0);
    assert.equal(c.pendingWorkoutData, null);
    await c.confirmCompleteWorkout();
});

test('manual inputs unlock on failure and stay locked until a successful save finishes closing', async () => {
    const elements = new Map();
    const getElementById = id => {
        if (!elements.has(id)) elements.set(id, {});
        return elements.get(id);
    };
    let finish, afterSuccess;
    const c = vm.createContext({
        document: { getElementById }, isSaving: false, activeSeason: null, generateLogId: () => 'sample',
        saveWorkoutLog: () => new Promise(resolve => { finish = resolve; }),
        showButtonSuccess(btn, text, duration, callback) { if (callback) afterSuccess = callback; },
        showNotification() {}, closeModal() {}, selectedManualExerciseId: 'ex001', manualLogData: { ex001: {} }
    });
    vm.runInContext(section('async function finalizeManualLogSave(', '// Public handlers'), c);
    vm.runInContext(section('function openManualLogModal()', 'function searchManualExercises()'), c);
    const inputs = getElementById('manualExerciseInputs');
    for (const success of [false, true]) {
        const saving = c.finalizeManualLogSave([]);
        assert.equal(inputs.inert, true);
        assert.equal(getElementById('manualExerciseSearch').inert, true);
        finish(success);
        await saving;
        if (success) {
            assert.equal(inputs.inert, true);
            c.openManualLogModal();
            assert.equal(c.selectedManualExerciseId, 'ex001');
            afterSuccess();
        } else {
            assert.ok(c.manualLogData.ex001);
        }
        assert.equal(inputs.inert, false);
        assert.equal(getElementById('submitManualLogBtn').disabled, false);
    }
});

test('one input updates draft, volume and working sets once, with no DOM rescan', () => {
    const events = {}, checks = [], saved = [], volume = {};
    const c = vm.createContext({
        ...require('../js/workout-logic.js'),
        currentSetCounts: { lift: 3, bonus_lift: 1 }, currentExerciseData: {},
        document: {
            addEventListener(event, callback) { events[event] = callback; },
            getElementById: id => id.startsWith('exercise-volume-') ? volume : { addEventListener() {} }
        },
        renderExtraCreditLibrary() {}, renderLibrary() {},
        checkExerciseCompletion(key, sets) { checks.push(sets); },
        saveWorkoutProgress() { saved.push(clone(c.currentExerciseData)); }
    });
    vm.runInContext([
        section('function exerciseMetrics(', 'let exerciseIndex'),
        section('function updateExerciseData(', 'function toggleWarmup('),
        section('function setupEventHandlers()', 'async function init()')
    ].join('\n'), c);
    c.setupEventHandlers();
    const type = (set, field, value, optional = false) => {
        const input = { value, classList: { contains: () => true }, dataset: {
            mode: 'workout', exercise: optional ? 'bonus_lift' : 'lift', set: String(set),
            type: field, optional: String(optional)
        } };
        events.input({ target: input });
        events.change?.({ target: input });
        return input;
    };
    type(0, 'reps', '5');
    type(0, 'weight', '10');
    type(1, 'reps', '8');
    assert.equal(type(1, 'weight', '22.').value, '22.');
    type(1, 'weight', '22.5');
    assert.equal(saved.length, 5);
    assert.equal(checks.length, 5);
    assert.equal(saved.at(-1).lift[1].weight, '22.5');
    assert.equal(volume.textContent, 'VOLUME: 230 lbs');
    assert.equal(checks.at(-1).length, 2);
    assert.equal(checks.at(-1)[0].weight, c.lbsToKg(22.5));
    assert.ok(Number.isNaN(checks.at(-1)[1].reps));
    type(1, 'weight', '');
    assert.ok(Number.isNaN(checks.at(-1)[0].weight));
    assert.equal(volume.textContent, 'VOLUME: 50 lbs');
    type(0, 'reps', '10', true);
    assert.equal(checks.at(-1)[0].reps, 10);
    assert.equal(saved.at(-1).bonus_lift[0].isWarmup, false);
});

test('library renders on demand and shares its index with exercise pickers until catalog replacement', () => {
    const nodes = { librarySearch: { value: '' }, muscleFilter: {}, libraryGrid: {}, libraryResults: {}, libraryTab: { style: {}, classList: { add() {} } } };
    const tab = { dataset: { tab: 'library' }, addEventListener(type, fn) { this.click = fn; }, classList: { toggle() {} }, setAttribute() {} };
    const c = vm.createContext({
        window: { location: { hash: '' }, history: { pushState() {} }, addEventListener() {} },
        ...require('../js/workout-logic.js'),
        exercisesData: { ex001: { name: 'Row', muscles: ['Back'], category: 'Pull' },
            ex002: { name: 'Bench', muscles: ['Chest'], category: 'Push' } },
        activeFilter: null, document: { getElementById: id => nodes[id],
            querySelectorAll: selector => selector.includes('nav-tab') ? [tab] : [] }
    });
    vm.runInContext([
        section('let exerciseIndex;', 'function getExercise(id)'),
        section('let renderedLibrary;', 'function showExerciseInfo('),
        section('function setupTabs()', 'function renderFullHistory()')
    ].join('\n'), c);
    c.setupTabs();
    assert.equal(nodes.libraryGrid.innerHTML, undefined);
    tab.click();
    const original = c.getExerciseIndex();
    assert.match(nodes.libraryGrid.innerHTML, /Row/);
    assert.equal(c.searchAvailableExercises('', new Set())[0].id, 'ex002');
    nodes.librarySearch.value = 'BACK';
    c.renderLibrary();
    assert.equal(c.getExerciseIndex(), original);
    assert.doesNotMatch(nodes.libraryGrid.innerHTML, /Bench/);
    c.exercisesData = { ex003: { name: 'Pulldown', muscles: ['Back'], category: 'Pull' } };
    tab.click();
    assert.notEqual(c.getExerciseIndex(), original);
    assert.match(nodes.libraryGrid.innerHTML, /Pulldown/);
    assert.doesNotMatch(nodes.libraryGrid.innerHTML, /Row/);
});

test('dashboard links, tab clicks and history traversal show the requested view', () => {
    const names = ['workout', 'plan', 'library', 'history'];
    const panels = Object.fromEntries(names.map(name => [name + 'Tab', { style: {} }]));
    const tabs = names.map(tab => ({
        dataset: { tab }, classList: { toggle() {} },
        addEventListener(type, fn) { this[type] = fn; },
        setAttribute(key, value) { this[key] = value; },
        removeAttribute(key) { delete this[key]; }
    }));
    const location = { hash: '#plan' };
    const window = {
        location, history: { pushState(_, __, hash) { location.hash = hash; } },
        addEventListener(type, fn) { this[type] = fn; }
    };
    let histories = 0;
    const context = vm.createContext({
        window, renderFullHistory() { histories++; },
        document: { querySelectorAll: () => tabs, getElementById: id => panels[id] }
    });
    vm.runInContext(section('function setupTabs()', 'function renderFullHistory()'), context);
    context.setupTabs();
    function visible(name) {
        assert.deepEqual(Object.keys(panels).filter(id => panels[id].style.display === 'block'), [name + 'Tab']);
        assert.deepEqual(tabs.filter(t => t['aria-current'] === 'page').map(t => t.dataset.tab), [name]);
    }
    visible('plan');
    tabs[3].click();
    visible('history');
    assert.equal(location.hash, '#history');
    assert.equal(histories, 1);
    location.hash = '#plan';
    window.hashchange();
    visible('plan');
    location.hash = '#unknown';
    window.hashchange();
    visible('workout');
    const dashboard = fs.readFileSync(path.join(__dirname, '../progression.html'), 'utf8');
    for (const name of names) assert.ok(dashboard.includes(`href="app.html#${name}"`));
});

test('workout progress counts current lifts and edited set counts, excluding extra credit and other days', () => {
    const nodes = { workoutProgress: {}, completeWorkoutBtn: {}, exerciseProgress: {}, progressLabel: {} };
    const context = vm.createContext({
        currentWorkoutDay: 2, currentSetCounts: { '2_row': 4, 'bonus_2_press': 2 },
        completedExerciseState: { '2_row': true, '1_curl': true, 'bonus_2_press': true },
        document: { getElementById: id => nodes[id] }
    });
    vm.runInContext(section('function updateWorkoutProgress(', 'function renderExercises('), context);
    const workout = { exercises: [{ exerciseId: 'row', sets: 3 }, { exerciseId: 'curl', sets: '2' }] };
    context.updateWorkoutProgress(workout);
    assert.deepEqual(nodes.exerciseProgress, { max: 2, value: 1 });
    assert.equal(nodes.progressLabel.textContent, '1 of 2 exercises done · 6 sets');
    context.updateWorkoutProgress({ exercises: [] });
    assert.equal(nodes.workoutProgress.hidden, true);
    assert.equal(nodes.completeWorkoutBtn.hidden, true);
    delete context.completedExerciseState['2_row'];
    context.updateWorkoutProgress(workout);
    assert.equal(nodes.exerciseProgress.value, 0);
    assert.equal(nodes.completeWorkoutBtn.hidden, false);
});

test('warm-up toggles change the weight hint without replacing entered weight', () => {
    const weight = { dataset: { warmup: '45', work: '90' }, value: '60' };
    const button = {
        dataset: { mode: 'workout', exercise: '0_row', set: '0' },
        classList: { active: true, toggle() { return this.active = !this.active; } },
        setAttribute(key, value) { this[key] = value; },
        parentElement: { querySelector: () => weight }
    };
    const context = vm.createContext({ currentExerciseData: {}, checkExerciseCompletion() {}, saveWorkoutProgress() {} });
    vm.runInContext(section('function toggleWarmup(', 'function addSet('), context);
    context.toggleWarmup(button);
    assert.equal(weight.placeholder, '90');
    assert.equal(button['aria-pressed'], 'false');
    context.toggleWarmup(button);
    assert.equal(weight.placeholder, '45');
    assert.equal(weight.value, '60');
    assert.equal(context.currentExerciseData['0_row'][0].isWarmup, true);
});
