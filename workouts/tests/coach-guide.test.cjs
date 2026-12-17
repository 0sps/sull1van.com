const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const { displayWeight, lbsToKg } = require('../js/workout-logic.js');

const planned = { sets: 3, reps: '8-12' };
function log(day, reps, load = 95, ids = ['press']) {
    return { date: `2026-10-${String(day).padStart(2, '0')}T10:00:00Z`,
        exercises: ids.map(id => ({ id, sets: [
            { reps: 40, weight: lbsToKg(150), isWarmup: true },
            ...reps.map(reps => ({ reps, weight: lbsToKg(load) }))
        ] })) };
}
function fixture(history, settings) {
    const storage = new Map();
    if (settings) storage.set('seans-log:guide:one:press', JSON.stringify(settings));
    const window = {
        WorkoutDate: require("../js/workout-date.js"), currentUser: { uid: "one" },
        localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) }
    };
    for (const file of ['strength.js', 'coach.js']) {
        vm.runInNewContext(readFileSync(join(__dirname, '../js', file), 'utf8'), { window });
    }
    const coach = window.WorkoutCoach.create({
        getWorkoutLogs: () => history,
        getExerciseData: id => ({ name: id, equipment: id === 'pullup' ? 'Bodyweight' : 'Machine' }),
        getNow: () => new Date('2026-10-30T11:00:00Z'),
        getSeasonStartDate: () => '2026-10-01',
        useLiftGuides: true, displayWeight, lbsToKg
    });
    const season = coach.createSeason();
    return { coach, season, window, guide: (id = 'press', ex = planned) => coach.getLiftGuide(id, ex, season),
        target: () => coach.buildCoachRecommendation('press', planned, season) };
}

test('a complete matched session suggests a rep per working set using the same load', () => {
    const { guide, target } = fixture([log(24, [9, 8]), log(28, [10, 9])]);
    assert.equal(guide().previous, '95 lb × 10, 9');
    assert.equal(guide().today, '95 lb · 11, 10 reps');
    assert.match(guide().milestone, /12 reps on all 2/);
    assert.match(guide().confidence, /High confidence · 2 complete/);
    assert.equal(target().targetWeightDisplay, 95);
    assert.ok(target().referenceEstimatedMaxKg > lbsToKg(95));
    assert.equal(target().action, 'repeat');
});

test('the grid respects equipment offset, fractional increments, cap and the upper-rep milestone', () => {
    const settings = { first: 15, step: 2.5, ceiling: 98 };
    const first = fixture([log(28, [12, 11])], settings);
    assert.equal(first.guide().targetLbs, 95);
    assert.deepEqual(Array.from(first.guide().reps), [12, 12]);
    const next = fixture([log(28, [12, 12])], settings);
    const target = next.target();
    assert.equal(next.guide().targetLbs, 97.5);
    assert.equal(next.coach.formatGuideWeight(target.targetWeightKg), '97.5 lbs');
    assert.deepEqual(Array.from(next.guide().reps), [8, 8]);
    assert.equal(next.coach.getNextLoadKg(target.referenceEstimatedMaxKg, target, target.recentSession.workingSets), target.targetWeightKg);
    assert.equal(fixture([log(28, [12, 12], 97.5)], settings).guide().targetLbs, 97.5);
    assert.equal(fixture([log(28, [8, 8], 95)], { first: 8, step: 10 }).guide().targetLbs, 98);
    const evaluation = next.coach.evaluateProgressionSets([{ weight: lbsToKg(97.5), reps: 8 }, { weight: lbsToKg(97.5), reps: 8 }], target);
    assert.equal(evaluation.planComplete, true);
    assert.equal(evaluation.strengthProgressEarned, false);
});

test('return mode uses the lower available setting without altering the season reference', () => {
    const history = [log(3, [12, 12], 100)];
    const { guide, target } = fixture(history, { first: 5, step: 10 });
    assert.equal(guide().returning, true);
    assert.equal(guide().targetLbs, 85);
    assert.equal(fixture(history, { reduction: 0 }).guide().targetLbs, 100);
    assert.equal(target().referenceEstimatedMaxKg, fixture(history, { gap: 30 }).target().referenceEstimatedMaxKg);
    assert.equal(fixture([log(20, [12, 12], 100)], { gap: 7, reduction: 20 }).guide().targetLbs, 80);
});

test('rep-only guides work without loads and keep warmups and invalid rows out of goals', () => {
    const historical = log(28, [3, 2, -8, 4.3], 0, ['pullup']);
    historical.exercises[0].sets.forEach(set => delete set.weight);
    const { guide, coach } = fixture([historical]);
    const advice = guide('pullup');
    assert.equal(advice.previous, '3, 2 reps');
    assert.equal(advice.today, '4, 3 reps');
    assert.equal(advice.targetLbs, null);
    assert.doesNotMatch(coach.renderLiftGuide(advice), /stepLbs|undefined|NaN/);
    assert.match(fixture([log(2, [10, 10], 0, ['pullup'])]).guide('pullup').today, /2 × 9 reps/);
    assert.match(guide('pullup', { ...planned, reps: 'AMRAP' }).today, /numeric rep range/);
});

