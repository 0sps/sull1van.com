const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const { sessionWorkout, elapsedSeconds, formatClock, pauseClock, workoutMetadata,
    swapChoices, replaceInPlan, sessionRecap } = require('../js/workout-session.js');
const { sessionView } = require('../js/session-view.js');
const { generateSetHTML, buildWorkoutPayload } = require('../js/workout-logic.js');
const { createDraftStore } = require('../js/workout-storage.js');
const strength = require('../js/strength.js');
const workout = { name: 'PUSH', exercises: [
    { exerciseId: 'press', sets: 3, reps: '8-12' },
    { exerciseId: 'fly', sets: 3, reps: '8-12' }
] };

test('elapsed and rest clocks survive sleep, pause, serializing and resuming', () => {
    const state = { startedAt: 1000, restUntil: 100000 };
    pauseClock(state, 61000);
    assert.equal(elapsedSeconds(state, 200000), 60);
    const restored = JSON.parse(JSON.stringify(state));
    pauseClock(restored, 201000);
    assert.equal(restored.restUntil - 201000, 39000);
    assert.equal(elapsedSeconds(restored, 211000), 70);
    assert.equal(formatClock(elapsedSeconds(restored, 3801000)), '01:01:00');
    assert.equal(elapsedSeconds(restored, 0), 0);
    assert.equal(elapsedSeconds({}), 0);
});

test('draft resumes a checked set, timer and order after a rotation changes index', () => {
    const storage = new Map();
    const store = createDraftStore({
        getStorage: () => ({ getItem: key => storage.get(key) ?? null, setItem: (k,v) => storage.set(k,v) }),
        getProgressStorageKey: () => 'mock', getPlan: () => ({ schedule: ['PUSH'] }),
        getScheduledDraftKey: () => 'push', getWorkoutData: () => workout
    });
    const session = { sessionId: 'same-session', checked: { row: [0] }, startedAt: 1000, active: 'row',
        focused: true, swaps: { press: 'row' }, order: ['fly','row'], effort: '8', notes: '   Test   ' };
    store.save('push', { workout, workoutDay: 0, session, exerciseData: { '0_row': { 0: { reps: 5 } } } });
    const restored = store.load('push', 2);
    assert.deepEqual(restored.session, session);
    assert.equal(restored.exerciseData['2_row'][0].reps, 5);
    const changed = sessionWorkout(workout, restored.session);
    assert.deepEqual(changed.exercises.map(ex => ex.exerciseId), ['fly','row']);
    assert.equal(workout.exercises[0].exerciseId, 'press');
    const metadata = workoutMetadata(restored.session, changed);
    assert.equal(metadata.notes, 'Test');
    assert.equal(metadata.effort, 8);
    assert.equal(metadata.sessionId, 'same-session');
    assert.equal(metadata.plannedExercises[1].originalId, 'press');
    const { logExercises } = buildWorkoutPayload(changed.exercises, 2, restored.exerciseData, {}, id => ({ name: id }));
    assert.deepEqual(logExercises.map(ex => ex.id), ['row']);
});

test('permanent swap checks revision, rejects duplicates and preserves the cycle anchor', () => {
    const plan = { revision: 1, lastGeneratedAt: '2026-10-08', workouts: { PUSH: { exercises: [
        { id: 'press', sets: 4 }, { id: 'fly' }
    ] } } };
    const replace = (remote, id) => replaceInPlan(remote, plan, 'PUSH','press',id,'2026-12-01');
    assert.throws(() => replace({ ...plan, revision: 2 }, 'row'));
    assert.throws(() => replace({ ...plan, updatedAt: 'changed' }, 'row'));
    assert.throws(() => replace(plan, 'fly'));
    assert.throws(() => replace(undefined, 'row'));
    const changed = replace(plan, 'row');
    assert.equal(changed.revision, 2);
    assert.equal(changed.lastGeneratedAt, plan.lastGeneratedAt);
    assert.equal(changed.workouts.PUSH.exercises[0].sets, 4);
    assert.equal(changed.workouts.PUSH.exercises[0].id, 'row');
    assert.equal(plan.workouts.PUSH.exercises[0].id, 'press');
});

test('substitutions rank related movements with prior experience and omit scheduled lifts', () => {
    const catalog = {
        press: { name: 'Chest press', muscles: ['Chest'] },
        bench: { name: 'Dumbbell bench press', muscles: ['Chest'] },
        row: { name: 'Row', muscles: ['Back'] },
        fly: { name: 'Cable fly', muscles: ['Chest'] }
    };
    const recent = new Map([['bench', { sets: [{ reps: 8, weight: 10 }] }]]);
    const choices = swapChoices('press', catalog, new Set(['press','fly']), recent);
    assert.deepEqual(choices.map(c => c.id), ['bench','row']);
    assert.equal(choices[0].equipment, 'dumbbell');
    assert.match(choices[0].detail, /Last time/);
});

test('post-workout comparisons exclude the current log, escape notes, and compare bodyweight by reps', () => {
    const log = { id: 1, date: '2026-08-02', workoutName: 'Push', durationSeconds: 100,
        notes: '<script>', effort: 7, exercises: [
            { id: 'press', name: 'Chest press', sets: [{ reps: 10, weight: 45 }, { isWarmup: true, weight: 20, reps: 8 }] },
            { id: 'pull', name: 'Pull up', sets: [{ reps: 12, weight: 0 }] }
        ] };
    const prior = { ...log, id: 0, date: '2026-07-01', exercises: [
        { id: 'press', sets: [{ reps: 10, weight: 40 }] }, { id: 'pull', sets: [{ reps: 11, weight: 0 }] }
    ] };
    const html = sessionRecap(log, [log, prior], 'Tomorrow · REST', () => 'Try 12', { pull: { equipment: 'Bodyweight' } }, strength);
    assert.match(html, /2 of 2 lifts/);
    assert.match(html, /\+1 working reps vs previous/);
    assert.match(html, /\+1 best-set reps/);
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /01:40/);
    assert.match(html, /Next · Try 12/);
    assert.match(html, /Workout 2 this season/);
    assert.doesNotMatch(html, /NaN|<script>/);
});

