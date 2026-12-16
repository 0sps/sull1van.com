const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'js/workout-app.js'), 'utf8');
const exercises = JSON.parse(fs.readFileSync(path.join(root, 'exercises.json')));
const clone = value => JSON.parse(JSON.stringify(value));

function setup() {
    const storage = new Map();
    const notices = [];
    const modals = [];
    const logs = [];
    const context = vm.createContext({
        session: {}, sessionWorkout: require('../js/workout-session.js').sessionWorkout, crypto,
        isSaving: false, currentWorkoutDay: 1, extraCreditExerciseIds: [], trainingPlanData: {}, resumedDraft: null,
        currentExerciseData: { '1_ex366': { 0: { reps: '15' } } },
        currentSetCounts: { '1_ex366': 1 }, completedExerciseState: {}, exercisePrResults: {},
        EXTRA_CREDIT_PICKS: { ex367: { reps: '12–20' } }, CONFIG: { LOCAL_STORAGE_TTL: 172800000 },
        getWorkoutData: () => ({ exercises: [{ exerciseId: 'ex366', sets: 1 }] }),
        getExercise: id => exercises[id], getExerciseForUI: id => exercises[id],
        buildWorkoutPayload: require('../js/workout-logic.js').buildWorkoutPayload,
        showNotification: (...args) => notices.push(args), openModal: id => modals.push(id),
        saveWorkoutData: async data => logs.push(clone(data)), pendingWorkoutData: null,
        renderExtraCredit() {}, document: { getElementById: () => ({ focus() {}, querySelector: () => null }) },
        getProgressStorageKey: () => 'draft',
        localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) }
    });
    for (const name of ['getExtraCreditExercises', 'addExtraCreditExercise', 'removeExtraCreditExercise',
        'getCurrentWorkout', 'getScheduledDraftKey', 'getWorkoutProgressDayKey',
        'saveWorkoutProgress', 'loadWorkoutProgress', 'completeWorkout']) {
        const match = source.match(new RegExp(`^( *)(?:async )?function ${name}\\([^]*?\\n\\1}`, 'm'));
        assert.ok(match, name);
        vm.runInContext(match[0], context);
    }
    context.drafts = require('../js/workout-storage.js').createDraftStore({
        getStorage: () => context.localStorage, getProgressStorageKey: context.getProgressStorageKey,
        getPlan: () => context.trainingPlanData, getWorkoutData: day => context.getWorkoutData(day),
        getScheduledDraftKey: context.getScheduledDraftKey
    });
    Object.assign(context, context.drafts);
    return { context, logs, modals, notices, storage };
}

test('empty optional entries do not block completion and partially filled extras log only entered sets', async () => {
    const { context, logs, modals, notices } = setup();
    context.addExtraCreditExercise('ex367');
    context.currentSetCounts.bonus_1_ex367 = 2;
    await context.completeWorkout();
    assert.deepEqual(logs[0].map(ex => ex.id), ['ex366']);

    context.currentExerciseData.bonus_1_ex367 = { 0: { reps: '12', weight: '5' } };
    await context.completeWorkout();
    assert.deepEqual(logs[1].map(ex => ex.id), ['ex366', 'ex367']);
    assert.deepEqual(logs[1][1].sets, [{ reps: 12, weight: 5 * 0.45359237, isWarmup: false, note: '' }]);
    assert.deepEqual(modals, []);
    assert.deepEqual(notices, []);

    context.currentSetCounts['1_ex366'] = 2;
    await context.completeWorkout();
    assert.deepEqual(modals, ['zeroRepsModal']);
    assert.equal(logs.length, 2);
    assert.equal(context.pendingWorkoutData.exercises.length, 2);
});