test('missing, incomplete, stale and future data never fabricate previous results', () => {
    const { guide } = fixture([log(31, [10, 10]), log(29, [])]);
    assert.equal(guide().previous, 'No working sets');
    assert.match(guide().today, /Choose a load/);
    assert.match(guide().confidence, /0 complete/);
    assert.match(fixture([log(3, [8, 8])]).guide().confidence, /Returning · 0 complete/);
    assert.match(fixture([log(28, [10])]).guide().confidence, /Low confidence/);
    assert.equal(fixture([]).guide().targetLbs, null);
});

test('three comparable sessions distinguish plateaus and multi-lift declines', () => {
    const declining = [log(19, [12, 10], 95, ['press', '<row>']), log(22, [10, 10], 95, ['press', '<row>']), log(29, [9, 8], 95, ['press', '<row>'])];
    const f = fixture(declining);
    assert.match(f.guide().trend, /Decline · 22 → 20 → 17/);
    const html = f.coach.renderTrainingTrends(f.season);
    assert.match(html, /Possible fatigue · 2 lifts/);
    assert.match(html, /&lt;row&gt;/);
    const flat = [log(19, [10, 10]), log(23, [10, 10]), log(28, [10, 10])];
    assert.match(fixture(flat).guide().trend, /Plateau/);
    assert.equal(fixture([log(19, [12, 10]), log(24, [10, 9], 100), log(29, [9, 9])]).guide().trend, '');
    assert.equal(fixture([log(19, [12, 10]), log(29, [10, 9]), log(29, [9, 9])]).guide().trend, '');
    assert.equal(fixture([log(1, [12, 10]), log(23, [10, 9]), log(29, [9, 9])]).guide().trend, '');
    flat[1].plannedExercises = [{ exerciseId: 'press', sets: 4 }];
    assert.equal(fixture(flat).guide().trend, '');
});

test('setting changes refresh only after a successful scoped save and invalidate the cached prescription', () => {
    const { coach, guide, window } = fixture([log(28, [12, 12])]);
    const fields = { stepLbs: 5, firstLbs: 5, ceilingLbs: 4, returnDays: 21, reduction: 10 };
    const error = {};
    const form = { dataset: { liftSettings: 'press' }, elements: { namedItem: name => ({ value: fields[name] }) }, querySelector: () => error };
    let submit, refreshes = 0;
    coach.bindGuideSettings({ addEventListener(name, fn) { submit = () => fn({ target: form, preventDefault() {} }); }, querySelectorAll: () => [] }, () => refreshes++);
    assert.equal(guide().targetLbs, 95);
    submit();
    assert.match(error.textContent, /maximum/i);
    assert.equal(refreshes, 0);
    fields.ceilingLbs = 180;
    submit();
    assert.equal(refreshes, 1);
    assert.equal(guide().targetLbs, 100);
    window.currentUser.uid = 'two';
    assert.equal(guide().targetLbs, 95);
    window.localStorage.setItem = () => { throw new Error('Quota exceeded'); };
    submit();
    assert.match(error.textContent, /storage/);
    assert.equal(refreshes, 1);
});

test('today’s focus distinguishes a rep-only day from a rest day', () => {
    const { coach, season } = fixture([log(28, [7, 8], 0, ['pullup'])]);
    const source = readFileSync(join(__dirname, '../js/workout-app.js'), 'utf8');
    const workout = { exercises: [{ ...planned, exerciseId: 'pullup' }] };
    const nodes = {};
    const page = vm.createContext({
        coach, getCoachSeason: () => season, getWorkoutData: () => workout, getExerciseForUI: () => ({ name: 'Pull Up' }),
        activeSeason: {}, trainingPlanData: {}, DateFormats: {}, formatDate: String,
        WorkoutDate: require('../js/workout-date.js'),
        document: { getElementById(id) { return nodes[id] ??= { classList: { toggle() {} } }; } }
    });
    vm.runInContext(source.slice(source.indexOf('function updateStats()'), source.indexOf('function renderPlanView()')), page);
    page.updateStats();
    assert.equal(nodes.coachFocusValue.textContent, 'Pull Up');
    assert.equal(nodes.coachFocusDetail.textContent, '8, 9 reps');
    workout.exercises = [];
    page.updateStats();
    assert.equal(nodes.coachFocusValue.textContent, 'RECOVERY DAY');
});

test('the logger puts the target in the summary and keeps history and settings inside', () => {
    const { coach, guide } = fixture([log(24, [9, 8]), log(28, [10, 9])]);
    const html = coach.renderLiftGuide(guide(), { compact: true });
    const [summary, expanded] = html.split('</summary>');
    assert.match(summary, /<details>\s*<summary>.*Target.*11, 10 reps at 95 lb/);
    assert.doesNotMatch(summary, /Last|stepLbs/);
    assert.match(expanded, /Last.*95 lb × 10, 9/);
    assert.match(expanded, /name="stepLbs"/);
});

test('Today describes the working sets in entry order and keeps trends in the disclosure', () => {
    const { coach, guide } = fixture([log(28, [9, 9])]);
    const [summary, expanded] = coach.renderLiftGuide({ ...guide(), trend: 'Review load' }, { compact: true }).split('</summary>');
    assert.match(summary, /2 sets of 10 at 95 lb/);
    assert.doesNotMatch(summary, /Review load/);
    assert.match(expanded, /Review load/);
    const body = coach.renderLiftGuide(guide('pullup'), { compact: true }).split('</summary>')[0];
    assert.match(body, /2 sets of 8/);
    assert.doesNotMatch(body, /lb|Choose a load/);
});
