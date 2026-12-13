const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const {
    buildWorkoutPayload, loggedSet, lbsToKg, logTotals, validateWorkoutInput,
    validateAndCleanWorkout, generateLogEntryHTML, buildWorkoutCSV
} = require('../js/workout-logic.js');

test('a draft converts pounds to kg once and keeps optional blank rows out of confirmation', () => {
    const rows = { '1_lift': { 0: { weight: '22.5', reps: '10' } } };
    const plan = [{ exerciseId: 'lift', sets: 1 }, { exerciseId: 'extra', isOptional: true, sets: 2 }];
    const { hasEmptySets, logExercises } = buildWorkoutPayload(plan, 1, rows, {}, id => ({ name: id }));
    assert.equal(hasEmptySets, false);
    assert.equal(logExercises.length, 1);
    const [set] = logExercises[0].sets;
    assert.deepEqual(set, { reps: 10, weight: lbsToKg(22.5), isWarmup: true, note: '' });
    assert.equal(loggedSet(rows['1_lift'][0]).isWarmup, false);
    assert.equal(rows['1_lift'][0].weight, '22.5');
    const log = { date: '2026-12-01', id: 'sample', exercises: logExercises, workoutName: '<test>' };
    assert.deepEqual(logTotals(log), { sets: 1, volumeKg: lbsToKg(22.5) * 10 });
    const entry = generateLogEntryHTML(log);
    assert.match(entry, /225 lbs/);
    assert.match(entry, /&lt;test&gt;/);
    assert.match(entry, /data-action="export-log"/);
});

test('validation keeps blank draft rows but excludes them from the submitted workout', () => {
    assert.equal(validateWorkoutInput('weight', '22.53').sanitizedValue, '22.5');
    assert.equal(validateWorkoutInput('reps', '-3').isValid, false);
    const rows = [{ sets: [{ reps: 0 }, { reps: 9 }] }];
    const { cleanedExercises, hasZeroReps } = validateAndCleanWorkout(rows);
    assert.equal(hasZeroReps, true);
    assert.deepEqual(cleanedExercises[0].sets, [{ reps: 9 }]);
    assert.equal(rows[0].sets.length, 2);
});

test('explicit single and season CSV exports preserve kg, warmups, and quoted catalog names', () => {
    const catalog = { lift: { exportName: 'Row, narrow', multiplier: 2 } };
    const log = { date: '2026-11-15T12:00:00Z', exercises: [{ id: 'lift', sets: [{ weight: 50, reps: 8, isWarmup: true }] }] };
    const single = buildWorkoutCSV([log], catalog).trim().split('\n');
    const season = buildWorkoutCSV([log, log], catalog).trim().split('\n');
    assert.equal(single.length, 2);
    assert.match(single[1], /,"Row, narrow",8,50,0\.0,0\.0,0\.0,0\.0,True,,2\.0$/);
    assert.deepEqual(season, [...single, single[1]]);
});

for (const base of ['/', '/workouts/']) {
    test('logger modules are cached and available on network failure at ' + base, async () => {
        const read = file => readFileSync(join(__dirname, '..', file), 'utf8');
        const location = new URL('https://example.test' + base + 'service-worker.js');
        const handlers = {}, cached = new Map();
        const cache = {
            async addAll(assets) { await Promise.all(assets.map(asset => this.add(asset))); },
            async add(asset) {
                if (!asset.startsWith('./')) return;
                const url = new URL(asset, location).href;
                assert.equal(cached.has(url), false);
                cached.set(url, read(asset));
            }
        };
        const sandbox = {
            URL, console: { log() {} },
            self: { location, addEventListener(type, fn) { handlers[type] = fn; } },
            caches: { open: async () => cache, match: async request => cached.get(request.url) },
            fetch: async () => { throw new Error('offline'); }
        };
        vm.runInNewContext(read('service-worker.js'), sandbox);
        let ready;
        handlers.install({ waitUntil(promise) { ready = promise; } });
        await ready;
        const files = ['app.html', 'css/workout.css', 'js/workout-app.js'];
        const imports = read('js/workout-app.js').matchAll(/from '\.\/(.+?)'/g);
        for (const [, file] of imports) files.push('js/' + file);
        for (const file of files) {
            const url = new URL(file, location).href;
            let response;
            handlers.fetch({ request: { url }, respondWith(promise) { response = promise; } });
            assert.equal(await response, read(file), file);
        }
        const icons = [...cached.keys()].filter(url => url.endsWith('.png'));
        assert.equal(icons.length, 1);
        const manifest = JSON.parse(read('manifest.json'));
        assert.equal(icons[0], new URL(manifest.icons[0].src, location).href);
        const png = readFileSync(join(__dirname, '..', manifest.icons[0].src));
        assert.equal(manifest.icons[0].sizes, png.readUInt32BE(16) + 'x' + png.readUInt32BE(20));
    });
}
