const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('a 60-workout render builds one season snapshot and both charts reuse the computed lift', () => {
    const elements = new Map();
    const document = {
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, {
                dataset: {}, classList: { toggle() {} }, style: { setProperty() {} }, setAttribute() {}, removeAttribute() {}
            });
            return elements.get(id);
        },
        addEventListener() {}, fonts: { ready: Promise.resolve() }
    };
    const context = vm.createContext({
        Date: class extends Date {
            constructor(...args) { super(...(args.length ? args : [Date.UTC(2026, 5, 1, 12)])); }
            static now() { return Date.UTC(2026, 5, 1, 12); }
        },
        document, addEventListener() {}, setTimeout() {}, ResizeObserver: class { observe() {} }
    });
    context.window = context;
    for (const script of ['workout-date', 'strength', 'records', 'coach', 'config-loader']) {
        vm.runInContext(read('js/' + script + '.js'), context);
    }
    let historyReads = 0, bestSetCalls = 0, snapshots = 0, timelines = 0;
    const create = context.WorkoutCoach.create;
    context.WorkoutCoach.create = options => {
        const coach = create({
            ...options,
            getWorkoutLogs: () => { historyReads++; return options.getWorkoutLogs(); }
        });
        return {
            ...coach,
            getSeasonSnapshot: args => { snapshots++; return coach.getSeasonSnapshot(args); }
        };
    };
    const best = context.WorkoutStrength.getBestEstimatedOneRepMax;
    context.WorkoutStrength = {
        ...context.WorkoutStrength,
        getBestEstimatedOneRepMax(...args) { bestSetCalls++; return best(...args); }
    };
    const html = read('progression.html');
    const script = html.slice(html.lastIndexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'));
    vm.runInContext(script, context);
    const tracker = vm.runInContext('recordTracker', context);
    const timeline = tracker.getPRTimeline;
    tracker.getPRTimeline = () => { timelines++; return timeline(); };
    context.logs = Array.from({ length: 60 }, (_, i) => ({
        id: String(i), date: new Date(Date.UTC(2026, 0, i + 2, 12)).toISOString(),
        exercises: [{ id: 'lift', name: 'Row', sets: [{ weight: i + 30, reps: 10 }] }]
    }));
    vm.runInContext(`
        workoutLogs = logs;
        activeSeason = { startDate: '2026-01-01' };
        trainingPlanData = { schedule: Array(7).fill('Pull'), workouts: {
            Pull: { exercises: [{ id: 'lift', sets: 2, reps: '8-10' }] }
        } };
        progressionPlanData = { durationWeeks: 12, exercises: { lift: { goalIncreaseKg: 10 } } };
        exercisesData = { lift: { name: 'Row', equipment: 'Machine' } };
        renderAll();
    `, context);
    assert.equal(snapshots, 1);
    assert.equal(timelines, 1);
    assert.equal(historyReads, 2, 'one history read for the snapshot and one for this lift');
    assert.ok(bestSetCalls >= 60);
    const charts = elements.get('chartContainer').innerHTML;
    assert.equal((charts.match(/class="chart-point"/g) || []).length, 120);
    assert.doesNotMatch(charts, /NaN|Infinity|undefined/);
    historyReads = bestSetCalls = 0;
    vm.runInContext('renderSelectedChart()', context);
    assert.equal(historyReads, 0);
    assert.equal(bestSetCalls, 0);
    assert.equal(elements.get('chartContainer').innerHTML, charts);
    // A separate render must reflect a changed history, even for the same lift.
    vm.runInContext('workoutLogs = []; renderAll()', context);
    assert.equal(timelines, 2);
    assert.equal(snapshots, 2);
    assert.match(elements.get('chartContainer').innerHTML, /No strength estimates/);
    assert.match(elements.get('chartContainer').innerHTML, /No working weight/);
});
