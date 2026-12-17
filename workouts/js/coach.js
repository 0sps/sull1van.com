(function (window) {
    'use strict';

    const DEFAULT_CONFIG = {
        recommendation: {
            formula: 'epley',
            lookbackSessions: 2,
            incrementLbs: 5,
            returnAfterDays: 21,
            missedSessionsBeforeReduction: 2
        }
    };

    function toFiniteNumber(value, fallback = null) {
        const number = Number(value);
        return Number.isFinite(number) ? number : fallback;
    }

    function createCoach(options = {}) {
        const getProgressionPlan = options.getProgressionPlan || (() => null);
        const getWorkoutLogs = options.getWorkoutLogs || (() => []);
        const getExerciseData = options.getExerciseData || (() => null);
        const getSeasonStartDate = options.getSeasonStartDate || (() => null);
        const getNow = options.getNow || (() => new Date());
        const getPRTimeline = options.getPRTimeline || (() => []);
        const lbsToKg = options.lbsToKg;
        const displayWeight = options.displayWeight;
        const formatDate = options.formatDate;
        const dateFormats = options.dateFormats || {};

        function getPlan() {
            return getProgressionPlan() || null;
        }

        function isExerciseEligible(exerciseId) {
            if (!exerciseId) return false;
            const exercise = getExerciseData(exerciseId);
            if (getPlan()?.exercises?.[exerciseId]?.targetMode === 'bodyweight') return false;
            if (/body\s*weight/i.test(String(exercise?.equipment || ''))) return false;
            return window.WorkoutStrength?.getExerciseStrengthProfile(exercise).mode !== 'repsOnly';
        }

        // One pass per render. Keep an entry for warmup-only and incomplete attempts,
        // and combine sets if a workout contains the same exercise more than once.
        function createSeason(now = getNow()) {
            const start = getProgressionStartDate();
            const currentDate = parseValidDate(now);
            const byExercise = new Map();
            const latestByExercise = new Map();
            const logs = [];
            const history = start && currentDate ? getWorkoutLogs() : [];
            for (const log of history || []) {
                const date = parseValidDate(log?.date);
                if (date && date >= start && date <= currentDate) logs.push({ log, date });
            }
            logs.sort((a, b) => b.date - a.date);
            for (const { log } of logs) {
                for (const exercise of getLogExercises(log)) {
                    const id = exercise?.id || exercise?.exerciseId;
                    if (!id) continue;
                    // Preserve the original rows, including warmups, for previous-set hints and history.
                    if (!latestByExercise.has(id) && exercise.sets?.length) {
                        latestByExercise.set(id, { date: log.date, sets: exercise.sets });
                    }
                    if (!byExercise.has(id)) byExercise.set(id, []);
                    const sessions = byExercise.get(id);
                    if (sessions.at(-1)?.log !== log) sessions.push({ log, workingSets: [] });
                    sessions.at(-1).workingSets.push(...getWorkingSets(exercise.sets));
                }
            }
            return { latestWorkout: logs[0]?.log || null, byExercise, latestByExercise, recommendations: new Map() };
        }

        function parseRepRange(repSpec) {
            const text = String(repSpec ?? '').trim();
            const match = text.match(/^(\d+)(?:\s*[-–]\s*(\d+))?$/);
            if (!match) return { min: 0, max: 0, label: text };
            const min = Number(match[1]);
            const max = Number(match[2] || match[1]);
            if (min < 1 || max < min) return { min: 0, max: 0, label: text };
            return { min, max, label: min === max ? String(min) : `${min}-${max}` };
        }

        function getCoachConfig(planExercise) {
            return {
                ...DEFAULT_CONFIG.recommendation,
                ...(getPlan()?.recommendationDefaults || {}),
                ...(planExercise?.recommendation || {}),
                allowZeroWeight: planExercise?.targetMode === 'bodyweight'
            };
        }

        function getEstimatedMaxDetails(weightKg, reps, formula = 'epley', exerciseId = null) {
            if (exerciseId && window.WorkoutStrength) {
                return window.WorkoutStrength.estimateOneRepMax(getExerciseData(exerciseId), weightKg, reps);
            }
            const estimatedMaxKg = window.WorkoutStrength
                ? window.WorkoutStrength.estimateNamed(weightKg, reps, formula)
                : null;
            if (Number.isFinite(estimatedMaxKg)) {
                return { estimatedMaxKg, validated: false, usedFallback: true, formula };
            }
            return null;
        }

        function calculateEstimatedMaxKg(weightKg, reps, formula = 'epley', exerciseId = null) {
            if (exerciseId && window.WorkoutStrength?.getExerciseStrengthProfile(getExerciseData(exerciseId)).mode === 'repsOnly') {
                return null;
            }
            const sharedEstimate = getEstimatedMaxDetails(weightKg, reps, formula, exerciseId);
            if (sharedEstimate) return sharedEstimate.estimatedMaxKg;
            const calculationReps = Number(reps);
            if (!Number.isFinite(weightKg) || weightKg <= 0 || !Number.isFinite(calculationReps) || calculationReps <= 0) return null;

            if (formula === 'brzycki') {
                if (calculationReps >= 37) return null;
                return weightKg * (36 / (37 - calculationReps));
            }

            if (formula === 'lombardi') {
                return weightKg * Math.pow(calculationReps, 0.10);
            }

            return weightKg * (1 + calculationReps / 30);
        }

        function calculateWeightForRepsKg(estimatedMaxKg, reps, formula = 'epley', exerciseId = null) {
            if (exerciseId && window.WorkoutStrength) {
                return window.WorkoutStrength.calculateWeightForEstimatedMax(getExerciseData(exerciseId), estimatedMaxKg, reps);
            }
            if (!Number.isFinite(estimatedMaxKg) || estimatedMaxKg <= 0 || !Number.isFinite(reps) || reps <= 0) return null;

            if (formula === 'brzycki') {
                if (reps >= 37) return null;
                return estimatedMaxKg / (36 / (37 - reps));
            }

            if (formula === 'lombardi') {
                return estimatedMaxKg / Math.pow(reps, 0.10);
            }

            return estimatedMaxKg / (1 + reps / 30);
        }

        function getEstimatedTargetWeightKg(estimatedMaxKg, reps, exerciseId) {
            const weight = calculateWeightForRepsKg(estimatedMaxKg, reps, 'epley', exerciseId);
            if (!Number.isFinite(weight)) return null;
            // Round up to the logger's whole-pound precision so the prescription
            // never falls below the reference estimate through rounding.
            return lbsToKg(Math.max(1, Math.ceil(weight / lbsToKg(1) - 0.000001)));
        }

        function getProgressionStartDate() {
            const seasonDate = parseValidDate(getSeasonStartDate());
            if (seasonDate) return seasonDate;
            const dateStr = getPlan()?.progressionPlan_startDate;
            return dateStr ? new Date(`${dateStr}T00:00:00`) : null;
        }

        function getWorkingSets(sets) {
            return (Array.isArray(sets) ? sets : []).filter(set => set && !set.isWarmup);
        }

        function getLogExercises(log) {
            return Array.isArray(log?.exercises) ? log.exercises : [];
        }

        function parseValidDate(value) {
            if (value === null || value === undefined || value === '') return null;
            const date = new Date(value);
            return Number.isFinite(date.getTime()) ? date : null;
        }

        function normalizeSet(set) {
            const numeric = value => value === null || value === undefined || String(value).trim() === ''
                ? NaN : Number(value);
            return { weight: numeric(set?.weight), reps: numeric(set?.reps) };
        }

        function isValidWorkingSet(set, allowZeroWeight = false) {
            return Number.isFinite(set.weight) && (allowZeroWeight ? set.weight >= 0 : set.weight > 0) &&
                Number.isInteger(set.reps) && set.reps > 0;
        }

        function getRepresentativeWeightKg(workingSets, allowZeroWeight = false) {
            const sets = getWorkingSets(workingSets).map(normalizeSet)
                .filter(set => isValidWorkingSet(set, allowZeroWeight));
            return sets.length ? Math.min(...sets.map(set => set.weight)) : null;
        }

        function getPlanBaselineWeightKg(planExercise) {
            return toFiniteNumber(parseFloat(planExercise?.baselineWeightKg));
        }

        function getPlanTargetWeightKg(planExercise, seasonBaselineWeightKg = null) {
            if (seasonBaselineWeightKg === null || seasonBaselineWeightKg === undefined || seasonBaselineWeightKg === '') return null;
            const baselineWeightKg = toFiniteNumber(seasonBaselineWeightKg);
            if (baselineWeightKg === null) return null;
            return baselineWeightKg + getPlanGoalIncreaseKg(planExercise);
        }

        function getPlanGoalIncreaseKg(planExercise) {
            const configuredIncreaseKg = toFiniteNumber(parseFloat(planExercise?.goalIncreaseKg));
            if (configuredIncreaseKg !== null) return Math.max(configuredIncreaseKg, 0);
            const baselineWeightKg = getPlanBaselineWeightKg(planExercise);
            const targetWeightKg = toFiniteNumber(parseFloat(planExercise?.targetWeightKg));
            if (baselineWeightKg !== null && targetWeightKg !== null) {
                return Math.max(targetWeightKg - baselineWeightKg, 0);
            }

            return toFiniteNumber(parseFloat(planExercise?.goalIncreaseKg), 0);
        }

        function getPlanWeeklyTargetIncreaseKg(planExercise) {
            const goalIncreaseKg = getPlanGoalIncreaseKg(planExercise);
            const durationWeeks = toFiniteNumber(parseFloat(getPlan()?.durationWeeks));
            if (goalIncreaseKg > 0 && durationWeeks !== null && durationWeeks > 0) {
                return goalIncreaseKg / durationWeeks;
            }

            return toFiniteNumber(parseFloat(planExercise?.weeklyTargetIncreaseKg), 0);
        }

        function projectSession(session, exerciseId, repRange, allowZeroWeight) {
            const { log, workingSets } = session;
            const bestEstimate = session.bestEstimate !== undefined ? session.bestEstimate
                : allowZeroWeight ? null : estimateWorkingSets(workingSets.map(normalizeSet), exerciseId);
            const representativeWeightKg = bestEstimate && repRange?.max > 0
                ? getEstimatedTargetWeightKg(bestEstimate.estimatedMaxKg, repRange.max, exerciseId)
                : getRepresentativeWeightKg(workingSets, allowZeroWeight);
            return { log, workingSets, representativeWeightKg, bestEstimate };
        }

        function getCoachConfidence(sessionCount, requiredSessions = 2) {
            return {
                className: sessionCount >= requiredSessions ? 'high' : 'low',
                label: sessionCount >= requiredSessions ? 'Recent history' : sessionCount ? 'First session' : 'No history',
                detail: sessionCount ? `Based on ${sessionCount} recent session${sessionCount === 1 ? '' : 's'} for this lift.`
                    : 'No working sets for this lift in the active season.'
            };
        }

        function estimateWorkingSets(normalizedSets, exerciseId) {
            const sets = normalizedSets.filter(set => isValidWorkingSet(set));
            return window.WorkoutStrength?.getBestEstimatedOneRepMax(getExerciseData(exerciseId), sets) || null;
        }

        function getWorkoutAdvice(plannedExercises = [], season = createSeason()) {
            const priority = { baseline: 0, reduce: 1, return: 2, incomplete: 3, increase: 4, repeat: 5, setup: 6 };
            return plannedExercises.map(ex => {
                const exerciseId = ex.exerciseId || ex.id;
                const recommendation = buildCoachRecommendation(exerciseId, ex, season);
                return recommendation ? { ...recommendation, name: getExerciseData(exerciseId)?.name || exerciseId } : null;
            }).filter(Boolean).sort((a, b) => priority[a.action] - priority[b.action]);
        }

        function getSeasonSnapshot({ now = getNow(), season = createSeason(now), plannedExercises = [], prWindowDays = 14, activityWindowDays = 7 } = {}) {
            const currentDate = parseValidDate(now) || new Date();
            const seasonStart = getProgressionStartDate() || currentDate;
            const elapsedDays = Math.max(0, window.WorkoutDate.calendarDaysBetween(seasonStart, currentDate));
            const timeline = (getPRTimeline() || []).filter(event => {
                const date = parseValidDate(event?.date);
                return date && date >= seasonStart && date <= currentDate;
            }).sort((first, second) => {
                const firstTime = parseValidDate(first?.date)?.getTime() ?? 0;
                const secondTime = parseValidDate(second?.date)?.getTime() ?? 0;
                return secondTime - firstTime;
            });
            const prCutoff = new Date(currentDate.getTime() - prWindowDays * 24 * 60 * 60 * 1000);
            const activityCutoff = new Date(currentDate.getTime() - activityWindowDays * 24 * 60 * 60 * 1000);
            const { latestWorkout } = season;
            const latestWorkoutDate = parseValidDate(latestWorkout?.date);
            const activeRecently = !!latestWorkoutDate && latestWorkoutDate >= activityCutoff;
            const daysSinceWorkout = latestWorkoutDate
                ? Math.max(0, Math.floor((currentDate.getTime() - latestWorkoutDate.getTime()) / (24 * 60 * 60 * 1000)))
                : null;

            return {
                seasonStart,
                seasonDay: elapsedDays + 1,
                week: Math.floor(elapsedDays / 7) + 1,
                timeline,
                latestPR: timeline[0] || null,
                prCount: timeline.filter(event => {
                    const eventDate = parseValidDate(event?.date);
                    return eventDate && eventDate >= seasonStart && eventDate >= prCutoff && eventDate <= currentDate;
                }).length,
                prWindowDays,
                latestWorkout,
                activeRecently,
                daysSinceWorkout,
                activityWindowDays,
                workoutAdvice: getWorkoutAdvice(plannedExercises, season)
            };
        }

        function evaluateProgressionSets(workingSets, target, historicalEstimate) {
            const sets = getWorkingSets(workingSets).map(normalizeSet);
            const requiredSets = Math.max(1, Number(target?.requiredWorkingSets) || 1);
            const allowZeroWeight = target?.coachConfig?.allowZeroWeight || target?.planExercise?.targetMode === 'bodyweight';
            const validSets = sets.filter(set => isValidWorkingSet(set, allowZeroWeight));
            const hasTarget = Number.isFinite(target?.targetWeightKg) && target?.repRange?.min > 0;
            let growthSets = 0;
            let growthRun = 0;
            for (const set of sets) {
                const qualifies = hasTarget && target.repRange.max > 0 &&
                    isValidWorkingSet(set, allowZeroWeight) && set.reps >= target.repRange.max &&
                    set.weight + 0.01 >= target.targetWeightKg;
                growthRun = qualifies ? growthRun + 1 : 0;
                growthSets = Math.max(growthSets, growthRun);
            }
            const rangeProgressEarned = growthSets >= requiredSets;
            const complete = validSets.length >= requiredSets;
            // Session completion uses the minimum prescription independently of growth sets.
            // Optional extra sets cannot undo the required work already completed.
            const satisfactorySets = hasTarget ? validSets.filter(set =>
                set.reps >= target.repRange.min && set.weight + 0.01 >= target.targetWeightKg).length : 0;
            const planComplete = satisfactorySets >= requiredSets;
            const bestEstimate = historicalEstimate !== undefined ? historicalEstimate
                : target ? estimateWorkingSets(sets, target.exerciseId) : null;
            const strengthProgressEarned = complete && bestEstimate && Number.isFinite(target?.referenceEstimatedMaxKg)
                ? bestEstimate.estimatedMaxKg > target.referenceEstimatedMaxKg + 0.0005 : false;
            const progressEarned = target?.usesEstimatedMax
                ? strengthProgressEarned : rangeProgressEarned && target.targetWeightKg > 0;
            return {
                planComplete,
                rangeProgressEarned,
                strengthProgressEarned,
                progressEarned,
                complete,
                requiredSets,
                growthSets,
                satisfactorySets,
                loggedSets: validSets.length,
                statusLabel: !complete ? 'Finish working sets' : progressEarned ? 'Ready to increase'
                    : rangeProgressEarned ? 'Upper rep target complete'
                    : planComplete ? 'Rep range complete' : 'Keep building reps',
                bestEstimate
            };
        }

        function getPlannedProgressKgForDate(date, weeklyTargetIncreaseKg, goalIncreaseKg) {
            const startDate = getProgressionStartDate();
            if (!startDate || !date || !Number.isFinite(weeklyTargetIncreaseKg)) return 0;

            const elapsedMs = new Date(date).getTime() - startDate.getTime();
            const elapsedWeeks = Math.max(0, elapsedMs / (7 * 24 * 60 * 60 * 1000));
            const plannedProgress = elapsedWeeks * weeklyTargetIncreaseKg;
            return Number.isFinite(goalIncreaseKg) && goalIncreaseKg > 0
                ? Math.min(goalIncreaseKg, plannedProgress)
                : plannedProgress;
        }

        function getPlannedWeightKgForDate(baselineWeightKg, date, weeklyTargetIncreaseKg, goalIncreaseKg) {
            if (!Number.isFinite(baselineWeightKg)) return null;
            return baselineWeightKg + getPlannedProgressKgForDate(date, weeklyTargetIncreaseKg, goalIncreaseKg);
        }

        // Settings are local to this account, device and exercise. The equipment
        // grid is optional because machines can start at an arbitrary weight.
        const guidesEnabled = !!options.useLiftGuides;
        const pounds = kg => Math.round(kg / lbsToKg(1) * 10) / 10;
        const formatGuideWeight = kg => Number.isFinite(kg) ? `${pounds(kg)} lbs` : 'No load';
        const storageKey = id => {
            const owner = window.currentUser?.uid || window.currentUser?.email;
            return owner && `seans-log:guide:${owner}:${id}`;
        };

        function guideSettings(id, config) {
            const key = storageKey(id);
            let saved;
            try { if (key) saved = JSON.parse(window.localStorage.getItem(key)); }
            catch { /* The plan still works when browser storage is unavailable. */ }
            const positive = (value, limit = 9999) => Number.isFinite(value) && value >= 0.1 && value <= limit ? value : 0;
            const step = positive(saved?.step);
            const first = step && positive(saved?.first);
            const ceiling = positive(saved?.ceiling);
            return {
                step, first, ceiling: step && ceiling >= (first || step) ? ceiling : 0,
                gap: positive(saved?.gap, 365) || positive(Number(config.returnAfterDays), 365) || 21,
                reduction: [0, 5, 10, 15, 20].includes(saved?.reduction) ? saved.reduction : 10
            };
        }

        // Regular sessions use the first available load at or above the estimate,
        // capped at the machine limit. Returns round down after the reduction.
        function equipmentLoad(lb, settings, returning = false) {
            const { step, ceiling, reduction } = settings;
            const first = settings.first || step;
            const reduced = returning && reduction > 0;
            const raw = reduced ? lb * (1 - reduction / 100) : lb;
            if (!step) return Math.min(9999, Math.max(1, Math.floor(raw)));
            const index = (raw - first) / step;
            const limit = Math.floor(((ceiling || 9999) - first) / step + 1e-6);
            const selected = reduced ? Math.floor(index + 1e-6) : Math.ceil(index - 1e-6);
            return Math.round((first + step * Math.max(0, Math.min(limit, selected))) * 10) / 10;
        }

        // Keep a successful, uniform working weight while building reps.
        // Only a full set of upper-end reps earns the configured equipment step.
        function guidedLoad(reference, settings, workingSets, range, count, returning = false) {
            const last = guideRows({ workingSets }, false).slice(0, count);
            const uniform = last.length === count && last.every(s => s.weight === last[0].weight);
            const previous = uniform ? pounds(last[0].weight) : null;
            if (returning) {
                return equipmentLoad(uniform ? Math.min(reference, previous) : reference, settings, true);
            }
            let load = reference;
            if (uniform && last.every(s => s.reps >= range.min)) {
                const topped = last.every(s => s.reps >= range.max);
                const next = previous + (topped ? settings.step : 0);
                load = Math.max(reference, next);
            }
            return equipmentLoad(load, settings);
        }

        function getNextLoadKg(estimateKg, target, sets = []) {
            const raw = getEstimatedTargetWeightKg(estimateKg, target.repRange.max, target.exerciseId);
            if (!Number.isFinite(raw) || !target.guideSettings) return raw;
            return lbsToKg(guidedLoad(pounds(raw), target.guideSettings, getWorkingSets(sets),
                target.repRange, target.requiredWorkingSets));
        }

        function bindGuideSettings(root, refresh) {
            root.addEventListener('submit', event => {
                const form = event.target;
                const id = form.dataset?.liftSettings;
                if (!id) return;
                event.preventDefault();
                const error = form.querySelector('[role="alert"]');
                const value = name => Number(form.elements.namedItem(name)?.value || 0);
                const step = value('stepLbs');
                const first = value('firstLbs');
                const ceiling = value('ceilingLbs');
                if (!step && (first || ceiling)) {
                    error.textContent = 'Add the size of each weight increment.';
                    return;
                }
                if (ceiling && ceiling < (first || step)) {
                    error.textContent = 'The maximum must be at least the first weight.';
                    return;
                }
                const key = storageKey(id);
                if (!key) {
                    error.textContent = 'Sign in to save lift settings.';
                    return;
                }
                try {
                    window.localStorage.setItem(key, JSON.stringify({
                        step, first, ceiling, gap: value('returnDays'), reduction: value('reduction')
                    }));
                } catch {
                    error.textContent = 'Unable to save settings. Check available browser storage.';
                    return;
                }
                refresh();
                const updated = [...root.querySelectorAll('[data-lift-settings]')].find(item => item.dataset.liftSettings === id);
                updated?.closest('details')?.querySelector('summary')?.focus({ preventScroll: true });
            });
        }

        function guideRows(session, repOnly) {
            return (session?.workingSets || []).map(set => {
                const row = normalizeSet(set);
                if (repOnly && (set.weight == null || set.weight === '')) row.weight = 0;
                return row;
            }).filter(set => isValidWorkingSet(set, repOnly));
        }

        // Compare complete sets at the same logged loads on three distinct days.
        // A change in volume or equipment alone should not flag a decline.
        function liftTrend(id, sessions, now, required = 1) {
            const repOnly = !isExerciseEligible(id);
            const samples = sessions.slice(0, 3);
            if (samples.length < 3 || now - new Date(samples[2].log.date) > 21 * 86400000) return null;
            if (new Set(samples.map(s => new Date(s.log.date).toDateString())).size !== 3) return null;
            let loads;
            const totals = [];
            for (const sample of samples.reverse()) {
                const rows = guideRows(sample, repOnly);
                const plan = sample.log.plannedExercises?.find?.(ex => (ex.exerciseId || ex.id) === id);
                const needed = plan ? workingCount(plan) : required;
                if (!rows.length || rows.length < needed || rows.length !== sample.workingSets.length) return null;
                const pattern = rows.map(set => pounds(set.weight)).join(',');
                if (loads && loads !== pattern) return null;
                loads = pattern;
                totals.push(rows.reduce((sum, set) => sum + set.reps, 0));
            }
            const [first, middle, last] = totals;
            const declining = middle < first && last < middle && last <= first * .9;
            if (!declining && (middle > first || last > first)) return null;
            const name = getExerciseData(id)?.name || id;
            return { name, declining, label: `${declining ? 'Decline' : 'Plateau'} · ${totals.join(' → ')} working reps at matching loads` };
        }

        function renderTrainingTrends(season) {
            const now = getNow();
            const trends = [];
            for (const [id, sessions] of season.byExercise) {
                const trend = liftTrend(id, sessions, now);
                if (trend) trends.push(trend);
            }
            if (!trends.length) return '';
            const count = trends.filter(trend => trend.declining).length;
            const title = count >= 2 ? `Possible fatigue · ${count} lifts declining` : 'Lifts to review';
            return `<details class="coach-trends" ${count >= 2 ? 'open' : ''}>
                <summary>${title}</summary>
                <p>Comparing three sessions in 21 days with matching work sets and weights.${count >= 2 ? ' Review rest, effort and any changes in technique before increasing load.' : ''}</p>
                <ul>${trends.map(t => `<li><strong>${escapeText(t.name)}</strong> · ${t.label}</li>`).join('')}</ul>
            </details>`;
        }

        function workingCount(ex) {
            return Math.max(1, Math.floor(Number(ex.workingSets) || (Number(ex.sets) - 1) || 1));
        }

        function getLiftGuide(exerciseId, ex = {}, season = createSeason()) {
            const target = buildCoachRecommendation(exerciseId, ex, season);
            const bodyweight = !target;
            const config = target?.coachConfig || getCoachConfig(getPlan()?.exercises?.[exerciseId]);
            const settings = target?.guideSettings || guideSettings(exerciseId, config);
            const sessions = season.byExercise.get(exerciseId) || [];
            const now = parseValidDate(getNow()) || new Date();
            const range = target?.repRange || parseRepRange(config.repRange || ex.reps);
            const targetLbs = target?.targetWeightDisplay ?? null;
            const count = target?.requiredWorkingSets || workingCount(ex);
            const last = guideRows(sessions[0], bodyweight);
            const gap = settings.gap * 86400000;
            const complete = sessions.filter(s => now - new Date(s.log.date) <= gap && guideRows(s, bodyweight).length >= count).length;
            const returning = bodyweight ? !!last.length && Math.floor((now - new Date(sessions[0].log.date)) / 86400000) > settings.gap : target.action === 'return';
            const confidence = returning ? 'Returning' : complete >= 2 ? 'High confidence' : 'Low confidence';
            const previous = !sessions.length ? 'No session yet' : !last.length ? 'No working sets'
                : last.every(s => s.weight === last[0].weight)
                    ? `${bodyweight ? '' : pounds(last[0].weight) + ' lb × '}${last.map(s => s.reps).join(', ')}${bodyweight ? ' reps' : ''}`
                    : last.map(s => bodyweight ? `${s.reps} reps` : `${pounds(s.weight)} lb × ${s.reps}`).join(' · ');
            const usableRange = range.max > 0 && range.max <= 999 && count <= 999;
            const reps = [];
            const matched = last.length >= count && (bodyweight || last.slice(0, count).every(s => pounds(s.weight) === targetLbs));
            if (usableRange) {
                for (let i = 0; i < count; i++) {
                    const aim = matched ? last[i].reps + 1 : range.min;
                    const returnReps = bodyweight && last[i] ? Math.max(1, Math.floor(last[i].reps * (1 - settings.reduction / 100))) : range.min;
                    const minimum = bodyweight && matched ? 1 : range.min;
                    reps.push(returning ? Math.min(range.max, returnReps) : Math.max(minimum, Math.min(range.max, aim)));
                }
            }
            const same = reps.every(rep => rep === reps[0]);
            const goal = same ? `${count} × ${reps[0]} reps` : `${reps.join(', ')} reps`;
            const today = !usableRange ? 'Set a numeric rep range' : bodyweight ? goal : targetLbs ? `${targetLbs} lb · ${goal}` : `Choose a load · ${goal}`;
            const atTop = matched && last.slice(0, count).every(s => s.reps >= range.max);
            const milestone = !usableRange ? 'Edit the planned reps for this lift.'
                : returning ? 'Complete the return session and review your next target.'
                : !last.length ? 'Log all working sets to establish a baseline.'
                : atTop ? (bodyweight ? 'Rep goal met. Repeat it or adjust the range.' : settings.step
                    ? 'Top setting reached. Review your equipment limit or rep range.'
                    : 'Full range met. Add your equipment step for a higher load.')
                : `Reach ${range.max} reps on ${count === 1 ? 'one working set' : 'all ' + count + ' working sets'}.`;
            const trend = liftTrend(exerciseId, sessions, now, count);
            return { exerciseId, bodyweight, target, targetLbs, reps, previous, today, milestone, returning, settings,
                trend: trend?.label || '', confidence: `${confidence} · ${complete} complete session${complete === 1 ? '' : 's'} in ${settings.gap} days` };
        }

        function escapeText(value) {
            return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
        }

        function renderLiftGuide(guide, { settings = true, compact = false } = {}) {
            const { step, first, ceiling, reduction, gap } = guide.settings;
            const weight = (name, label, value) => `<label>${label}<input name="${name}" type="number" min="0.1" step="0.1" max="9999" inputmode="decimal" value="${value || ''}" placeholder="Auto"></label>`;
            const last = `<div><span>Last</span> ${escapeText(guide.previous)}</div>`;
            // Read the workout target in the same order as the reps and weight fields.
            let instruction = guide.today;
            if (compact && guide.reps.length) {
                const { reps, targetLbs, bodyweight } = guide;
                const prescription = reps.length > 1 && reps.every(n => n === reps[0])
                    ? `${reps.length} sets of ${reps[0]}` : `${reps.join(', ')} reps`;
                instruction = bodyweight ? prescription
                    : targetLbs ? `${prescription} at ${targetLbs} lb` : `${prescription} · Choose a load`;
            }
            const target = `<span>${guide.returning ? 'Return' : compact ? 'Target' : 'Today'}</span> <strong>${escapeText(instruction)}</strong>`;
            const trend = !compact && guide.trend ? escapeText(guide.trend.split(' · ')[0]) : '';
            const title = settings ? 'Goal & settings' : 'Next milestone';
            return `<div class="lift-guide">
                ${compact ? '' : last + '<div>' + target + '</div>'}
                <details>
                    <summary>${compact ? target : title}${trend ? ' · ' + trend : ''}</summary>
                    ${compact ? last + '<p><strong>' + title + '</strong></p>' : ''}
                    <p>${escapeText(guide.milestone)}</p>
                    ${guide.trend ? `<p>${escapeText(guide.trend)}</p>` : ''}
                    <p>${escapeText(guide.confidence)}</p>
                    ${settings ? `<form data-lift-settings="${escapeText(guide.exerciseId)}">
                        ${guide.bodyweight ? '' : `<p>Available weights in lb. Leave blank to use the calculated load.</p>
                        <div>${weight('stepLbs', 'Step', step)}${weight('firstLbs', 'First', first)}${weight('ceilingLbs', 'Max', ceiling)}</div>`}
                        <div><label>Break over (days)<input name="returnDays" type="number" min="1" max="365" step="1" inputmode="numeric" required value="${gap}"></label>
                        <label>Return ${guide.bodyweight ? 'reps' : 'load'}<select name="reduction">${[0, 5, 10, 15, 20].map(v => `<option value="${v}"${v === reduction ? ' selected' : ''}>${v ? '−' + v + '%' : 'Unchanged'}</option>`).join('')}</select></label></div>
                        <div role="alert"></div>
                        <button type="submit">Save for this lift on this device</button>
                    </form>` : ''}
                </details>
            </div>`;
        }

        function buildCoachRecommendation(exerciseId, workoutExercise = {}, season = createSeason()) {
            if (!isExerciseEligible(exerciseId)) return null;
            const planExercise = getPlan()?.exercises?.[exerciseId] || {};
            const coachConfig = getCoachConfig(planExercise);
            const guide = guidesEnabled ? guideSettings(exerciseId, coachConfig) : null;
            if (guide) coachConfig.returnAfterDays = guide.gap;
            const repRange = parseRepRange(coachConfig.repRange || workoutExercise.reps);
            // The logger's first planned row defaults to a warmup. Explicit workingSets overrides this.
            const requiredWorkingSets = workingCount(workoutExercise);
            const key = JSON.stringify([exerciseId, repRange.label, requiredWorkingSets, guide]);
            if (season.recommendations.has(key)) return season.recommendations.get(key);
            const sessions = (season.byExercise.get(exerciseId) || [])
                .map(session => projectSession(session, exerciseId, repRange, coachConfig.allowZeroWeight));
            const current = sessions[0] || null;
            const usable = sessions.find(session => session.representativeWeightKg !== null) || null;
            const baselineSession = sessions.findLast(session => isValidBaseline(session, coachConfig.allowZeroWeight)) || null;
            const now = parseValidDate(getNow()) || new Date();
            const daysSinceLift = current ? Math.max(0, Math.floor((now - new Date(current.log.date)) / 86400000)) : null;
            const returnAfterDays = Math.max(1, Number(coachConfig.returnAfterDays) || 21);
            const recentSessions = sessions.filter(session => now - new Date(session.log.date) <= returnAfterDays * 86400000)
                .slice(0, Math.max(2, Number(coachConfig.lookbackSessions) || 2, Number(coachConfig.missedSessionsBeforeReduction) || 2));
            const validSessionCount = recentSessions.filter(session => session.workingSets.length >= requiredWorkingSets &&
                session.workingSets.map(normalizeSet).every(set => isValidWorkingSet(set, coachConfig.allowZeroWeight))).length;
            const confidence = getCoachConfidence(validSessionCount);
            if (recentSessions.length && !validSessionCount) {
                confidence.label = 'Incomplete history';
                confidence.detail = 'Recent attempts do not contain all required working sets.';
            }
            const configuredStep = Number(planExercise.progressionStepKg);
            const stepKg = configuredStep > 0 ? configuredStep : lbsToKg(Number(coachConfig.incrementLbs) > 0 ? Number(coachConfig.incrementLbs) : 5);
            const lastWeightKg = usable?.representativeWeightKg ?? null;
            let targetWeightKg = lastWeightKg;
            let action = 'repeat';
            let reason = `Keep the same weight and build toward ${requiredWorkingSets} consecutive growth sets of ${repRange.max}+ reps.`;
            const evaluationTarget = { exerciseId, repRange, targetWeightKg: lastWeightKg, requiredWorkingSets, coachConfig, planExercise };
            const strongest = (best, session) => session.bestEstimate &&
                (!best || session.bestEstimate.estimatedMaxKg > best.bestEstimate.estimatedMaxKg) ? session : best;
            const strongestSession = sessions.reduce(strongest, null);
            const bestEstimate = strongestSession?.bestEstimate ?? null;
            const usesEstimatedMax = !!bestEstimate && !coachConfig.allowZeroWeight && repRange.max > 0;
            const missedSessions = Math.max(2, Math.floor(Number(coachConfig.missedSessionsBeforeReduction) || 2));
            function hasRepeatedMisses() {
                return sessions.length >= missedSessions && sessions.slice(0, missedSessions).every(session => {
                    // A lighter back-off set does not count as a failure at the same load.
                    if (now - new Date(session.log.date) > returnAfterDays * 86400000 ||
                        !session.workingSets.every(set => Math.abs(normalizeSet(set).weight - lastWeightKg) <= 0.01)) return false;
                    const evaluation = session === current ? lastEvaluation : evaluateProgressionSets(session.workingSets, evaluationTarget, session.bestEstimate);
                    return evaluation.complete && !evaluation.planComplete;
                });
            }

            if (usesEstimatedMax) {
                // Each session already holds the upper-rep projection of its best set.
                targetWeightKg = strongestSession.representativeWeightKg;
                const priorBest = strongestSession === current ? sessions.slice(1).reduce(strongest, null) : strongestSession;
                evaluationTarget.targetWeightKg = targetWeightKg;
                evaluationTarget.usesEstimatedMax = true;
                evaluationTarget.referenceEstimatedMaxKg = priorBest?.bestEstimate.estimatedMaxKg ?? bestEstimate.estimatedMaxKg;
            }
            const lastEvaluation = current ? evaluateProgressionSets(current.workingSets, evaluationTarget, current.bestEstimate) : null;
            if (repRange.min && lastWeightKg !== null && daysSinceLift > returnAfterDays) {
                confidence.label = 'Returning';
                confidence.className = 'low';
                confidence.detail = `Last logged session: ${daysSinceLift} days ago.`;
            }
            if (usesEstimatedMax) {
                action = daysSinceLift > returnAfterDays ? 'return' : !lastEvaluation.complete ? 'incomplete'
                    : lastEvaluation.strengthProgressEarned ? 'increase' : 'repeat';
                reason = `Your best season estimated max is ${displayWeight(bestEstimate.estimatedMaxKg)} lb, from ${displayWeight(bestEstimate.weightKg)} lb × ${bestEstimate.reps} reps. This weight is calculated for ${repRange.max} reps using the same formula as your PRs.`;
                if (action === 'incomplete') reason += ` Finish ${requiredWorkingSets} working sets before earning progression.`;
                if (action === 'return') reason += ` Your last attempt was ${daysSinceLift} days ago. Rebuild the rep range as you return.`;
            } else if (!repRange.min) {
                action = 'setup';
                targetWeightKg = null;
                reason = 'Set a numeric rep range in the training plan before using load recommendations.';
                confidence.label = 'Setup needed';
                confidence.className = 'low';
                confidence.detail = 'A numeric rep range is needed to evaluate logged sets.';
            } else if (lastWeightKg === null) {
                action = 'baseline';
                reason = `Choose a weight you can use for ${requiredWorkingSets} working set${requiredWorkingSets === 1 ? '' : 's'} of ${repRange.label} reps, then log every set.`;
            } else if (daysSinceLift > returnAfterDays) {
                action = 'return';
                reason = `Your last session was ${daysSinceLift} days ago. Repeat the last working weight and rebuild the rep range before increasing.`;
            } else if (!lastEvaluation.complete) {
                action = 'incomplete';
                reason = `The last attempt has ${lastEvaluation.loggedSets} valid working set${lastEvaluation.loggedSets === 1 ? '' : 's'}; this workout calls for ${requiredWorkingSets}. Repeat the weight and finish all working sets.`;
            } else if (lastEvaluation.rangeProgressEarned && lastWeightKg > 0) {
                action = 'increase';
                targetWeightKg = Math.round((lastWeightKg + stepKg) * 1000000) / 1000000;
                reason = `${lastEvaluation.growthSets} consecutive growth sets reached ${repRange.max} reps at the last working weight. Add one step and start again at ${repRange.min} reps.`;
            } else if (lastWeightKg > stepKg && hasRepeatedMisses()) {
                action = 'reduce';
                targetWeightKg = Math.round((lastWeightKg - stepKg) * 1000000) / 1000000;
                reason = `${missedSessions} complete sessions at the same weight fell below ${repRange.min} reps on at least one set. Try one step lighter and rebuild the range.`;
            } else if (!lastEvaluation.planComplete) {
                reason = `At least one working set fell below ${repRange.min} reps or used a lighter weight. Repeat the weight and aim for ${repRange.min}+ reps on every set.`;
            }
            // Match the whole-pound input shown by both pages so typing the target completes it.
            if (Number.isFinite(targetWeightKg) && targetWeightKg > 0) {
                targetWeightKg = lbsToKg(Math.max(1, displayWeight(targetWeightKg)));
            }
            const labels = { baseline: 'Establish a baseline', setup: 'Set the rep range', increase: 'Add one step', reduce: 'Try one step lighter', return: 'Ease back in', incomplete: 'Finish the full session', repeat: 'Build reps at this weight' };
            let targetWeightDisplay = Number.isFinite(targetWeightKg) ? displayWeight(targetWeightKg) : null;
            if (guide && targetWeightDisplay > 0) {
                const reference = targetWeightDisplay;
                targetWeightDisplay = guidedLoad(reference, guide, current?.workingSets, repRange, requiredWorkingSets, action === 'return');
                if (action === 'repeat' || action === 'increase') {
                    const sets = guideRows(current, false).slice(0, requiredWorkingSets);
                    if (sets.length === requiredWorkingSets && sets.every(s => s.weight === sets[0].weight)) {
                        action = targetWeightDisplay > pounds(sets[0].weight) ? 'increase' : 'repeat';
                    }
                }
                targetWeightKg = lbsToKg(targetWeightDisplay);
                if (reference !== targetWeightDisplay) {
                    reason += ` The formula gives ${reference} lb. ${action === 'return' ? 'Ease back in at' : guide.step ? 'Use the available setting of' : 'Keep your last working load of'} ${targetWeightDisplay} lb.`;
                }
            }
            const recommendation = {
                exerciseId, repRange, requiredWorkingSets, targetWeightKg,
                targetWeightDisplay, guideSettings: guide,
                sessions, recentSession: current, recentSessions,
                bestEstimate, usesEstimatedMax,
                referenceEstimatedMaxKg: usesEstimatedMax ? bestEstimate.estimatedMaxKg : null,
                baselineSession, confidence, action, actionLabel: usesEstimatedMax && action === 'increase' ? 'New strength target' : usesEstimatedMax && action === 'repeat' ? 'Build estimated strength' : labels[action], reason,
                stepKg,
                lastEvaluation, coachConfig, planExercise
            };
            season.recommendations.set(key, recommendation);
            return recommendation;
        }

        function getProgressionTarget(exerciseId, repSpec, workoutExercise = {}, season) {
            return buildCoachRecommendation(exerciseId, { ...workoutExercise, reps: repSpec }, season);
        }

        function getBaselineProgressionSession(target, repRange) {
            const { exerciseId, sessions, coachConfig } = target;
            for (let i = sessions.length - 1; i >= 0; i--) {
                const session = projectSession(sessions[i], exerciseId, repRange, coachConfig.allowZeroWeight);
                if (isValidBaseline(session, coachConfig.allowZeroWeight)) return session;
            }
            return null;
        }

        function isValidBaseline(session, allowZeroWeight) {
            return session.representativeWeightKg !== null &&
                session.workingSets.every(set => isValidWorkingSet(normalizeSet(set), allowZeroWeight));
        }

        function getRecentProgressionSessions(target, lookbackDays = 14) {
            const cutoff = new Date(getNow()).getTime() - lookbackDays * 86400000;
            return target.sessions.filter(session =>
                new Date(session.log.date).getTime() >= cutoff && session.representativeWeightKg !== null);
        }

        function buildCoachSetChart(workingSets, target) {
            const required = Math.max(1, target.requiredWorkingSets || 1);
            const sets = getWorkingSets(workingSets).map(normalizeSet);
            const repMin = target.repRange.min;
            const repMax = target.repRange.max;
            if (!repMax) return '';
            const scale = Math.max(repMax, ...sets.slice(0, required).map(set => Number.isInteger(set.reps) && set.reps > 0 ? set.reps : 0));
            const rows = Array.from({ length: Math.max(required, sets.length) }, (_, index) => {
                const set = sets[index];
                const valid = set && isValidWorkingSet(set, target.coachConfig.allowZeroWeight);
                const state = !valid ? 'missing' : set.reps < target.repRange.min ? 'below' : set.reps >= repMax ? 'top' : 'range';
                if (index >= required) {
                    return `<div class="coach-additional-set" data-set="${index + 1}"><span class="coach-set-label">Set ${String(index + 1).padStart(2, '0')}</span><strong>Additional set added</strong><span class="coach-caption">${valid ? `${displayWeight(set.weight)} lb × ${set.reps} reps` : 'Ready to log'}</span></div>`;
                }
                const status = { missing: 'Missing', below: 'Below range', top: 'Top reached', range: 'In range' }[state];
                return `<div class="coach-set-row" data-state="${state}" aria-label="Set ${index + 1}: ${valid ? `${set.reps} reps, ${displayWeight(set.weight)} lb, ${status}` : 'Missing valid working set'}">
                    <span class="coach-set-label">Set ${String(index + 1).padStart(2, '0')}</span>
                    <div class="coach-rep-track" data-close-markers="${(repMax - repMin) / scale < 0.3}" data-overlap="${repMin === repMax}" aria-hidden="true"><span class="coach-rep-fill" style="--rep-fill: ${valid ? set.reps / scale * 100 : 0}%"></span><span class="coach-rep-marker coach-rep-marker-standard" style="--rep-marker: ${repMin / scale * 100}%"><span class="coach-rep-marker-symbol"></span><span class="coach-rep-marker-label">${repMin}<span>reps</span></span></span><span class="coach-rep-marker coach-rep-marker-progress" style="--rep-marker: ${repMax / scale * 100}%"><span class="coach-rep-marker-symbol"></span>${repMin === repMax ? '' : `<span class="coach-rep-marker-label">${repMax}<span>reps</span></span>`}</span></div>
                    <span class="coach-set-result">${valid ? `${set.reps} reps` : 'Missing'}</span>
                    <span class="coach-set-note coach-set-load">${valid ? `${displayWeight(set.weight)} lb` : 'Log this set'}</span>
                    <span class="coach-set-status coach-achievement" role="img" aria-label="${status}"></span>
                </div>`;
            }).join('');
            return `<div class="coach-set-chart">${rows}</div>`;
        }

        function buildTrainingPlanChart(sessions, baseline, weeklyTargetIncreaseKg, goalIncreaseKg) {
            if (!sessions || sessions.length === 0 || !baseline) {
                return '<div class="training-plan-chart-empty">No progression logs in the last 14 days.</div>';
            }

            const chartSessions = [...sessions].filter(session => parseValidDate(session?.log?.date)).reverse();
            if (chartSessions.length === 0) {
                return '<div class="training-plan-chart-empty">No chartable progression logs in the last 14 days.</div>';
            }
            const baselineWeightKg = baseline.representativeWeightKg;
            const points = chartSessions.map(session => {
                const sessionDate = parseValidDate(session.log.date);
                const plannedWeightKg = getPlannedWeightKgForDate(
                    baselineWeightKg,
                    session.log.date,
                    weeklyTargetIncreaseKg,
                    goalIncreaseKg
                );

                return {
                    date: sessionDate,
                    actualKg: session.representativeWeightKg,
                    plannedKg: plannedWeightKg
                };
            });

            const showReference = goalIncreaseKg > 0;
            const values = points.flatMap(point => showReference ? [point.actualKg, point.plannedKg] : [point.actualKg]).filter(Number.isFinite);
            if (values.length === 0) {
                return '<div class="training-plan-chart-empty">No chartable progression weights in the last 14 days.</div>';
            }
            const minValue = Math.min(...values);
            const maxValue = Math.max(...values);
            const yPadding = Math.max(1, (maxValue - minValue) * 0.2);
            const yMin = Math.max(0, minValue - yPadding);
            const yMax = maxValue + yPadding;
            const width = 640;
            const height = 230;
            const margin = { top: 24, right: 22, bottom: 42, left: 144 };
            const plotWidth = width - margin.left - margin.right;
            const plotHeight = height - margin.top - margin.bottom;
            const firstDate = points[0].date.getTime();
            const lastDate = points[points.length - 1].date.getTime();
            const dateSpan = Math.max(1, lastDate - firstDate);

            const xForDate = date => points.length === 1
                ? margin.left + plotWidth / 2
                : margin.left + ((date.getTime() - firstDate) / dateSpan) * plotWidth;
            const yForKg = kg => margin.top + (1 - ((kg - yMin) / Math.max(1, yMax - yMin))) * plotHeight;
            const actualPath = points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${xForDate(point.date).toFixed(1)} ${yForKg(point.actualKg).toFixed(1)}`).join(' ');
            const plannedPath = points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${xForDate(point.date).toFixed(1)} ${yForKg(point.plannedKg).toFixed(1)}`).join(' ');
            const yTicks = [yMin, (yMin + yMax) / 2, yMax];

            const gridHtml = yTicks.map(tick => {
                const y = yForKg(tick).toFixed(1);
                return `
                    <line class="training-plan-chart-grid" x1="${margin.left}" y1="${y}" x2="${width - margin.right}" y2="${y}"></line>
                    <text class="training-plan-chart-label" x="8" y="${Number(y) + 4}">${displayWeight(tick)} lb</text>`;
            }).join('');

            const pointHtml = points.map((point, index) => {
                const x = xForDate(point.date).toFixed(1);
                const y = yForKg(point.actualKg).toFixed(1);
                const plannedY = yForKg(point.plannedKg).toFixed(1);
                const label = formatDate(point.date.toISOString(), dateFormats.SHORT);
                const dateLabel = index === 0 || (index === points.length - 1 && point.date.getTime() !== firstDate)
                    ? `<text class="training-plan-chart-label" x="${x}" y="${height - 10}" text-anchor="${index === 0 ? 'start' : 'end'}">${label}</text>`
                    : '';

                return `
                    ${showReference ? `<line x1="${x}" y1="${y}" x2="${x}" y2="${plannedY}" stroke="rgba(255,255,255,0.14)" stroke-width="1"></line>` : ''}
                    <circle class="training-plan-chart-dot" cx="${x}" cy="${y}" r="6"><title>${label}: ${displayWeight(point.actualKg)} lb logged</title></circle>
                    ${dateLabel}`;
            }).join('');

            return `
                <div class="training-plan-chart-card">
                    <svg class="training-plan-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Logged working weight${showReference ? ' and season reference' : ''} over the last two weeks">
                        ${gridHtml}
                        <line class="training-plan-chart-axis" x1="${margin.left}" y1="${height - margin.bottom}" x2="${width - margin.right}" y2="${height - margin.bottom}"></line>
                        ${showReference ? `<path class="training-plan-chart-plan" d="${plannedPath}"></path>` : ''}
                        <path class="training-plan-chart-actual" d="${actualPath}"></path>
                        ${pointHtml}
                    </svg>
                    <div class="training-plan-legend">
                        <span class="actual">Logged weight</span>
                        ${showReference ? '<span class="planned">Season reference</span>' : ''}
                    </div>
                </div>`;
        }

        return {
            isExerciseEligible,
            getLiftGuide, renderLiftGuide, renderTrainingTrends, bindGuideSettings,
            formatGuideWeight, getNextLoadKg,
            parseRepRange,
            calculateEstimatedMaxKg,
            getEstimatedTargetWeightKg,
            getProgressionStartDate,
            getWorkingSets,
            getRepresentativeWeightKg,
            getPlanTargetWeightKg,
            getPlanGoalIncreaseKg,
            getPlanWeeklyTargetIncreaseKg,
            createSeason,
            getWorkoutAdvice,
            getSeasonSnapshot,
            evaluateProgressionSets,
            buildCoachRecommendation,
            getProgressionTarget,
            getBaselineProgressionSession,
            getRecentProgressionSessions,
            getPlannedWeightKgForDate,
            buildTrainingPlanChart,
            buildCoachSetChart
        };
    }

    window.WorkoutCoach = { create: createCoach };
})(window);
