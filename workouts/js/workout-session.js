import { muscleGroups } from './muscles.js';
import { escapeHtml, kgToLbs, logTotals } from './workout-logic.js';

// Only the original plan identifies the draft. Swaps and display order belong to the session.
export function sessionWorkout(source, state) {
    if (!state.swaps && !state.order) return source;
    const exercises = source.exercises.map(ex => {
        const replacement = state.swaps?.[ex.exerciseId];
        return replacement ? { ...ex, exerciseId: replacement, originalId: ex.exerciseId } : ex;
    });
    if (state.order) {
        const rank = new Map(state.order.map((id, index) => [id, index]));
        exercises.sort((a, b) => (rank.get(a.exerciseId) ?? Infinity) - (rank.get(b.exerciseId) ?? Infinity));
    }
    return { ...source, exercises };
}

export function elapsedSeconds(session, now = Date.now()) {
    if (!session.startedAt) return 0;
    return Math.max(0, Math.floor(((session.pausedAt || now) - session.startedAt - (session.pausedMs || 0)) / 1000));
}

export function formatClock(seconds) {
    const minutes = Math.floor(seconds / 60);
    return [minutes >= 60 ? Math.floor(minutes / 60) : null, minutes % 60, seconds % 60]
        .filter(n => n !== null).map(n => String(n).padStart(2, '0')).join(':');
}

export function pauseClock(session, now = Date.now()) {
    if (session.pausedAt) {
        const gap = Math.max(0, now - session.pausedAt);
        session.pausedMs = (session.pausedMs || 0) + gap;
        if (session.restUntil > session.pausedAt) session.restUntil += gap;
        delete session.pausedAt;
    } else session.pausedAt = now;
}

export function workoutMetadata(state, workout) {
    const fields = { plannedExercises: workout.exercises };
    if (state.sessionId) fields.sessionId = state.sessionId;
    if (state.startedAt) {
        fields.startedAt = new Date(state.startedAt).toISOString();
        fields.durationSeconds = elapsedSeconds(state);
    }
    if (state.notes?.trim()) fields.notes = state.notes.trim();
    if (state.effort) fields.effort = Number(state.effort);
    return fields;
}

// A swap changes the exercise, never its historical weights or records.
const patterns = [
    /pulldown|pull[ -]?up|chin[ -]?up/, /row\b/, /reverse fly|rear delt|face pull/, /fly|flye|pec deck|crossover/,
    /overhead press|shoulder press|military press|arnold press/, /chest press|bench|incline press|push[ -]?up|dip\b/,
    /lateral raise|side raise/, /hamstring curl|leg curl/,
    /curl/, /tricep|pushdown/, /leg extension/, /squat|leg press|lunge|step[ -]?up/,
    /deadlift|hip hinge|good morning/, /glute bridge|hip thrust/, /calf/, /crunch|sit[ -]?up/
];

function descriptors(ex) {
    const name = (ex?.name || '').toLowerCase();
    const pattern = patterns.findIndex(re => re.test(name));
    const equipment = ex?.equipment || name.match(/dumbbell|barbell|cable|machine|kettlebell|bodyweight/)?.[0] || '';
    return { pattern, equipment: equipment.toLowerCase(), muscles: muscleGroups(ex) };
}

export function swapChoices(id, catalog, exclude, recent) {
    const from = descriptors(catalog[id]);
    return Object.entries(catalog).filter(([key, ex]) => ex?.name && !exclude.has(key)).map(([key, ex]) => {
        const { pattern, equipment, muscles } = descriptors(ex);
        const overlap = muscles.filter(group => from.muscles.includes(group));
        const sameMove = pattern !== -1 && from.pattern === pattern;
        const known = recent.has(key);
        const sameEquipment = equipment && equipment === from.equipment;
        const score = (sameMove ? 10 : 0) + Math.min(overlap.length, 3) * 3 + (known ? 2 : 0) + (sameEquipment ? 1 : 0);
        const best = recent.get(key)?.sets?.filter(s => !s.isWarmup && s.reps > 0)
            .sort((a, b) => b.weight - a.weight || b.reps - a.reps)[0];
        const detail = [sameMove && 'Similar movement', ...overlap, equipment,
            best && `Last time · ${best.weight > 0 ? Math.round(kgToLbs(best.weight)) + ' lb × ' : ''}${best.reps} reps`]
            .filter(Boolean).join(' · ');
        return { id: key, name: ex.name, equipment, score, detail };
    }).sort((a,b) => b.score - a.score || a.name.localeCompare(b.name));
}

