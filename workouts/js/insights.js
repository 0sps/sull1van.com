import { muscleGroups, muscleNames } from './muscles.js';
import { kgToLbs } from './workout-logic.js';

// Calendar arithmetic uses integer local days so a DST change never skips a slot.
export function dayOf(value) {
    const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? value + 'T00:00:00' : value);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000;
}

export function dateOf(day) {
    const utc = new Date(day * 86400000);
    return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
}

const positive = value => Number.isFinite(+value) && +value > 0;
const list = items => Array.isArray(items) ? items : [];
const exerciseId = entry => entry?.exerciseId || entry?.id;

export function bodySeries(measurements, now = Date.now()) {
    const records = list(measurements).filter(row => Date.parse(row?.date) <= now)
        .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    return records.map(record => {
        const weight = positive(record.weight) ? +record.weight : null;
        const bodyFat = positive(record.bodyFat) && +record.bodyFat < 100 ? +record.bodyFat : null;
        return { day: dayOf(record.date), weight, bodyFat, waist: positive(record.waist) ? +record.waist : null,
            lean: weight && bodyFat ? weight * (1 - bodyFat / 100) : null };
    });
}

export function consumeBodyComparison(storage, user, now = Date.now()) {
    const key = 'workouts:compare-body';
    const raw = storage.getItem(key);
    if (!raw) return [];
    storage.removeItem(key);
    const packet = JSON.parse(raw);
    if (!user?.emailVerified || !user.email || user.email.toLowerCase() !== packet?.owner ||
        !(now >= packet.time && now - packet.time < 5 * 60 * 1000)) return [];
    return bodySeries(packet.rows, now);
}

// Build one index when the underlying logs change. Selecting a time window
// or another metric never re-runs the strength calculator.
export function indexLogs(logs, { catalog, plan, body = [], now = Date.now(), strength, repOnly }) {
    const anchor = dayOf(plan.lastGeneratedAt);
    const weights = body.filter(m => m.weight);
    const ordered = logs.filter(log => log?.date && Date.parse(log.date) <= now)
        .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    let wi = -1;
    return ordered.map(log => {
        const day = dayOf(log.date);
        while (wi + 1 < weights.length && weights[wi + 1].day <= day) wi++;
        // Compare only against a recent weigh-in, never a later calendar day.
        const bw = wi >= 0 && day - weights[wi].day <= 30 ? weights[wi].weight : null;
        const grouped = new Map();
        for (const ex of list(log.exercises)) {
            const id = exerciseId(ex);
            if (!id) continue;
            if (!grouped.has(id)) grouped.set(id, { ...catalog[id], name: catalog[id]?.name || ex.name || id, sets: [] });
            const lift = grouped.get(id);
            for (const set of list(ex.sets)) {
                if (set && !set.isWarmup && Number.isInteger(+set.reps) && +set.reps > 0) lift.sets.push(set);
            }
        }
        const lifts = new Map();
        let sets = 0;
        for (const [id, exercise] of grouped) {
            const repsOnly = repOnly(id) || /body\s*weight/i.test(exercise.equipment) || strength.getExerciseStrengthProfile(exercise).mode === 'repsOnly';
            const work = exercise.sets.filter(set => repsOnly || positive(set.weight));
            if (!work.length) continue;
            const estimate = repsOnly ? null : strength.getBestEstimatedOneRepMax(exercise, work);
            const value = repsOnly ? Math.max(...work.map(set => +set.reps)) : kgToLbs(estimate?.estimatedMaxKg);
            const pounds = repsOnly ? 0 : kgToLbs(work.reduce((sum, set) => sum + set.weight * set.reps, 0));
            sets += work.length;
            lifts.set(id, { id, name: exercise.name, groups: muscleGroups(exercise), day, sets: work.length, pounds, repsOnly,
                value: positive(value) ? value : null, relative: bw && !repsOnly && positive(value) ? value / bw : null });
        }
        const current = !Number.isFinite(anchor) || day >= anchor;
        const namedPlan = current && Object.hasOwn(plan.workouts || {}, log.workoutName) ? plan.workouts[log.workoutName] : null;
        const intended = list(log.plannedExercises ?? namedPlan?.exercises);
        const goals = intended.filter(ex => exerciseId(ex) && !ex.isOptional).map(ex => {
            const id = exerciseId(ex);
            const required = Math.max(1, Number(ex.workingSets) || (Number(ex.sets) || 3) - 1);
            return { id, done: (lifts.get(id)?.sets || 0) >= required };
        });
        return { day, sets, lifts, goals, season: log.seasonId, name: log.workoutName, duration: positive(log.durationSeconds) ? +log.durationSeconds : null };
    });
}