test('extra selections and entered sets stay scoped to a day and reject duplicate or unknown exercises', () => {
    const { context } = setup();
    for (const id of ['ex366', 'ex9999', 'ex367', 'ex367']) context.addExtraCreditExercise(id);
    context.currentExerciseData.bonus_1_ex367 = { 0: { reps: '9' } };
    context.saveWorkoutProgress();
    assert.deepEqual(clone(context.extraCreditExerciseIds), ['ex367']);

    context.currentWorkoutDay = 2;
    context.extraCreditExerciseIds = [];
    context.currentExerciseData = {};
    assert.equal(context.loadWorkoutProgress(), false);
    assert.deepEqual(clone(context.extraCreditExerciseIds), []);

    context.currentWorkoutDay = 1;
    assert.equal(context.loadWorkoutProgress(), true);
    assert.deepEqual(clone(context.extraCreditExerciseIds), ['ex367']);
    assert.equal(context.currentExerciseData.bonus_1_ex367[0].reps, '9');
    context.removeExtraCreditExercise('ex367');
    assert.deepEqual(clone(context.extraCreditExerciseIds), []);
    assert.equal(context.currentExerciseData.bonus_1_ex367, undefined);
    assert.equal(context.currentExerciseData['1_ex366'][0].reps, '15');
});

test('a rolling plan uses its own drafts without inheriting a weekday draft at the same index', () => {
    const { context } = setup();
    context.saveWorkoutProgress();

    context.trainingPlanData = { cycleLengthDays: 4, lastGeneratedAt: '2026-11-30T18:00:00Z' };
    assert.equal(context.loadWorkoutProgress(), false);
    context.currentExerciseData = { '1_ex355': { 0: { reps: '10' } } };
    context.saveWorkoutProgress();
    context.currentExerciseData = {};
    assert.equal(context.loadWorkoutProgress(), true);
    assert.equal(context.currentExerciseData['1_ex355'][0].reps, '10');

    context.trainingPlanData = {};
    assert.equal(context.loadWorkoutProgress(), true);
    assert.equal(context.currentExerciseData['1_ex366'][0].reps, '15');
});

function rollingDraft() {
    const h = setup();
    const c = h.context;
    c.trainingPlanData = { cycleLengthDays: 3, lastGeneratedAt: 'original', schedule: ['Push', 'Pull', 'Pull'] };
    c.getWorkoutData = day => {
        const name = c.trainingPlanData.schedule[day];
        return { name, exercises: [{ exerciseId: name === 'Pull' ? 'ex366' : 'ex355', sets: 1 }] };
    };
    return h;
}

test('rescheduling a rolling workout preserves entered sets, extras and marks, isolated from repeats', () => {
    const { context: c } = rollingDraft();
    c.addExtraCreditExercise('ex367');
    c.currentExerciseData.bonus_1_ex367 = { 0: { reps: '9' } };
    c.completedExerciseState['1_ex366'] = true;
    c.exercisePrResults['1_ex366'] = { record: true };
    c.saveWorkoutProgress();
    c.trainingPlanData.lastGeneratedAt = 'new';
    c.trainingPlanData.schedule = ['Pull', 'Push', 'Pull'];
    c.currentExerciseData = {};
    for (const day of [1, 2]) {
        c.currentWorkoutDay = day;
        assert.equal(c.loadWorkoutProgress(), false);
    }
    c.currentWorkoutDay = 0;
    assert.equal(c.loadWorkoutProgress(), true);
    assert.equal(c.currentExerciseData['0_ex366'][0].reps, '15');
    assert.equal(c.currentExerciseData.bonus_0_ex367[0].reps, '9');
    assert.equal(c.currentSetCounts['0_ex366'], 1);
    assert.equal(c.completedExerciseState['0_ex366'], true);
    assert.equal(c.exercisePrResults['0_ex366'].record, true);
    assert.equal(c.getUnscheduledDrafts().length, 0);
});

test('a removed workout can be selected and finished without clearing its replacement', async () => {
    const { context: c } = rollingDraft();
    c.saveWorkoutProgress();
    c.trainingPlanData.schedule = ['Push', 'Legs', 'Push'];
    assert.equal(c.loadWorkoutProgress(), false);
    c.currentExerciseData = { '1_ex355': { 0: { reps: '6' } } };
    c.currentSetCounts = { '1_ex355': 1 };
    c.saveWorkoutProgress();
    Object.assign(c, { unscheduledDrafts: c.getUnscheduledDrafts(), resetExtraCredit() {},
        renderExercises() {}, updateStats() {}, closeSwitchModal() {}, getWorkoutDayBadge() {},
        WorkoutDate: { getScheduleDayIndex: () => 1 } });
    vm.runInContext(source.slice(source.indexOf('function setTodaysWorkout()'),
        source.indexOf('function renderExercises()')), c);
    vm.runInContext(source.match(/^function selectWorkoutDay\([^]*?\n}/m)[0], c);
    assert.equal(c.unscheduledDrafts.length, 1);
    c.selectWorkoutDay(3);
    assert.equal(c.getCurrentWorkout().name, 'Pull');
    assert.equal(c.currentExerciseData['1_ex366'][0].reps, '15');
    const { finish } = delayedSave(c);
    const saving = c.completeWorkout();
    finish(true);
    await saving;
    assert.equal(c.getUnscheduledDrafts().length, 0);
    assert.equal(c.getCurrentWorkout().name, 'Legs');
    assert.equal(c.currentExerciseData['1_ex355'][0].reps, '6');
});

