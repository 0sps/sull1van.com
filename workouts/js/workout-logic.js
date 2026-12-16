const DateFormats = {
    FULL: { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' },
    LONG: { month: 'long', day: 'numeric', year: 'numeric' },
    SHORT: { month: 'short', day: 'numeric', year: 'numeric' },
    SHORT_WITH_DAY: { weekday: 'short', month: 'short', day: 'numeric' }
};

// --- Date Formatting ---
function formatDate(date, format = DateFormats.LONG) {
    return new Date(date).toLocaleDateString('en-US', format);
}

function formatDateFull(date) {
    return formatDate(date, DateFormats.FULL);
}

function getLocalDateKey(date) {
    const localDate = new Date(date);
    const year = localDate.getFullYear();
    const month = String(localDate.getMonth() + 1).padStart(2, '0');
    const day = String(localDate.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

// --- Weight Conversion ---
function lbsToKg(lbs) { return lbs * 0.45359237; }
function kgToLbs(kg) { return kg / 0.45359237; }

function displayWeight(kgWeight) {
    return Math.round(kgToLbs(kgWeight));
}

function formatWeightLbs(kgWeight) {
    if (!Number.isFinite(kgWeight)) return '?';
    return `${displayWeight(kgWeight)} lbs`;
}

function displayVolume(kgVolume) {
    return Math.round(kgToLbs(kgVolume)).toLocaleString();
}

function formatLiftVolumeLbs(volumeLbs) {
    if (!Number.isFinite(volumeLbs) || volumeLbs <= 0) return '0';
    const rounded = Math.round(volumeLbs * 10) / 10;
    return rounded.toLocaleString('en-US', {
        minimumFractionDigits: Number.isInteger(rounded) ? 0 : 1,
        maximumFractionDigits: 1
    });
}

// --- Input validation ---
/**
 * Validate workout input
 * @param {string} type - 'reps' or 'weight'
 * @param {any} value - Input value
 * @returns {object} {isValid, sanitizedValue, error}
 */
function validateWorkoutInput(type, value) {
    const numValue = parseFloat(value);

    // Empty is allowed
    if (value === '' || value === null || value === undefined) {
        return { isValid: true, sanitizedValue: '', error: null };
    }

    // Check if valid number
    if (isNaN(numValue)) {
        return {
            isValid: false,
            sanitizedValue: '',
            error: `${type} must be a number`
        };
    }

    if (type === 'reps') {
        // Reps: positive integer, max 999
        if (numValue < 0) {
            return { isValid: false, sanitizedValue: '', error: 'Reps cannot be negative' };
        }
        if (numValue > 999) {
            return { isValid: false, sanitizedValue: 999, error: 'Reps capped at 999' };
        }
        const intValue = Math.floor(numValue);
        return { isValid: true, sanitizedValue: intValue.toString(), error: null };
    }

    if (type === 'weight') {
        // Weight: non-negative decimal, max 9999
        if (numValue < 0) {
            return { isValid: false, sanitizedValue: '', error: 'Weight cannot be negative' };
        }
        if (numValue > 9999) {
            return { isValid: false, sanitizedValue: 9999, error: 'Weight capped at 9999' };
        }
        const rounded = Math.round(numValue * 10) / 10;
        return { isValid: true, sanitizedValue: rounded.toString(), error: null };
    }

    return { isValid: false, sanitizedValue: '', error: 'Invalid input type' };
}

/**
 * Validates a workout object and removes sets with 0 reps.
 * @param {Array} exercises - The exercises array to clean
 * @returns {Object} { cleanedExercises, hasZeroReps }
 */
function validateAndCleanWorkout(exercises) {
    let hasZeroReps = false;
    const cleanedExercises = exercises.map(ex => {
        const sets = ex.sets.filter(s => {
            const reps = parseInt(s.reps) || 0;
            if (reps === 0) {
                hasZeroReps = true;
                return false;
            }
            return true;
        });
        return { ...ex, sets };
    }).filter(ex => ex.sets.length > 0);

    return { cleanedExercises, hasZeroReps };
}

// --- Workout plan and submitted sets ---
function compareLogIds(id1, id2) { return id1.toString() === id2.toString(); }

function workoutForDay(trainingPlanData, dayIndex) {
    if (!trainingPlanData) return null;
    const schedule = trainingPlanData.schedule || [];
    const workouts = trainingPlanData.workouts || {};
    const workoutName = schedule[dayIndex];
    const workout = workouts[workoutName];

    if (!workout) return { name: 'REST DAY', subtitle: 'Rest & Recover', exercises: [] };

    return {
        name: workoutName,
        subtitle: workout.subtitle || '',
        exercises: (workout.exercises || []).map(ex => {
            const sets = typeof ex.sets === 'string' ? Number(ex.sets) : ex.sets;
            return {
                exerciseId: ex.id,
                sets: Number.isInteger(sets) && sets > 0 && sets <= 99 ? sets : 3,
                reps: ex.reps || '8-12'
            };
        })
    };
}

// The logger accepts pounds. Only cross the unit boundary when creating a log.
function loggedSet(input = {}, defaultWarmup = false) {
    return {
        weight: lbsToKg(parseFloat(input.weight) || 0),
        reps: parseInt(input.reps, 10) || 0,
        isWarmup: input.isWarmup ?? defaultWarmup,
        note: ''
    };
}

function buildWorkoutPayload(exercises, day, data, counts, getExercise) {
    let hasEmptySets = false;
    const logExercises = [];
    for (const ex of exercises) {
        const key = `${ex.isOptional ? 'bonus_' : ''}${day}_${ex.exerciseId}`;
        const count = counts[key] || ex.sets || 3;
        const sets = [];
        for (let i = 0; i < count; i++) {
            const set = loggedSet(data[key]?.[i], !ex.isOptional && i === 0);
            if (set.reps > 0) sets.push(set);
            else if (!ex.isOptional) hasEmptySets = true;
        }
        if (sets.length) logExercises.push({ id: ex.exerciseId, name: getExercise(ex.exerciseId).name, sets });
    }
    return { logExercises, hasEmptySets };
}

function logTotals(log) {
    let sets = 0;
    let volumeKg = 0;
    for (const exercise of log.exercises) {
        sets += exercise.sets.length;
        for (const set of exercise.sets) volumeKg += (Number(set.weight) || 0) * (Number(set.reps) || 0);
    }
    return { sets, volumeKg };
}

// --- CSV formatting ---
function escapeCsvCell(value) {
    let text = String(value ?? '');
    if (/^[=+\-@]/.test(text)) text = `'${text}`;
    if (/[",\r\n]/.test(text)) {
        text = `"${text.replace(/"/g, '""')}"`;
    }
    return text;
}

function formatDateForCSV(date) {
    const d = new Date(date);
    const pad = n => String(n).padStart(2, '0');
    // Use local time (with the local UTC offset) so exported days match the
    // in-app local-date grouping; a late-night workout stays on the same day.
    const offsetMin = -d.getTimezoneOffset();
    const sign = offsetMin >= 0 ? '+' : '-';
    const offH = pad(Math.floor(Math.abs(offsetMin) / 60));
    const offM = pad(Math.abs(offsetMin) % 60);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${sign}${offH}${offM}`;
}

function buildWorkoutCSV(logs, catalog) {
    const rows = [['Date', 'Exercise', 'Reps', 'Weight(kg)', 'Duration(s)', 'Distance(m)', 'Incline', 'Resistance', 'isWarmup', 'Note', 'multiplier']];
    logs.forEach(log => {
        const dateStr = formatDateForCSV(log.date);
        (log.exercises || []).forEach(ex => {
            const exportName = catalog[ex.id]?.exportName ?? ex.id;
            const multiplier = catalog[ex.id]?.multiplier ?? 1;
            (ex.sets || []).forEach(set => {
                const weightKg = set.weight || 0;
                const isWarmup = set.isWarmup ? 'True' : 'False';
                rows.push([dateStr, exportName, set.reps || 0, weightKg, '0.0', '0.0', '0.0', '0.0', isWarmup, '', `${multiplier}.0`]);
            });
        });
    });
    return `${rows.map(row => row.map(escapeCsvCell).join(',')).join('\n')}\n`;
}

// --- HTML and chart templates ---
function emptyStateHtml(icon, message) {
    return `<div class="empty-state"><div class="empty-state-icon">${icon}</div><p>${message}</p></div>`;
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[char]));
}

function escapeAttr(value) {
    return escapeHtml(value);
}

// Escapes a value for safe embedding inside a JS string literal. Also neutralizes
// characters that could break out of a <script> context (<, >, newlines, line/
// paragraph separators) so it's safe even if used outside an HTML attribute.
function escapeJsString(value) {
    return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/"/g, '\\"')
        .replace(/</g, '\\x3C')
        .replace(/>/g, '\\x3E')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

function escapeInlineJsString(value) {
    return escapeAttr(escapeJsString(value));
}

/**
 * Generates HTML for a single set input group.
 * @param {Object} options - { key, setIdx, reps, weight, isWarmup, isEdit, exIdx, isManual, prevReps, prevWeight, targetReps, targetWeight, hasProgressionTarget }
 */
function generateSetHTML(options) {
    const { key, setIdx, reps, weight, isWarmup, isEdit, exIdx, isManual, isOptional, prevReps, prevWeight, targetReps, targetWeight, hasProgressionTarget } = options;
    const displayWeightValue = isEdit && weight > 0 ? Math.round(kgToLbs(weight) * 10) / 10 : weight;
    let mode = 'workout';
    if (isEdit) mode = 'edit';
    if (isManual) mode = 'manual';

    // Data attributes for event delegation
    let commonAttrs = '';
    if (isEdit) {
        commonAttrs = `data-mode="edit" data-ex-idx="${exIdx}" data-set-idx="${setIdx}"`;
    } else if (isManual) {
        commonAttrs = `data-mode="manual" data-exercise="${escapeAttr(key)}" data-set="${setIdx}"`;
    } else {
        commonAttrs = `data-mode="workout" data-exercise="${escapeAttr(key)}" data-set="${setIdx}"${isOptional ? ' data-optional="true"' : ''}`;
    }

    const repsPlaceholder = targetReps || prevReps || '–';
    const previous = prevWeight || '–';
    const weightPlaceholder = isWarmup ? previous : targetWeight ?? previous;
    const hints = targetWeight == null ? '' : ` data-warmup="${escapeAttr(previous)}" data-work="${escapeAttr(targetWeight)}"`;
    const inputClass = hasProgressionTarget ? 'set-input progression-target-input' : 'set-input';
    const check = mode === 'workout' && !isOptional && options.exerciseId;
    const number = setIdx + 1;
    return `
        <div class="set-input-group${check ? ' track-set' : ''}" data-mode="${mode}">
            ${!setIdx ? '<div class="set-legend" aria-hidden="true"><span>Set</span><span>Type</span><span>Reps</span><span>Weight (lb)</span></div>' : ''}
            <span class="set-number">${number}</span>
            <button class="warmup-btn ${isWarmup ? 'active' : ''}" aria-label="Toggle warm-up for set ${number}" aria-pressed="${!!isWarmup}" ${commonAttrs}>
                <span>Warm-up</span><span>Work</span>
            </button>
            <input type="number" inputmode="numeric" class="${inputClass}" aria-label="Set ${number} reps" placeholder="${escapeAttr(repsPlaceholder)}" value="${escapeAttr(reps || '')}" data-type="reps" ${commonAttrs}>
            <input type="number" inputmode="decimal" step="any" class="${inputClass}" aria-label="Set ${number} weight in pounds" placeholder="${escapeAttr(weightPlaceholder)}" value="${escapeAttr(displayWeightValue || '')}" data-type="weight"${hints} ${commonAttrs}>
            ${check ? `<button class="check-set" data-check="${escapeAttr(options.exerciseId)}" data-index="${setIdx}" aria-label="Complete set ${number}" aria-pressed="false">○</button>` : ''}
        </div>`;
}

/**
 * Generates HTML for an exercise card.
 */
function generateExerciseHTML(exercise, key, setsHtml, options = {}) {
    const { isEdit, exIdx, isOptional, volumeLbs = 0, hasProgressionTarget = false, isDone = false, isPR = false } = options;
    const numSets = (setsHtml.match(/set-input-group/g) || []).length;
    const mode = isEdit ? 'edit' : 'workout';

    const id = escapeAttr(exercise.id);
    const name = escapeHtml(String(exercise.name || '').toUpperCase());
    const headerActions = isEdit ? '' : `
        <div class="exercise-meta-col">
            ${!isOptional ? `<button data-swap="${id}">Swap</button><button data-fold="${id}" hidden></button>` : ''}
            <button class="btn-history" data-exercise-id="${escapeAttr(exercise.id)}">History</button>
            ${hasProgressionTarget ? `<button class="btn-coach" id="coach-btn-${escapeAttr(key)}" data-exercise-key="${escapeAttr(key)}">Coach</button>` : ''}
        </div>`;

    const footerActions = isEdit ? `
        <div class="button-row">
            <button class="btn btn-secondary btn-small btn-remove-set-style" data-mode="edit" data-ex-idx="${exIdx}">− Remove Set</button>
            <button class="btn btn-secondary btn-small btn-add-set-style" data-mode="edit" data-ex-idx="${exIdx}">+ Add Set</button>
            <button class="btn btn-danger btn-small" data-action="remove-exercise" data-ex-idx="${exIdx}">Remove Exercise</button>
        </div>` : `
        <div class="button-row">
            <button class="btn btn-secondary btn-small btn-remove-set-style" data-mode="workout" data-exercise-key="${escapeAttr(key)}" ${numSets <= 1 ? 'disabled' : ''}>− Remove Set</button>
            <button class="btn btn-secondary btn-small btn-add-set-style" data-mode="workout" data-exercise-key="${escapeAttr(key)}">+ Add Set</button>
        </div>`;

    const volumeIndicator = isEdit ? '' : `
        <div class="exercise-volume" id="exercise-volume-${escapeAttr(key)}">VOLUME: ${formatLiftVolumeLbs(volumeLbs)} lbs</div>`;

    const doneAction = isEdit || isOptional ? '' : `
        <button class="btn btn-exercise-done ${isDone ? 'is-edit' : ''}" data-action="toggle-exercise-done" data-exercise-key="${escapeAttr(key)}" data-exercise-id="${escapeAttr(exercise.id)}">${isDone ? 'EDIT' : 'DONE'}</button>`;

    return `
        <div class="exercise-item ${isDone ? 'exercise-done' : ''} ${isPR ? 'exercise-pr' : ''}" id="${isEdit ? '' : `exercise-${escapeAttr(key)}`}" data-mode="${mode}">
            <div class="exercise-header">
                <div class="exercise-info-col">
                    <h4 class="exercise-name">${isEdit ? name : `<button class="exercise-name cursor-pointer" data-exercise-id="${id}" title="View instructions">${name}</button>`}</h4>
                    <p class="exercise-muscles">${escapeHtml((exercise.muscles || []).join(' • '))}</p>
                </div>
                ${headerActions}
            </div>
            ${options.guideHtml || ''}
            <div class="sets-grid">${setsHtml}</div>
            ${volumeIndicator}
            ${!isEdit && hasProgressionTarget ? `<span id="coach-status-${escapeAttr(key)}" class="exercise-coach-status" role="status" aria-live="polite" hidden></span>` : ''}
            ${footerActions}
            ${isOptional ? `<button type="button" class="btn btn-secondary btn-small extra-credit-remove" data-extra-credit-remove="${escapeAttr(exercise.id)}">Remove Exercise</button>` : ''}
            ${doneAction}
        </div>`;
}

/**
 * Generates HTML for a log entry in the sidebar or history tab.
 */
function generateLogEntryHTML(log, options = {}) {
    const date = new Date(log.date);
    const { sets: totalSets, volumeKg: totalVolume } = logTotals(log);
    const displayVol = displayVolume(totalVolume);
    const isFull = options.full || false;

    const dateStr = isFull
        ? formatDate(date, DateFormats.FULL)
        : formatDate(date, DateFormats.SHORT_WITH_DAY);

    return `
        <div class="log-entry">
            ${isFull ? `<div class="log-entry-content"><div>` : ''}
            <div class="log-date">${dateStr}</div>
            <div class="log-workout-name">${escapeHtml(log.workoutName)}</div>
            <div class="log-stats">${totalSets} sets • ${displayVol} lbs${globalThis.window?.workoutOffline?.isPending(log.id) ? ' · Pending sync' : ''}</div>
            <div class="log-actions">
                <button class="btn btn-secondary btn-small" data-action="view-log" data-log-id="${escapeAttr(log.id)}">View</button>
                <button class="btn btn-secondary btn-small" data-action="export-log" data-log-id="${escapeAttr(log.id)}">CSV</button>
            </div>
            ${isFull ? `</div></div>` : ''}
        </div>`;
}

function buildPrRecapChart(series, isRepOnly, chartId) {
    if (!Array.isArray(series) || series.length === 0) return '';

    const width = 620;
    const height = 210;
    const margin = { top: 18, right: 14, bottom: 32, left: 46 };
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const displayPoints = series.map(point => ({
        ...point,
        displayValue: isRepOnly ? point.value : kgToLbs(point.value)
    }));
    const values = displayPoints.map(point => point.displayValue);
    const minValue = Math.min(...values);
    const maxValue = Math.max(...values);
    const padding = Math.max(isRepOnly ? 1 : 2, (maxValue - minValue) * 0.2, maxValue * 0.025);
    const yMin = Math.max(0, minValue - padding);
    const yMax = maxValue + padding;
    const firstDateMs = new Date(displayPoints[0].date).getTime();
    const lastDateMs = new Date(displayPoints[displayPoints.length - 1].date).getTime();
    const dateSpan = Math.max(1, lastDateMs - firstDateMs);
    const xForPoint = (point, index) => displayPoints.length === 1
        ? margin.left + plotWidth / 2
        : margin.left + ((new Date(point.date).getTime() - firstDateMs) / dateSpan) * plotWidth;
    const yForValue = value => margin.top + (1 - ((value - yMin) / Math.max(1, yMax - yMin))) * plotHeight;
    const linePath = displayPoints.map((point, index) => {
        const x = xForPoint(point, index).toFixed(1);
        const y = yForValue(point.displayValue).toFixed(1);
        return `${index === 0 ? 'M' : 'L'} ${x} ${y}`;
    }).join(' ');
    const areaPath = displayPoints.length > 1
        ? `${linePath} L ${xForPoint(displayPoints[displayPoints.length - 1], displayPoints.length - 1).toFixed(1)} ${(height - margin.bottom).toFixed(1)} L ${xForPoint(displayPoints[0], 0).toFixed(1)} ${(height - margin.bottom).toFixed(1)} Z`
        : '';
    const yTicks = [yMin, (yMin + yMax) / 2, yMax];
    const gridHtml = yTicks.map(tick => {
        const y = yForValue(tick).toFixed(1);
        return `
            <line class="pr-recap-chart-grid" x1="${margin.left}" y1="${y}" x2="${width - margin.right}" y2="${y}"></line>
            <text class="pr-recap-chart-label" x="2" y="${Number(y) + 4}">${Math.round(tick)}${isRepOnly ? '' : ' lb'}</text>`;
    }).join('');
    const dotsHtml = displayPoints.map((point, index) => `
        <circle class="pr-recap-chart-dot" cx="${xForPoint(point, index).toFixed(1)}" cy="${yForValue(point.displayValue).toFixed(1)}" r="5"></circle>
    `).join('');
    const dateLabels = displayPoints.length === 1
        ? `<text class="pr-recap-chart-label" x="${xForPoint(displayPoints[0], 0).toFixed(1)}" y="${height - 8}" text-anchor="middle">${escapeHtml(formatDate(displayPoints[0].date, DateFormats.SHORT))}</text>`
        : `
            <text class="pr-recap-chart-label" x="${margin.left}" y="${height - 8}" text-anchor="start">${escapeHtml(formatDate(displayPoints[0].date, DateFormats.SHORT))}</text>
            <text class="pr-recap-chart-label" x="${width - margin.right}" y="${height - 8}" text-anchor="end">${escapeHtml(formatDate(displayPoints[displayPoints.length - 1].date, DateFormats.SHORT))}</text>`;
    const latestValue = isRepOnly
        ? `${Math.round(values[values.length - 1])} reps`
        : `${Math.round(values[values.length - 1])} lbs`;
    const gradientId = `prRecapAreaGradient-${chartId}`;

    return `
        <div class="pr-recap-chart-card">
            <div class="pr-recap-chart-head">
                <div class="pr-recap-chart-title">${isRepOnly ? 'Max Reps Since Season Start' : 'Projected 1RM Since Season Start'}</div>
                <div class="pr-recap-chart-latest">LATEST · ${escapeHtml(latestValue)}</div>
            </div>
            <svg class="pr-recap-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="${isRepOnly ? 'Maximum reps' : 'Projected one rep max'} since season start">
                <defs>
                    <linearGradient id="${gradientId}" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stop-color="#cdeeff" stop-opacity="0.2"></stop>
                        <stop offset="100%" stop-color="#cdeeff" stop-opacity="0"></stop>
                    </linearGradient>
                </defs>
                ${gridHtml}
                ${areaPath ? `<path class="pr-recap-chart-area" fill="url(#${gradientId})" d="${areaPath}"></path>` : ''}
                <path class="pr-recap-chart-line" d="${linePath}"></path>
                ${dotsHtml}
                ${dateLabels}
            </svg>
        </div>`;
}

export {
    DateFormats, formatDate, formatDateFull, getLocalDateKey, lbsToKg, kgToLbs,
    displayWeight, formatWeightLbs, formatLiftVolumeLbs, compareLogIds,
    workoutForDay, loggedSet, buildWorkoutPayload, logTotals,
    validateWorkoutInput, validateAndCleanWorkout, buildWorkoutCSV,
    emptyStateHtml, escapeHtml, escapeAttr, escapeInlineJsString,
    generateSetHTML, generateExerciseHTML, generateLogEntryHTML, buildPrRecapChart
};
