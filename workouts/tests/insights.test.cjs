const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    bodySeries, compareSeasons, consumeBodyComparison, dateOf, dayOf, indexLogs, report
} = require('../js/insights.js');
const { muscleGroups } = require('../js/muscles.js');
const strength = require('../js/strength.js');
const date = require('../js/workout-date.js');

const start = dayOf('2026-03-07');
const iso = day => {
    const d = dateOf(start + day);
    d.setHours(11);
    return d.toISOString();
};
const catalog = {
    press: { name: 'Bench press', muscles: ['Chest','Pecs','Triceps'] },
    row: { name: 'Chest-supported row' },
    pull: { name: 'Pull up', equipment: 'Bodyweight', muscles: ['Lats'] }
};
const plan = {
    lastGeneratedAt: iso(0), cycleLengthDays: 4, schedule: ['Push','Pull','Legs','Rest'],
    workouts: {
        Push: { exercises: [{ id: 'press', sets: 3 }] },
        Pull: { exercises: [{ id: 'pull', sets: 3 }] },
        Legs: { exercises: [{ id: 'legs', sets: 3 }] },
        Rest: { exercises: [] }
    }
};
const config = { catalog, plan, now: Date.parse(iso(10)), strength, repOnly: () => false };
const record = (day, workoutName, id, ...sets) => ({ date: iso(day), workoutName, exercises: [{
    id, sets: [{ weight: 180, reps: 15, isWarmup: true }, ...sets.map(weight => ({ reps: 10, weight }))]
}] });
const build = (logs, fields) => indexLogs(logs, { ...config, ...fields });
const selected = (index, days = 8) => report(index, { start, end: start + days - 1, plan, date });
const close = (n, expected) => assert.ok(Math.abs(n - expected) < 0.0001, n + ' vs ' + expected);

test('working sets, training days and rolling comparisons use deduplicated muscle regions', () => {
    assert.deepEqual(muscleGroups(catalog.press), ['Chest','Triceps']);
    assert.deepEqual(muscleGroups(catalog.row), ['Back']);
    assert.deepEqual(muscleGroups({ name: 'Sled walk' }), []);
    const summary = selected(build([
        record(0, 'Push','press', 45, 45),
        record(4, 'Push','press', 50, 50),
        record(4, 'Manual','press', 50),
        record(6, 'Legs','legs', 20),
        record(10, 'Push','press', 55, 55),
        record(11, 'Push','press', 60)
    ]));
    assert.equal(summary.sets, 6);
    const chest = summary.muscles.find(m => m.group === 'Chest');
    assert.deepEqual([chest.sets, chest.days.size, chest.recent, chest.previous, chest.last], [5, 2, 3, 2, start + 4]);
    close(chest.pounds, 2400 / 0.45359237);
    close(chest.recentLb, 1500 / 0.45359237);
    close(chest.previousLb, 900 / 0.45359237);
    assert.equal(summary.unknown, 1);
    assert.equal(summary.trends.find(t => t.id === 'press').points.length, 2);
});

test('cycle slots distinguish missed, incomplete, due, swapped and extra sessions over DST', () => {
    const swapped = { ...record(4, 'Push', 'row', 40, 40), durationSeconds: 1800, plannedExercises: [{ exerciseId: 'row', sets: 3 }] };
    const summary = selected(build([
        { ...record(0, 'Push','press', 45, 45), durationSeconds: 2100 },
        record(1, 'Pull','pull', 0),
        record(3, 'Manual','row', 50),
        swapped
    ]), 6);
    assert.deepEqual(summary.cells.map(c => c.state), ['complete','partial','missed','extra','complete','today']);
    assert.deepEqual([summary.planned, summary.done, summary.incomplete, summary.missed], [5,2,1,1]);
    assert.equal(summary.adherence, 50);
    assert.equal(summary.averageSeconds, 1950);
    assert.equal(summary.timed, 2);
    assert.deepEqual(summary.rates, [
        { id: 'press', done: 1, total: 1 },
        { id: 'pull', done: 0, total: 1 },
        { id: 'legs', done: 0, total: 1 },
        { id: 'row', done: 1, total: 1 }
    ]);
    assert.deepEqual([summary.trends.find(t => t.id === 'pull').best, summary.trends.find(t => t.id === 'pull').repsOnly], [10,true]);
});

test('sessions before plan anchoring never become missed, future or warmup-only sets cannot drive strength', () => {
    const next = record(2, 'Push','press', 40);
    next.exercises[0].sets[1].reps = 3.2;
    const index = build([record(12, 'Push','press',100), record(0, 'Push','press'), next]);
    const summary = report(index, { start: start - 1, end: start + 2, plan, date });
    assert.equal(summary.cells[0].state, 'unknown');
    assert.equal(summary.sets, 0);
    assert.equal(summary.averageSeconds, null);
    assert.equal(summary.trends.length, 0);
    assert.equal(index.length, 2);
});