function attendance(rows, { start, end, plan, date }) {
    const byDay = new Map();
    for (const row of rows) {
        if (!byDay.has(row.day)) byDay.set(row.day, []);
        byDay.get(row.day).push(row);
    }
    const anchor = dayOf(plan.lastGeneratedAt);
    const cells = [];
    const rates = new Map();
    let planned = 0, done = 0, incomplete = 0, missed = 0;
    for (let day = start; day <= end; day++) {
        const logged = byDay.get(day) || [];
        const known = !Number.isFinite(anchor) || day >= anchor;
        const expected = known && plan.schedule?.[date.getScheduleDayIndex(plan, dateOf(day))];
        const due = expected && plan.workouts?.[expected]?.exercises?.length;
        const match = due && logged.find(row => row.name === expected && row.goals.length && row.goals.every(g => g.done));
        const attempt = due && (match || logged.find(row => row.name === expected));
        const state = match ? 'complete' : attempt ? 'partial' : due ? day === end ? 'today' : 'missed' : logged.length ? 'extra' : known ? 'rest' : 'unknown';
        if (match) done++;
        if (state === 'missed') missed++;
        if (state === 'partial') incomplete++;
        if (due) planned++;
        // A swap changes the intended exercise on that date. Count missed
        // planned opportunities too, but never penalize a workout still due.
        const opportunities = attempt ? attempt.goals : state === 'missed'
            ? plan.workouts[expected].exercises.filter(ex => !ex.isOptional).map(ex => ({ id: exerciseId(ex) })) : [];
        for (const g of opportunities) {
            if (!rates.has(g.id)) rates.set(g.id, { id: g.id, done: 0, total: 0 });
            const rate = rates.get(g.id);
            if (g.done) rate.done++;
            rate.total++;
        }
        cells.push({ day, state, name: due ? expected : '', logged: logged.map(r => r.name), sets: logged.reduce((n, r) => n + r.sets, 0) });
    }
    const finished = done + missed + incomplete;
    return { cells, rates: [...rates.values()], planned, done, missed, incomplete, adherence: finished ? 100 * done / finished : null };
}

function strengthTrends(rows) {
    const series = new Map();
    for (const row of rows) {
        for (const lift of row.lifts.values()) {
            if (!lift.value) continue;
            if (!series.has(lift.id)) series.set(lift.id, { id: lift.id, name: lift.name, repsOnly: lift.repsOnly, points: [] });
            const points = series.get(lift.id).points;
            if (points.at(-1)?.day !== lift.day) points.push(lift);
            else if (lift.value > points.at(-1).value) points[points.length - 1] = lift;
        }
    }
    return [...series.values()].map(lift => {
        const p = lift.points, last = p.at(-1).value;
        const change = p.length >= 2 ? (last / p[0].value - 1) * 100 : null;
        const stalled = p.length >= 3 && Math.max(p.at(-2).value, last) <= p.at(-3).value;
        return { ...lift, change, stalled, best: Math.max(...p.map(point => point.value)) };
    }).sort((a,b) => (b.change ?? -Infinity) - (a.change ?? -Infinity) || a.name.localeCompare(b.name));
}

export function report(index, options) {
    const { start, end, plan } = options;
    const rows = index.filter(row => row.day >= start && row.day <= end);
    const cycle = plan.cycleLengthDays || 7;
    const muscles = new Map(muscleNames.map(group => [group, { group, sets: 0, days: new Set(), lifts: new Set(), recent: 0, previous: 0, pounds: 0, recentLb: 0, previousLb: 0, last: null }]));
    let unknown = 0;
    for (const row of index) {
        if (row.day > end) continue;
        for (const lift of row.lifts.values()) {
            if (!lift.groups.length && row.day >= start) unknown += lift.sets;
            for (const name of lift.groups) {
                const group = muscles.get(name);
                group.last = row.day;
                if (row.day > end - cycle) {
                    group.recent += lift.sets;
                    group.recentLb += lift.pounds;
                } else if (row.day > end - 2 * cycle) {
                    group.previous += lift.sets;
                    group.previousLb += lift.pounds;
                }
                if (row.day < start) continue;
                group.sets += lift.sets;
                group.pounds += lift.pounds;
                group.days.add(row.day);
                group.lifts.add(lift.name);
            }
        }
    }
    const timed = rows.filter(row => row.duration);
    return {
        ...attendance(rows, options), workouts: rows.length, sets: rows.reduce((n,row) => n + row.sets, 0),
        averageSeconds: timed.length ? timed.reduce((sum, row) => sum + row.duration, 0) / timed.length : null,
        timed: timed.length, trends: strengthTrends(rows), muscles: [...muscles.values()], unknown, cycle
    };
}

export function compareSeasons(index, start, seasonId) {
    const past = index.filter(row => row.day < start && row.season && row.season !== seasonId);
    const previous = past.at(-1)?.season;
    if (!previous) return null;
    const before = past.filter(row => row.season === previous);
    const current = index.filter(row => row.day >= start);
    const prior = new Map(strengthTrends(before).map(lift => [lift.id, lift]));
    const shared = strengthTrends(current).filter(lift => prior.has(lift.id)).map(lift => ({
        ...lift, previous: prior.get(lift.id).best, gain: (lift.best / prior.get(lift.id).best - 1) * 100
    }));
    return { previous, before: before.length, current: current.length, shared,
        beforeSets: before.reduce((sum,row) => sum + row.sets, 0), currentSets: current.reduce((sum,row) => sum + row.sets, 0) };
}