test('timestamp-keyed rolling drafts migrate by matching exercise ids and still expire', () => {
    const { context: c, storage } = rollingDraft();
    storage.set('draft', JSON.stringify({ 'previous:1': { timestamp: Date.now(),
        exerciseData: c.currentExerciseData, setCounts: c.currentSetCounts } }));
    c.currentExerciseData = {};
    assert.equal(c.loadWorkoutProgress(), true);
    assert.equal(c.currentExerciseData['1_ex366'][0].reps, '15');
    const saved = JSON.parse(storage.get('draft'));
    assert.equal(saved['previous:1'], undefined);
    saved[c.getWorkoutProgressDayKey()].timestamp -= c.CONFIG.LOCAL_STORAGE_TTL + 1;
    storage.set('draft', JSON.stringify(saved));
    assert.equal(c.loadWorkoutProgress(), false);
    assert.equal(storage.has('draft'), false);
});

function delayedSave(c) {
    let finish;
    const card = {}, button = {};
    c.document.getElementById = id => id === 'workoutCard' ? card : button;
    Object.assign(c, { window: {}, renderWorkoutPrRecap() {}, sessionLogFields: () => ({}), generateLogId: () => 'log-id', activeSeason: null, buildWorkoutPrRecap: () => [],
        saveWorkoutLog: () => new Promise(resolve => { finish = resolve; }), showButtonSuccess() {}, refreshUI() {} });
    vm.runInContext(source.match(/^async function saveWorkoutData\([^]*?\n}/m)[0], c);
    return { card, button, finish: success => finish(success) };
}

test('pending save locks the workout until failure or refresh, preserving any newer draft', async () => {
    for (const outcome of ['failed', 'saved', 'newer draft']) {
        const { context: c, storage } = rollingDraft();
        const { card, button, finish } = delayedSave(c);
        c.updateWorkoutDisplay = () => {
            assert.equal(card.inert, true);
            c.currentExerciseData = {};
            c.loadWorkoutProgress();
        };
        c.saveWorkoutProgress();
        const saving = c.completeWorkout();
        assert.equal(card.inert, true);
        assert.equal(button.disabled, true);
        if (outcome === 'newer draft') {
            c.currentExerciseData['1_ex366'][0].reps = '17';
            c.saveWorkoutProgress();
        }
        finish(outcome !== 'failed');
        await saving;
        assert.equal(card.inert, false);
        assert.equal(button.disabled, false);
        assert.equal(storage.has('draft'), outcome !== 'saved');
        assert.equal(c.currentExerciseData['1_ex366']?.[0].reps,
            outcome === 'saved' ? undefined : outcome === 'failed' ? '15' : '17');
    }
});

test('legacy weekday entries stay accessible when the plan has already replaced the lifts', () => {
    const { context: c, storage } = rollingDraft();
    delete c.trainingPlanData.cycleLengthDays;
    c.trainingPlanData.schedule = ['Push', 'Legs', 'Push'];
    storage.set('draft', JSON.stringify({ 1: { timestamp: Date.now(), exerciseData: c.currentExerciseData,
        setCounts: c.currentSetCounts } }));
    c.currentExerciseData = {};
    assert.equal(c.loadWorkoutProgress(), false);
    const [draft] = c.getUnscheduledDrafts();
    assert.equal(draft.workout.exercises[0].exerciseId, 'ex366');
    c.resumedDraft = draft;
    assert.equal(c.loadWorkoutProgress(), true);
    assert.equal(c.currentExerciseData['1_ex366'][0].reps, '15');
});