test('relative strength uses only recent weights and lean mass requires paired measurements', () => {
    const measurements = bodySeries([
        { date: iso(-31), weight: 100, bodyFat: 10 }, { date: iso(2), weight: 200 },
        { date: iso(4), bodyFat: 12 }, { date: iso(7), weight: 160, bodyFat: 22 },
        { date: iso(11), weight: 190 }
    ], config.now);
    assert.deepEqual(measurements.slice(0, 3).map(r => r.lean), [90, null, null]);
    close(measurements[3].lean, 124.8);
    const summary = selected(build([record(0, 'Push', 'press', 60), record(3, 'Push', 'press', 60), record(7, 'Push','press', 50)], { body: measurements }));
    const trend = summary.trends[0];
    assert.equal(trend.points[0].relative, null);
    close(trend.points[1].relative, 80 / 0.45359237 / 200);
    close(trend.points[2].relative, 50 * 4 / 3 / 0.45359237 / 160);
    assert.ok(trend.stalled);
    close(trend.change, -100 / 6);
});

test('Body transfers expire, require a verified matching account and can only be consumed once', () => {
    const user = { emailVerified:true, email:'Owner@example.org' };
    const packet = JSON.stringify({ time: config.now, owner: 'owner@example.org', rows: [{ weight: 170, date: iso(5) }] });
    const storage = { getItem() { return this.raw; }, removeItem() { this.raw = null; } };
    for (const [viewer, time] of [[{ ...user, emailVerified: false }, config.now],
        [{ ...user, email: 'other@test' }, config.now], [user, config.now + 300000]]) {
        storage.raw = packet;
        assert.deepEqual(consumeBodyComparison(storage, viewer, time), []);
        assert.equal(storage.raw, null);
    }
    storage.raw = packet;
    assert.equal(consumeBodyComparison(storage, user, config.now)[0].weight, 170);
    assert.deepEqual(consumeBodyComparison(storage, user, config.now), []);
});

test('season comparison requires prior season IDs and compares best sets of shared lifts only', () => {
    const current = { ...record(0, 'Push','press', 55, 50), seasonId: 'now' };
    const prior = record(-1, 'Push','press', 50, 36);
    assert.equal(compareSeasons(build([prior, current]), start, 'now'), null);
    const comparison = compareSeasons(build([current, { ...prior, seasonId: 'earlier' },
        { ...record(-25, 'Pull', 'row', 30), seasonId: 'earlier' },
        { ...record(-31, 'Push','press', 80), seasonId: 'oldest' }
    ]), start, 'now');
    assert.deepEqual([comparison.before, comparison.current, comparison.beforeSets, comparison.currentSets], [2,1,3,2]);
    assert.equal(comparison.shared.length, 1);
    close(comparison.shared[0].gain, 10);
});

test('dashboard switches reports, synchronizes measurement dates and reads older logs only on demand', async t => {
    const { mountInsights } = require('../js/insights-view.js');
    const now = new Date();
    const today = dayOf(now);
    const ago = n => dateOf(today - n).toISOString();
    const seasonDate = date.toInputValue(ago(10)).slice(0, 10);
    const body = { owner: 'test@example.org', time: +now,
        rows: [ { date: ago(6), weight: 175 }, { date: ago(2), weight: 180, bodyFat: 20 } ] };
    const reads = [];
    const node = () => ({ querySelector() { return null; }, querySelectorAll() { return []; }, scrollIntoView() {}, setAttribute() {} });
    const panel = node(), reading = node(), scrub = node();
    const views = node(), range = node();
    panel.querySelector = s => s === '#insightReading' ? reading : s === '#insightScrub' ? scrub : node();
    global.document = { getElementById: id => ({ insightPanel: panel, insightViews: views, insightRange: range })[id] || node() };
    global.window = { currentUser: { email: body.owner, emailVerified: true }, WorkoutStrength: strength, WorkoutDate: date,
        sessionStorage: { getItem: () => JSON.stringify(body), removeItem() {} },
        firebaseQuery(ref, ...filters) { return filters.filter(Boolean); },
        firebaseWhere(_, op, bound) { return [op,bound]; }, firebaseOrderBy() {}, getWorkoutCollectionRef() {},
        async firebaseGetDocs(query) { reads.push(query); return { docs: [] }; }
    };
    t.after(() => { delete global.document; delete global.window; });
    const refresh = mountInsights({ activeSeason: { startDate: seasonDate }, plan, coach: {
        renderTrainingTrends: () => '', isExerciseEligible: () => true
    }});
    const choose = report => views.onclick({ target: { closest: () => ({ dataset: { report } }) } });
    refresh({ catalog, season: {}, logs: [
        { ...record(0, 'Push', 'press', 60, 60), date: ago(5) },
        { ...record(0, 'Push', 'press', 65, 65), date: ago(2) }
    ] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(range.value, '90');
    assert.match(panel.innerHTML, /Est\. lean mass/);
    assert.match(panel.innerHTML, /Relative strength/);
    assert.match(reading.textContent, /180 lb/);
    scrub.value = String(today - 6);
    scrub.oninput();
    assert.match(reading.textContent, /175 lb/);
    choose('muscles');
    assert.match(panel.innerHTML, /data-muscle="Chest"/);
    choose('consistency');
    assert.match(panel.innerHTML, /Training calendar/);
    assert.deepEqual(reads, [[['<', ago(10)], ['>=', ago(89)]]]);
    choose('seasons');
    await new Promise(resolve => setImmediate(resolve));
    assert.match(panel.innerHTML, /No earlier season/);
    choose('seasons');
    assert.deepEqual(reads, [[['<', ago(10)], ['>=', ago(89)]], [['<', ago(89)]]]);
});