test('set tracking is distinct from edit, manual and extra-credit inputs', () => {
    const options = { key: '0_press', exerciseId: 'press', setIdx: 0, isWarmup: true };
    const row = generateSetHTML(options);
    assert.match(row, /data-check="press"/);
    assert.match(row, /Weight \(lb\)/);
    assert.match(row, /inputmode="decimal"/);
    for (const mode of ['isManual','isEdit','isOptional']) {
        assert.doesNotMatch(generateSetHTML({ ...options, [mode]: true }), /data-check/);
    }
});

test('overview auto-starts once and repeated entries do not reset elapsed time', () => {
    const state = { startedAt: 1000 };
    const view = sessionView({ read: () => ({ state }) });
    view.startEntry();
    assert.equal(state.startedAt, 1000);
});

test('shared navigation links select the correct logger page and history traversal restores the active tab', () => {
    const source = file => readFileSync(join(__dirname, '../js', file), 'utf8');
    const node = {};
    vm.runInNewContext(source('navigation.js'), { document: { getElementById: () => node, body: { dataset: { workoutsPage: 'body' } } } });
    const names = ['workout', 'plan', 'library', 'history'];
    for (const name of names) assert.ok(node.innerHTML.includes(`href="app.html#${name}"`));
    const tabs = names.map(tab => ({
        dataset: { tab }, classList: { toggle() {} }, addEventListener(type, fn) { this[type] = fn; },
        setAttribute(key, value) { this[key] = value; }, removeAttribute(key) { delete this[key]; }
    }));
    const panels = Object.fromEntries(names.map(name => [name + 'Tab', { style: {} }]));
    const location = { hash: '#plan' };
    const window = { location, history: { pushState(_, __, hash) { location.hash = hash; } },
        scrollTo() {}, addEventListener(type, fn) { this[type] = fn; } };
    const c = vm.createContext({ window, renderFullHistory() {}, live: { sync() {} },
        document: { querySelectorAll: () => tabs, getElementById: id => panels[id] } });
    const app = source('workout-app.js');
    vm.runInContext(app.slice(app.indexOf('function setupTabs()'), app.indexOf('function renderFullHistory()')), c);
    c.setupTabs();
    function visible(name) {
        assert.deepEqual(Object.keys(panels).filter(id => panels[id].style.display === 'block'), [name + 'Tab']);
        assert.deepEqual(tabs.filter(t => t['aria-current'] === 'page').map(t => t.dataset.tab), [name]);
    }
    visible('plan');
    tabs[3].click();
    assert.equal(location.hash, '#history');
    visible('history');
    location.hash = '#plan';
    window.hashchange();
    visible('plan');
    location.hash = '#unknown';
    window.hashchange();
    visible('workout');
});

test('an empty row separates goals from actual input and exposes one Log action', () => {
    const options = { key: '0_press', exerciseId: 'press', setIdx: 1, targetReps: 10, targetWeight: 95 };
    const row = generateSetHTML(options);
    assert.equal(row.match(/value=""/g).length, 2);
    assert.doesNotMatch(row, /placeholder="(?:95|10)"/);
    assert.equal(row.match(/data-check="press"/g).length, 1);
    assert.match(row, /aria-label="Log set 2"[^>]*>Log<\/button>/);
    const edited = generateSetHTML({ ...options, weight: '87.5', reps: '9' });
    assert.match(edited, /value="87.5" data-type="weight"/);
    assert.match(edited, /value="9" data-type="reps"/);
});

test('exercise actions stay in an initially collapsed menu while Add set remains accessible', () => {
    const { generateExerciseHTML } = require('../js/workout-logic.js');
    const card = generateExerciseHTML({ id: 'press', name: 'Push & "Press"' }, '0_press', '', { hasProgressionTarget: true });
    assert.match(card, /aria-controls="options-0_press" aria-expanded="false" aria-label="Options for Push &amp; &quot;Press&quot;"/);
    const menu = card.slice(card.indexOf('id="options-0_press"'), card.indexOf('class="sets-grid"'));
    assert.match(menu, /^id="options-0_press" hidden/);
    for (const option of ['Swap', 'History', 'Coach', 'Remove last set', 'Finish exercise early']) assert.ok(menu.includes(option));
    assert.doesNotMatch(menu, /Add set/);
    assert.match(card, /Add set/);
});

test('the shared navigation and workout controls stay in the normal page flow', () => {
    const file = path => readFileSync(join(__dirname, '..', path), 'utf8');
    for (const page of ['app', 'progression', 'body', 'training-plan-editor']) {
        assert.match(file(page + '.html'), /<\/header>\s*<nav id="workoutNav"/);
    }
    for (const sheet of ['css/session.css', 'css/shell.css']) {
        const rules = file(sheet).matchAll(/([^{}]+)\{([^{}]*)\}/g);
        for (const [, selectors, styles] of rules) {
            if (/\.log-nav|#sessionBar|#restPanel/.test(selectors)) {
                assert.doesNotMatch(styles, /position:\s*(?:fixed|sticky)/);
            }
        }
    }
    assert.doesNotMatch(file('app.html'), /id="sessionAction"/);
});