export function replaceInPlan(current, loaded, workoutName, originalId, replacement, now) {
    const workout = current?.workouts?.[workoutName];
    if (!workout || current.revision !== loaded.revision || current.updatedAt !== loaded.updatedAt ||
        current.lastGeneratedAt !== loaded.lastGeneratedAt ||
        !workout.exercises.some(ex => ex.id === originalId) || workout.exercises.some(ex => ex.id === replacement)) {
        throw new Error('The plan changed. Reload before updating it.');
    }
    const exercises = workout.exercises.map(ex => ex.id === originalId ? { ...ex, id: replacement } : ex);
    return {
        ...current, revision: (Number(current.revision) || 0) + 1, updatedAt: now,
        workouts: { ...current.workouts, [workoutName]: { ...workout, exercises } }
    };
}

const reps = rows => rows.filter(s => !s.isWarmup).reduce((sum, s) => sum + (Number(s.reps) || 0), 0);
const signed = n => (n > 0 ? '+' : '') + n.toLocaleString('en-US');
const volume = log => Math.round(kgToLbs(logTotals(log).volumeKg));
const allReps = log => log.exercises.reduce((n, ex) => n + reps(ex.sets), 0);

function strengthChange(metadata, current, previous, strength) {
    const repOnly = strength.getExerciseStrengthProfile(metadata).mode === 'repsOnly' ||
        /bodyweight/i.test(metadata?.equipment || '') || metadata?.targetMode === 'bodyweight';
    function best(sets) {
        if (repOnly) return Math.max(0, ...sets.filter(row => !row.isWarmup).map(row => Number(row.reps)));
        const estimate = strength.getBestEstimatedOneRepMax(metadata, sets);
        return estimate ? kgToLbs(estimate.estimatedMaxKg) : 0;
    }
    const before = best(previous), after = best(current);
    if (!before || !after) return null;
    const delta = Math.round((after - before) * 10) / 10;
    return { delta, label: signed(delta) + (repOnly ? ' best-set reps' : ' lb estimated max') };
}

export function sessionRecap(log, history, nextDay, nextTarget, catalog, strength) {
    const earlier = history.filter(item => String(item.id) !== String(log.id) && Date.parse(item.date) < Date.parse(log.date));
    const previous = earlier.find(item => item.workoutName === log.workoutName &&
        (log.workoutDay !== -1 || item.exercises.some(ex => ex.id === log.exercises[0].id)));
    const stats = [
        ['Sets', logTotals(log).sets], ['Volume', volume(log).toLocaleString('en-US') + ' lb'],
        ['Work reps', allReps(log)]
    ];
    if (log.durationSeconds != null) stats.push(['Duration', formatClock(log.durationSeconds)]);
    const delta = previous ? `${signed(volume(log) - volume(previous))} lb volume · ${signed(allReps(log) - allReps(previous))} working reps vs previous ${escapeHtml(log.workoutName)}` : '';
    let compared = 0, improved = 0;
    const lifts = log.exercises.map(ex => {
        const prior = earlier.find(item => item.exercises.some(row => row.id === ex.id));
        const priorSets = prior?.exercises.filter(row => row.id === ex.id).flatMap(row => row.sets);
        const diff = priorSets ? signed(reps(ex.sets) - reps(priorSets)) + ' working reps vs last time' : 'First session this season';
        const comparison = priorSets && strengthChange(catalog[ex.id], ex.sets, priorSets, strength);
        if (comparison) {
            compared++;
            if (comparison.delta > 0) improved++;
        }
        const target = nextTarget(ex.id);
        return `<li><strong>${escapeHtml(ex.name || ex.id)}</strong><span>${diff}${comparison ? ' · ' + comparison.label : ''}</span>${target ? `<small>Next · ${escapeHtml(target)}</small>` : ''}</li>`;
    }).join('');
    if (compared) stats.push(['Improved', `${improved} of ${compared} lifts`]);
    const milestone = earlier.length + 1;
    return `<section class="session-recap"><dl>${stats.map(([title, value]) =>
        `<div><dt>${title}</dt><dd>${value}</dd></div>`).join('')}</dl>
        <p>${delta}</p><ul>${lifts}</ul>
        ${log.effort ? `<p>Effort · ${Number(log.effort)}/10</p>` : ''}
        ${log.notes ? `<p class="session-note">${escapeHtml(log.notes)}</p>` : ''}
        <p>Workout ${milestone} this season${milestone % 10 === 0 ? ' · Milestone reached' : ''}</p>
        <strong>${escapeHtml(nextDay)}</strong></section>`;
}
