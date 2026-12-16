import { sessionWorkout, workoutMetadata, replaceInPlan, sessionRecap, formatClock } from './workout-session.js';
import { sessionView } from './session-view.js';
import { loadSeasonLogs, withSeasonLog, withoutSeasonLog } from './workout-history.js';
import {
    DateFormats, formatDate, formatDateFull, getLocalDateKey, lbsToKg, kgToLbs,
    displayWeight, formatWeightLbs, formatLiftVolumeLbs, compareLogIds,
    workoutForDay, loggedSet, buildWorkoutPayload, validateWorkoutInput, validateAndCleanWorkout,
    buildWorkoutCSV, emptyStateHtml, escapeHtml, escapeAttr, escapeInlineJsString,
    generateSetHTML, generateExerciseHTML, generateLogEntryHTML, buildPrRecapChart
} from './workout-logic.js';
import { commitWorkout, createDraftStore } from './workout-storage.js';
import { offlineControls } from './offline.js';

const CONFIG = {
    RECENT_LOGS_LIMIT: 5,
    MAX_RECENT_SETS: 40,
    SET_DELETION_LOG_SLICE: 15
};

const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

let exercisesData = {};
let trainingPlanData = null;
let progressionPlanData = null;  // Missing Firestore docs are seeded once from bundled JSON.
let recordHistoryLogs = [];
let currentWorkoutDay = 0; // Index into the training plan schedule
let currentExerciseData = {};
let extraCreditExerciseIds = [];
const EXTRA_CREDIT_PICKS = {
    ex367: { purpose: 'Serratus · 12–20 reps', reps: '12–20' },
    ex218: { purpose: 'Rotator cuff · 12–20 reps per side', reps: '12–20' },
    ex366: { purpose: 'Wrist extensors · 12–20 reps per side', reps: '12–20' },
    ex204: { purpose: 'Wrist flexors · 12–20 reps per side', reps: '12–20' },
    ex368: { purpose: 'Front of shin · 12–20 reps per side', reps: '12–20' },
    ex282: { purpose: 'Heel taps for trunk control · 5–8 reps per side', reps: '5–8' }
};
let currentSetCounts = {};
let editingLogData = null; // Store full log data when editing
let activeFilter = null;

let pendingWorkoutData = null;
let manualLogData = {}; // Store data for manual log inputs
let activeSeason = null;
let activeSeasonStatus = 'pending';
let recordHistoryReady = false;
let completedExerciseState = {};
let exercisePrResults = {};

const activeProgressionTargets = {}; // Current workout progression targets keyed by exercise card
const pendingRenders = new Map();

// --- Modal Management ---
const FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
const modalFocus = new WeakMap();

function openModal(modalId) {
    const modal = document.getElementById(modalId);
    if (!modal) return;
    // Keep paint order and the Escape/Tab handler in the same opening order.
    if (!modal.classList.contains('active')) modalFocus.set(modal, document.activeElement);
    for (const other of document.querySelectorAll('.modal-overlay.active')) other.inert = true;
    document.body.appendChild(modal);
    modal.inert = false;
    modal.classList.add('active');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    // Move focus into the dialog for keyboard/screen-reader users.
    const initialFocus = modal.querySelector('[data-modal-initial-focus]');
    const focusable = initialFocus || modal.querySelector(FOCUSABLE_SELECTOR);
    if (focusable) { try { focusable.focus({ preventScroll: !!initialFocus }); } catch (e) { } }
    if (initialFocus) modal.querySelector('.modal').scrollTop = 0;
}

function closeModal(modalId) {
    const modal = document.getElementById(modalId);
    if (!modal?.classList.contains('active')) return;
    const wasTop = !modal.inert;
    modal.classList.remove('active');
    modal.removeAttribute('aria-modal');
    modal.inert = false;
    const opener = modalFocus.get(modal);
    modalFocus.delete(modal);
    if (modalId === 'manualLogModal' && pendingWorkoutData?.isManual) {
        closeZeroRepsModal();
    }
    if (wasTop) {
        const active = document.querySelectorAll('.modal-overlay.active');
        const parent = active[active.length - 1];
        if (parent) parent.inert = false;
        opener?.focus?.();
    }
}

// Route a close request through any modal-specific cleanup so backdrop clicks and
// Escape behave like the dedicated close buttons.
function dispatchCloseModal(modalId) {
    switch (modalId) {
        case 'editModal': closeEditModal(); break;
        case 'zeroRepsModal': closeZeroRepsModal(); break;
        default: closeModal(modalId);
    }
}

function showNotification(title, message) {
    document.getElementById('notificationTitle').textContent = title;
    document.getElementById('notificationMessage').textContent = message;
    openModal('notificationModal');
}

function showSuccessToast() {
    const toast = document.getElementById('successToast');
    toast.classList.add('active');
    setTimeout(() => {
        toast.classList.remove('active');
    }, 3000);
}

function showButtonSuccess(button, label = 'WORKOUT SAVED!', duration = 2000, afterRestore = null, showToast = true) {
    if (!button) return;
    const originalText = button.textContent;
    button.textContent = label;
    button.classList.add('success');
    if (showToast) showSuccessToast();
    setTimeout(() => {
        button.textContent = originalText;
        button.classList.remove('success');
        if (afterRestore) afterRestore();
    }, duration);
}

function getSeasonWorkoutLogs() {
    return recordHistoryReady ? recordHistoryLogs : [];
}

function findSeasonLog(logId) {
    return getSeasonWorkoutLogs().find(log => compareLogIds(log.id, logId));
}

const coach = window.WorkoutCoach.create({
    useLiftGuides: true,
    getProgressionPlan: () => progressionPlanData,
    getWorkoutLogs: () => getSeasonWorkoutLogs(),
    getExerciseData: exerciseId => getExercise(exerciseId),
    getSeasonStartDate: () => activeSeason?.startDate ? `${activeSeason.startDate}T00:00:00` : null,
    getPRTimeline: () => recordTracker?.getPRTimeline() || [],
    lbsToKg,
    displayWeight,
    formatDate,
    dateFormats: DateFormats
});

// History and configuration are replaced on every edit, reload or catalog update.
// Share the same exercise index and prescriptions across cards, stats and the modal.
let cachedCoachSeason;
function getCoachSeason() {
    const now = new Date();
    const inputs = [recordHistoryLogs, recordHistoryReady, activeSeason, trainingPlanData,
        progressionPlanData, exercisesData, getLocalDateKey(now)];
    if (!cachedCoachSeason || inputs.some((value, i) => value !== cachedCoachSeason.inputs[i])) {
        cachedCoachSeason = { inputs, season: coach.createSeason(now) };
    }
    return cachedCoachSeason.season;
}

const recordTracker = window.WorkoutRecords?.create
    ? window.WorkoutRecords.create({
        getWorkoutLogs: getSeasonWorkoutLogs,
        getSeasonStartDate: () => activeSeason?.startDate ? `${activeSeason.startDate}T00:00:00` : null,
        getExerciseData: exerciseId => getExercise(exerciseId)
    })
    : null;

// The draft already contains the sanitized values that will be saved.
// Volume includes warmups, while the coach sees only working rows, including blanks.
function exerciseMetrics(key) {
    const rows = currentExerciseData[key];
    const workingSets = [];
    let volumeLbs = 0;
    for (let i = 0; i < currentSetCounts[key]; i++) {
        const row = rows?.[i];
        const reps = Number.parseInt(row?.reps, 10);
        const weight = Number.parseFloat(row?.weight);
        if (Number.isFinite(reps * weight) && reps > 0 && weight > 0) volumeLbs += reps * weight;
        if (!(row?.isWarmup ?? (i === 0 && currentSetCounts[key] > 1 && !key.startsWith('bonus_')))) {
            workingSets.push({ reps, weight: lbsToKg(weight), isWarmup: false });
        }
    }
    return { volumeLbs, workingSets };
}

let exerciseIndex;
function getExerciseIndex() {
    if (exerciseIndex?.catalog === exercisesData) return exerciseIndex;
    const entries = Object.entries(exercisesData)
        .filter(([id, data]) => /^ex\d+$/.test(id) && data?.name)
        .map(([id, data]) => ({
            id, data, name: data.name.toLowerCase(),
            muscles: data.muscles.map(muscle => muscle.toLowerCase()),
            search: [data.name, data.category, ...data.muscles].join(' ').toLowerCase()
        }));
    exerciseIndex = {
        catalog: exercisesData,
        entries,
        categories: [...new Set(entries.map(entry => entry.data.category))],
        alphabetical: entries.slice().sort((a, b) => a.data.name.localeCompare(b.data.name))
    };
    return exerciseIndex;
}

function searchAvailableExercises(query, unavailable) {
    return getExerciseIndex().alphabetical.filter(row => !unavailable.has(row.id) && row.search.includes(query));
}

function getExercise(id) {
    return exercisesData[id] || null;
}

function getExerciseForUI(id) {
    const data = exercisesData[id];
    if (!data) {
        return {
            id: id,
            name: `Unknown Exercise (${id})`,
            muscles: [],
            category: 'Missing',
            equipment: '',
            instructions: 'This exercise is referenced by a log or plan but is missing from the exercise library.'
        };
    }
    return {
        id: id,
        name: data.name,
        muscles: data.muscles || [],
        category: data.category || '',
        equipment: data.equipment || '',
        instructions: data.instructions || ''
    };
}

function getExportName(id) {
    const exercise = exercisesData[id];
    return exercise ? exercise.exportName : id;
}

function getMultiplier(id) {
    const exercise = exercisesData[id];
    return exercise ? exercise.multiplier : 1;
}

// --- Render Batching ---
function scheduleRender(renderFn, renderKey) {
    const scheduled = pendingRenders.size > 0;
    pendingRenders.set(renderKey, renderFn);
    if (scheduled) return;
    requestAnimationFrame(() => {
        const callbacks = [...pendingRenders.values()];
        pendingRenders.clear();
        callbacks.forEach(render => render());
    });
}

function refreshUI(components = ['exercises', 'logs', 'stats']) {
    if (components.includes('exercises')) {
        scheduleRender(renderExercises, 'exercises');
    }
    if (components.includes('logs')) {
        scheduleRender(renderRecentLogs, 'logs');
        if (document.getElementById('historyTab').style.display === 'block') {
            scheduleRender(renderFullHistory, 'history');
        }
    }
    if (components.includes('stats')) {
        scheduleRender(updateStats, 'stats');
    }
}

const { readCachedUserConfig, writeCachedUserConfig, fetchSeedConfig, prepareBundledConfigWrite,
    assertReady: assertUserConfigFirebaseReady } = window.WorkoutConfigLoader;
const { load: loadUserConfig } = window.WorkoutConfigLoader.forPage({ allowUnversionedCacheOnSeedFailure: true });

const CONFIG_SYNC_TARGETS = {
    trainingPlan: {
        label: 'training plan',
        jsonPath: 'training-plan.json',
        apply(data) {
            const previousPlan = trainingPlanData;
            const previousKey = getWorkoutProgressDayKey();
            trainingPlanData = data;
            const rotationChanged = (previousPlan?.cycleLengthDays || data.cycleLengthDays) &&
                (previousPlan?.cycleLengthDays !== data.cycleLengthDays || previousPlan?.lastGeneratedAt !== data.lastGeneratedAt);
            if (rotationChanged || previousKey !== getWorkoutProgressDayKey()) {
                setTodaysWorkout();
            } else {
                updateWorkoutDisplay(false);
            }
            renderPlanView();
            updateStats();
        }
    },
    progressionPlan: {
        label: 'progression plan',
        jsonPath: 'progression-plan.json',
        apply(data) {
            progressionPlanData = data;
            renderExercises();
            updateStats();
        }
    }
};

function openForceSyncModal() {
    const statusEl = document.getElementById('forceSyncStatus');
    if (statusEl) statusEl.textContent = '';
    openModal('forceSyncModal');
}

async function forceSyncUserConfig(configId, button = null) {
    const target = CONFIG_SYNC_TARGETS[configId];
    if (!target) return;

    const statusEl = document.getElementById('forceSyncStatus');
    const originalText = button?.textContent || '';

    try {
        if (button) {
            button.disabled = true;
            button.textContent = 'SYNCING...';
        }
        if (statusEl) statusEl.textContent = `Refreshing ${target.label}...`;

        // Bypass local cache and compare the bundled and Firebase timestamps.
        const data = await loadUserConfig(configId, target.jsonPath, { forceRefresh: true });
        target.apply(data);

        if (statusEl) statusEl.textContent = `Synced ${target.label}. Cache refreshed for 7 days.`;
    } catch (error) {
        console.error(`Failed to force sync ${configId}:`, error);
        if (statusEl) statusEl.textContent = error.message || `Could not sync ${target.label}. Check connection and Firebase permissions.`;
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = originalText;
        }
    }
}

async function forceOverwriteFirebaseWithBundledConfig(configId, button = null) {
    const target = CONFIG_SYNC_TARGETS[configId];
    if (!target) return;

    const statusEl = document.getElementById('forceSyncStatus');
    const originalText = button?.textContent || '';

    try {
        if (button) {
            button.disabled = true;
            button.textContent = 'OVERWRITING...';
        }
        if (statusEl) statusEl.textContent = `Overwriting Firebase ${target.label}...`;

        assertUserConfigFirebaseReady();
        const bundledData = await fetchSeedConfig(target.jsonPath);
        const docRef = window.getUserConfigDocRef(configId);
        const data = await window.firebaseRunTransaction(window.firebaseDb, async (transaction) => {
            const snapshot = await transaction.get(docRef);
            const currentData = snapshot.exists() ? snapshot.data() : null;
            const bundledWrite = prepareBundledConfigWrite(configId, bundledData, currentData);
            transaction.set(docRef, bundledWrite);
            return bundledWrite;
        });
        writeCachedUserConfig(configId, data);
        target.apply(data);

        if (statusEl) statusEl.textContent = `Firebase ${target.label} overwritten with ${target.jsonPath}.`;
    } catch (error) {
        console.error(`Failed to overwrite Firebase ${configId}:`, error);
        if (statusEl) statusEl.textContent = error.message || `Could not overwrite Firebase ${target.label}.`;
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = originalText;
        }
    }
}

window.addEventListener('exercises-updated', ({ detail }) => {
    exercisesData = detail;
    exerciseIndex = renderedLibrary = null;
    if (document.getElementById('loadingOverlay').style.display !== 'none') return;
    if (document.getElementById('libraryTab').style.display === 'block') renderLibrary();
    if (editingLogData) renderEditExercisePicker();
    renderPlanView();
    // Preserve focus and partially typed values during a foreground refresh.
    if (!document.activeElement?.matches('input, textarea')) refreshUI();
});

async function loadExerciseData() {
    try {
        exercisesData = await window.WorkoutConfig.loadExercises();
        return true;
    } catch (error) {
        console.error('Failed to load exercise library:', error);
        return false;
    }
}

async function loadTrainingPlan() {
    try {
        const cached = window.navigator.onLine === false && readCachedUserConfig('trainingPlan');
        trainingPlanData = cached?.data || await loadUserConfig('trainingPlan', 'training-plan.json');
        return true;
    } catch (error) {
        console.error('Failed to load training plan config:', error);
        return false;
    }
}

async function loadProgressionPlan() {
    try {
        const cached = window.navigator.onLine === false && readCachedUserConfig('progressionPlan');
        progressionPlanData = cached?.data || await loadUserConfig('progressionPlan', 'progression-plan.json');
        return true;
    } catch (error) {
        console.error('Failed to load progression plan config:', error);
        progressionPlanData = null;
        return false;
    }
}

async function loadActiveSeason() {
    const cached = readCachedUserConfig('activeSeason');
    const cachedSeason = WorkoutDate.normalizeActiveSeason(cached?.data);
    if (cachedSeason && (cached.isFresh || window.navigator.onLine === false)) {
        activeSeason = cachedSeason;
        activeSeasonStatus = 'loaded';
        return true;
    }

    try {
        const snapshot = await window.firebaseGetDoc(window.getUserConfigDocRef('activeSeason'));
        if (!snapshot.exists()) {
            activeSeason = null;
            activeSeasonStatus = 'missing';
            return true;
        }
        activeSeason = WorkoutDate.normalizeActiveSeason(snapshot.data());
        activeSeasonStatus = activeSeason ? 'loaded' : 'invalid';
        if (activeSeason) writeCachedUserConfig('activeSeason', activeSeason);
        else console.error('Active season config is invalid and was not used.');
        return true;
    } catch (error) {
        console.error('Failed to load active season:', error);
        if (cachedSeason) {
            activeSeason = cachedSeason;
            activeSeasonStatus = 'loaded';
            console.warn('Using stale cached active season because Firebase is unavailable.');
            return true;
        }
        activeSeason = null;
        activeSeasonStatus = 'error';
        return false;
    }
}

function openSeasonModal() {
    const input = document.getElementById('seasonStartDate');
    input.value = activeSeason?.startDate || getLocalDateKey(new Date());
    document.getElementById('cancelSeasonBtn').disabled = !activeSeason;
    openModal('seasonModal');
}

async function saveActiveSeasonStart() {
    const input = document.getElementById('seasonStartDate');
    const startDate = input.value;
    const todayKey = getLocalDateKey(new Date());
    if (!startDate) {
        showNotification('SEASON DATE REQUIRED', 'Choose the first day of this season.');
        return;
    }
    if (startDate > todayKey) {
        showNotification('INVALID SEASON DATE', 'The season cannot start in the future.');
        return;
    }

    const button = document.getElementById('saveSeasonBtn');
    button.disabled = true;
    button.textContent = 'SAVING...';
    const nextSeason = {
        schemaVersion: 1,
        id: `season-${startDate}`,
        name: 'Current Season',
        startDate,
        createdAt: activeSeason?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };

    const success = await withFirebaseErrorHandling(async () => {
        await window.firebaseSetDoc(window.getUserConfigDocRef('activeSeason'), nextSeason, { merge: true });
    }, 'save season');

    try {
        if (!success) {
            showNotification('SAVE ERROR', 'The season start date could not be saved.');
            return;
        }

        activeSeason = nextSeason;
        activeSeasonStatus = 'loaded';
        writeCachedUserConfig('activeSeason', nextSeason);
        completedExerciseState = {};
        exercisePrResults = {};
        saveWorkoutProgress();
        const historyLoaded = await loadRecordHistoryFromFirebase();
        refreshUI();
        closeModal('seasonModal');
        if (!historyLoaded) {
            showNotification('SEASON SAVED', 'Workout history could not be loaded. Reload to retry before checking PRs.');
        }
    } finally {
        button.disabled = false;
        button.textContent = 'SAVE SEASON';
    }
}

function getWorkoutData(dayIndex) {
    return workoutForDay(trainingPlanData, dayIndex);
}

function getWorkoutDayNumber(dayIndex) {
    if (!trainingPlanData) return dayIndex + 1;
    let workoutNumber = 0;

    for (let i = 0; i <= dayIndex; i++) {
        const workout = getWorkoutData(i);
        if (workout && workout.exercises.length > 0) workoutNumber++;
    }

    return workoutNumber;
}

function getWorkoutDayBadge(dayIndex) {
    const workout = getWorkoutData(dayIndex);
    if (!workout || workout.exercises.length === 0) return 'REST';
    return `DAY ${getWorkoutDayNumber(dayIndex)}`;
}

// A workout may move within the schedule. Distinguish repeated days and
// incompatible exercise lists without tying drafts to a plan's save time.
let resumedDraft = null;
let unscheduledDrafts = [];

let session = {};

function getCurrentWorkout() {
    return sessionWorkout(resumedDraft?.workout || getWorkoutData(currentWorkoutDay), session);
}

function getScheduledDraftKey(day, plan = trainingPlanData) {
    const schedule = plan.schedule || [];
    const workout = plan === trainingPlanData ? getWorkoutData(day) : workoutForDay(plan, day);
    const occurrence = schedule.slice(0, day).filter(name => name === workout.name).length;
    const ids = workout.exercises.map(ex => ex.exerciseId).sort();
    return JSON.stringify([plan.cycleLengthDays ? 'rolling' : 'weekly',
        workout.name ?? day, occurrence, ids]);
}

function getWorkoutProgressDayKey() {
    return resumedDraft?.key ?? getScheduledDraftKey(currentWorkoutDay);
}

// --- Firebase Error Handling Wrapper ---
/**
 * Wrapper for Firebase operations with consistent error handling
 */
async function withFirebaseErrorHandling(operation, operationName) {
    try {
        updateSyncStatus('syncing');
        const result = await operation();
        if (result === false) {
            updateSyncStatus('error');
            return false;
        }
        updateSyncStatus('synced');
        return true;
    } catch (error) {
        console.error(`Firebase ${operationName} error:`, error);
        updateSyncStatus('error');

        if (error && error.isStaleWrite) {
            showNotification('OUT OF DATE', 'This workout was changed on another device. Reload before saving to avoid overwriting newer data.');
            return false;
        }

        // User-friendly messages
        if (error.code === 'permission-denied') {
            console.error('Permission denied. Check authentication.');
        } else if (error.code === 'unavailable') {
            console.error('Firebase unavailable. Check connection.');
        }

        return false;
    }
}

async function loadRecordHistoryFromFirebase() {
    recordHistoryReady = false;
    recordHistoryLogs = [];
    if (activeSeasonStatus !== 'loaded' || !activeSeason?.startDate) return false;
    const season = activeSeason;
    return withFirebaseErrorHandling(async () => {
        if (!window.currentUser) return false;
        const logs = await loadSeasonLogs(window, season.startDate);
        if (season !== activeSeason) return false;
        recordHistoryLogs = logs;
        recordHistoryReady = true;
    }, 'load season records');
}

// Guards against rapid double-taps creating duplicate saves.
let isSaving = false;

// Collision-resistant id: Date.now() alone collides when two saves land in the
// same millisecond (double-tap) or across devices. The random suffix avoids that.
function generateLogId() {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function saveToFirebase(log, options) {
    return withFirebaseErrorHandling(async () => {
        if (!window.currentUser) return false;
        WorkoutDate.assertNotFuture(log.date);
        if (window.workoutOffline?.isPending(log.id) || window.navigator?.onLine === false) {
            showNotification('SYNC REQUIRED', 'Wait for the workout to sync before editing it.');
            return false;
        }
        await commitWorkout(window, log, options);
        await window.workoutOffline?.backup(log);
    }, 'save');
}

async function saveWorkoutLog(log, refresh = true) {
    if (!await withFirebaseErrorHandling(() => window.workoutOffline.submit(log), 'save workout')) return false;
    if (window.workoutOffline.isPending(log.id) && findSeasonLog(log.id)) return true;
    recordHistoryLogs = withSeasonLog(recordHistoryLogs, log, activeSeason?.startDate);
    if (refresh) refreshUI();
    return true;
}

async function deleteFromFirebase(log) {
    return withFirebaseErrorHandling(async () => {
        if (!window.currentUser) return false;
        if (window.workoutOffline?.isPending(log.id) || window.navigator?.onLine === false) {
            showNotification('SYNC REQUIRED', 'Wait for the workout to sync before deleting it.');
            return false;
        }
        await commitWorkout(window, log, { remove: true });
        await window.workoutOffline?.backup(log, true);
    }, 'delete');
}

function updateSyncStatus(status) {
    const el = document.getElementById('syncStatus');
    const icon = document.getElementById('syncIcon');
    const text = document.getElementById('syncText');
    const pending = window.workoutOffline?.count();
    if (status === 'synced' && (pending || !navigator.onLine || window.workoutHistoryStatus?.cached)) {
        el.className = 'sync-status syncing';
        icon.textContent = '↻';
        text.textContent = pending ? `${pending} pending` : 'Offline';
        return;
    }
    el.className = 'sync-status ' + status;
    if (status === 'synced') { icon.textContent = '✓'; text.textContent = 'Synced'; }
    else if (status === 'syncing') { icon.textContent = '↻'; text.textContent = 'Syncing...'; }
    else { icon.textContent = '!'; text.textContent = 'Sync Error'; }
}

// Drafts are scoped per signed-in user so two accounts on the same browser
// can't inherit each other's in-progress workout.
function getProgressStorageKey() {
    const email = window.currentUser?.email;
    return email ? `workoutProgress_${email}` : 'workoutProgress_anon';
}

const drafts = createDraftStore({
    getStorage: () => localStorage, getProgressStorageKey,
    onStorageError: failed => window.workoutOffline?.draftError(failed),
    getPlan: () => trainingPlanData, getWorkoutData, getScheduledDraftKey
});
const { getUnscheduledDrafts, getStoredDraft, clearWorkoutProgress } = drafts;

function saveWorkoutProgress() {
    session.sessionId ||= crypto.randomUUID();
    return drafts.save(getWorkoutProgressDayKey(), {
        workoutDay: currentWorkoutDay, workout: resumedDraft?.workout || getWorkoutData(currentWorkoutDay), session,
        exerciseData: currentExerciseData, setCounts: currentSetCounts, extraCreditExerciseIds,
        completedExercises: completedExerciseState, prResults: exercisePrResults
    });
}

function loadWorkoutProgress() {
    const draft = drafts.load(getWorkoutProgressDayKey(), currentWorkoutDay);
    if (!draft) return false;
    session = draft.session || {};
    currentExerciseData = draft.exerciseData;
    currentSetCounts = draft.setCounts;
    extraCreditExerciseIds = draft.extraCreditExerciseIds;
    completedExerciseState = draft.completedExercises;
    exercisePrResults = draft.prResults;
    return true;
}

const live = sessionView({
    read: () => ({
        day: currentWorkoutDay, workout: getCurrentWorkout(), state: session,
        data: currentExerciseData, counts: currentSetCounts, completed: completedExerciseState,
        bonus: extraCreditExerciseIds, resumed: !!resumedDraft, catalog: exercisesData,
        saving: isSaving, recent: getCoachSeason().latestByExercise
    }),
    save: saveWorkoutProgress, render: renderExercises, finishLift: toggleExerciseDone,
    finishWorkout: completeWorkout, notify: showNotification, open: openModal, close: closeModal,
    swap: swapExercise
});

function sessionLogFields(workout) {
    return workoutMetadata(session, workout);
}

async function swapExercise(ex, replacement, permanent) {
    const workout = getCurrentWorkout();
    const original = ex.originalId || ex.exerciseId;
    const oldKey = getWorkoutProgressDayKey();
    const snapshot = getStoredDraft(oldKey);
    const oldRow = currentWorkoutDay + '_' + ex.exerciseId;
    if (isSaving || !exercisesData[replacement]?.name ||
        workout.exercises.some(row => row.exerciseId === replacement) ||
        extraCreditExerciseIds.includes(replacement) || !workout.exercises.some(row => row.exerciseId === ex.exerciseId) ||
        Object.values(currentExerciseData[oldRow] || {}).some(row => row.reps || row.weight)) {
        throw new Error('This lift has changed. Reopen the list of alternatives.');
    }
    if (permanent) {
        if (resumedDraft || !navigator.onLine) throw new Error('Connect to update a scheduled plan, or swap for this workout only.');
        const ref = window.getUserConfigDocRef('trainingPlan');
        const loaded = trainingPlanData;
        isSaving = true;
        try {
            const plan = await window.firebaseRunTransaction(window.firebaseDb, async tx => {
                const snap = await tx.get(ref);
                const next = replaceInPlan(snap.data(), loaded, workout.name, original, replacement, new Date().toISOString());
                if (getStoredDraft(getScheduledDraftKey(currentWorkoutDay, next))) {
                    throw new Error('An unfinished workout already uses this plan. Use a session-only swap to keep both drafts.');
                }
                tx.set(ref, next);
                return next;
            });
            trainingPlanData = plan;
            writeCachedUserConfig('trainingPlan', plan);
            renderPlanView();
            updateStats();
        } finally { isSaving = false; }
    }
    session.swaps ||= {};
    if (permanent || original === replacement) delete session.swaps[original];
    else session.swaps[original] = replacement;
    session.order = workout.exercises.map(row => row.exerciseId === ex.exerciseId ? replacement : row.exerciseId);
    if (session.active === ex.exerciseId) session.active = replacement;
    delete currentExerciseData[oldRow];
    delete currentSetCounts[oldRow];
    const saved = saveWorkoutProgress();
    if (saved && oldKey !== getWorkoutProgressDayKey()) {
        clearWorkoutProgress(oldKey, snapshot);
    }
    renderExercises();
}


function downloadCSV(csv, filename) {
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

function exportToCSV() {
    const seasonLogs = getSeasonWorkoutLogs();
    if (seasonLogs.length === 0) { showNotification('EXPORT ERROR', 'No workouts logged in this season yet!'); return; }
    const csv = buildWorkoutCSV(seasonLogs, exercisesData);
    downloadCSV(csv, `SeasonWorkoutExport_${activeSeason?.startDate || getLocalDateKey(new Date())}.csv`);
}

function exportSingleWorkout(log) {
    const csv = buildWorkoutCSV([log], exercisesData);
    downloadCSV(csv, `Workout_${log.workoutName.replace(/\s+/g, '_')}_${new Date(log.date).toISOString().split('T')[0]}.csv`);
}

// --- Event Handler Setup ---
/**
 * Setup centralized event handlers using delegation
 * Called once in init()
 */
function setupEventHandlers() {
    live.bind();
    coach.bindGuideSettings(document, () => {
        cachedCoachSeason = null;
        renderExercises();
        updateStats();
    });
    // Global click handler with delegation
    document.addEventListener('click', async (e) => {
        // Modal overlay close
        if (e.target.classList.contains('modal-overlay')) {
            const modalId = e.target.id;
            if (modalId) dispatchCloseModal(modalId);
            return;
        }

        const doneButton = e.target.closest('[data-action="toggle-exercise-done"]');
        if (doneButton) {
            e.preventDefault();
            live.toggleLift(doneButton.dataset.exerciseId);
            return;
        }

        const extraCreditButton = e.target.closest('[data-extra-credit-add], [data-extra-credit-remove]');
        if (extraCreditButton) {
            const { extraCreditAdd, extraCreditRemove } = extraCreditButton.dataset;
            if (extraCreditAdd) addExtraCreditExercise(extraCreditAdd);
            else removeExtraCreditExercise(extraCreditRemove);
            return;
        }

        // Progression recommendation modal
        const coachBtn = e.target.closest('.btn-coach');
        if (coachBtn) {
            e.preventDefault();
            const key = coachBtn.dataset.exerciseKey;
            if (key) await showTrainingPlanModal(key);
            return;
        }

        // Warmup toggle - use closest() to handle clicks on text inside button
        const warmupBtn = e.target.closest('.warmup-btn');
        if (warmupBtn) {
            e.preventDefault();
            const mode = warmupBtn.dataset.mode;
            if (mode === 'workout') {
                toggleWarmup(warmupBtn);
            } else if (mode === 'manual') {
                toggleWarmup(warmupBtn);
            } else if (mode === 'edit') {
                const exIdx = parseInt(e.target.closest('[data-ex-idx]').dataset.exIdx);
                const setIdx = parseInt(warmupBtn.dataset.setIdx);
                toggleEditWarmup(exIdx, setIdx, warmupBtn);
            }
            return;
        }

        // Exercise name click - show instructions
        const exerciseName = e.target.closest('.exercise-name.cursor-pointer');
        if (exerciseName) {
            const exerciseId = exerciseName.dataset.exerciseId;
            if (exerciseId) showInstructions(exerciseId);
            return;
        }

        // History button
        const historyBtn = e.target.closest('.btn-history');
        if (historyBtn) {
            const exerciseId = historyBtn.dataset.exerciseId;
            if (exerciseId) showExerciseHistory(exerciseId);
            return;
        }

        // Add set button
        const addSetBtn = e.target.closest('.btn-add-set-style');
        if (addSetBtn) {
            const mode = addSetBtn.dataset.mode;
            if (mode === 'edit') {
                const exIdx = parseInt(addSetBtn.dataset.exIdx);
                addEditSet(exIdx);
            } else if (mode === 'manual') {
                addManualSet();
            } else {
                const key = addSetBtn.dataset.exerciseKey;
                if (key) addSet(key);
            }
            return;
        }

        // Remove set button
        const removeSetBtn = e.target.closest('.btn-remove-set-style');
        if (removeSetBtn && !removeSetBtn.disabled) {
            const mode = removeSetBtn.dataset.mode;
            if (mode === 'edit') {
                const exIdx = parseInt(removeSetBtn.dataset.exIdx);
                removeEditSet(exIdx);
            } else if (mode === 'manual') {
                removeManualSet();
            } else {
                const key = removeSetBtn.dataset.exerciseKey;
                if (key) removeSet(key);
            }
            return;
        }

        // Remove exercise from edit
        const removeExBtn = e.target.closest('[data-action="remove-exercise"]');
        if (removeExBtn) {
            const exIdx = parseInt(removeExBtn.dataset.exIdx);
            removeExerciseFromEdit(exIdx);
            return;
        }

        // View log detail
        const viewBtn = e.target.closest('[data-action="view-log"]');
        if (viewBtn) {
            const logId = viewBtn.dataset.logId;
            if (logId) viewLogDetail(logId);
            return;
        }

        // Export single log
        const exportBtn = e.target.closest('[data-action="export-log"]');
        if (exportBtn) {
            const logId = exportBtn.dataset.logId;
            if (logId) exportSingleLog(logId);
            return;
        }

        // Force config sync
        const forceSyncBtn = e.target.closest('[data-force-sync]');
        if (forceSyncBtn) {
            await forceSyncUserConfig(forceSyncBtn.dataset.forceSync, forceSyncBtn);
            return;
        }

        const forceOverwriteBtn = e.target.closest('[data-force-overwrite]');
        if (forceOverwriteBtn) {
            await forceOverwriteFirebaseWithBundledConfig(forceOverwriteBtn.dataset.forceOverwrite, forceOverwriteBtn);
            return;
        }
    });

    // Modal keyboard support: Escape to close, Tab to trap focus inside the dialog.
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' && e.key !== 'Tab') return;
        const activeModals = document.querySelectorAll('.modal-overlay.active');
        if (!activeModals.length) return;
        const modal = activeModals[activeModals.length - 1]; // topmost

        if (e.key === 'Escape') {
            if (modal.id) dispatchCloseModal(modal.id);
            return;
        }

        // Tab trap
        const focusables = Array.from(modal.querySelectorAll(FOCUSABLE_SELECTOR))
            .filter(el => el.offsetParent !== null || el === document.activeElement);
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && (document.activeElement === first || document.activeElement.hasAttribute('data-modal-initial-focus'))) {
            e.preventDefault();
            last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
        }
    });

    // Save each keystroke immediately, including the last character before backgrounding.
    document.addEventListener('input', ({ target }) => {
        if (!target.classList.contains('set-input')) return;
        const { mode, exIdx, setIdx, type } = target.dataset;
        if (mode === 'edit') updateEditExerciseData(Number(exIdx), Number(setIdx), type, target.value);
        else if (mode === 'workout' || mode === 'manual') {
            if (mode === 'workout' && target.value) live.startEntry();
            updateExerciseData(target);
        }
    });

    // Auto-select text on focus
    document.addEventListener('focusin', (e) => {
        if (e.target.classList.contains('set-input')) {
            e.target.select();
        }
    });

    const extraCreditSearch = document.getElementById('extraCreditSearch');
    extraCreditSearch.addEventListener('input', renderExtraCreditLibrary);
    document.getElementById('extraCreditLibrary').addEventListener('toggle', renderExtraCreditLibrary);

    document.getElementById('librarySearch').addEventListener('input', renderLibrary);
}

async function init() {
    if (!window.firebaseReady) { window.onFirebaseReady = init; return; }
    const loadingOverlay = document.getElementById('loadingOverlay');
    try {
        // Independent config reads can run together. Cached configs usually avoid
        // Firestore entirely; activeSeason is one small document read.
        const [exercisesLoaded, planLoaded, progressionLoaded] = await Promise.all([
            loadExerciseData(),
            loadTrainingPlan(),
            loadProgressionPlan(),
            loadActiveSeason()
        ]);
        if (!exercisesLoaded || !planLoaded || !progressionLoaded) {
            throw new Error('Failed to load required workout configuration.');
        }

        const historyLoaded = await loadRecordHistoryFromFirebase();
        if (activeSeasonStatus === 'loaded' && !historyLoaded) {
            throw new Error('Could not load complete season history.');
        }

        loadingOverlay.style.display = 'none';
        updateCurrentDate();
        setTodaysWorkout();
        renderRecentLogs();
        renderPlanView();
        updateStats();
        setupTabs();
        setupEventHandlers();
        window.workoutOffline?.start();

        if (activeSeasonStatus === 'missing') {
            openSeasonModal();
        } else if (activeSeasonStatus === 'invalid') {
            showNotification('SEASON CONFIG ERROR', 'The saved season configuration is invalid. Open Season and choose its start date again.');
        } else if (activeSeasonStatus === 'error') {
            showNotification('SEASON UNAVAILABLE', 'The season configuration could not be loaded. PR checks are disabled until the app reconnects.');
        }
    } catch (error) {
        console.error('App initialization failed:', error);
        loadingOverlay.style.display = 'flex';
        loadingOverlay.innerHTML = '<div class="loading-text">Could not load workouts. Check your connection and retry.</div><button class="btn btn-primary" id="retryWorkoutLoadBtn" type="button" onclick="window.location.reload()">RETRY</button>';
    }
}

function updateCurrentDate() {
    const now = new Date();
    document.getElementById('currentDayName').textContent = dayNames[now.getDay()].toUpperCase();
    document.getElementById('currentDateFull').textContent = formatDate(now);
}

function setTodaysWorkout() {
    resumedDraft = null;
    currentWorkoutDay = WorkoutDate.getScheduleDayIndex(trainingPlanData);
    updateWorkoutDisplay(true);
}

function updateWorkoutDisplay(clearProgress = false) {
    if (clearProgress) {
        session = {};
        currentExerciseData = {};
        currentSetCounts = {};
        completedExerciseState = {};
        exercisePrResults = {};
        resetExtraCredit();
        loadWorkoutProgress();
    }
    const workout = getCurrentWorkout();
    document.getElementById('workoutDayBadge').textContent = resumedDraft ? 'IN PROGRESS' : getWorkoutDayBadge(currentWorkoutDay);
    document.getElementById('workoutName').textContent = workout.name;
    document.getElementById('workoutMeta').textContent = workout.subtitle;
    renderExercises();
}

function renderExercises() {
    const container = document.getElementById('exerciseList');
    const workout = getCurrentWorkout();
    const isRest = workout.exercises.length === 0;
    Object.keys(activeProgressionTargets).forEach(key => delete activeProgressionTargets[key]);

    if (isRest) {
        container.innerHTML = `<div class="rest-day-message"><div class="rest-day-icon">🧘</div><h2 class="rest-day-title">REST & RECOVER</h2><p class="rest-day-subtitle">Complete rest or light activity. Your muscles grow during recovery!</p></div>`;
        renderExtraCredit(workout);
        live.sync();
        return;
    }

    container.innerHTML = workout.exercises.map(ex => renderWorkoutExercise(ex)).join('');
    renderExtraCredit(workout);
    Object.keys(activeProgressionTargets).forEach(key => checkExerciseCompletion(key));
    Object.keys(completedExerciseState).forEach(applyExerciseDoneVisualState);
    live.sync();
}

function renderWorkoutExercise(ex, isOptional = false) {
    const exercise = getExerciseForUI(ex.exerciseId);
    const exerciseKey = `${isOptional ? 'bonus_' : ''}${currentWorkoutDay}_${ex.exerciseId}`;
    const season = getCoachSeason();
    const guide = isOptional ? null : coach.getLiftGuide(ex.exerciseId, ex, season);
    const lastSessionSets = season.latestByExercise.get(ex.exerciseId)?.sets;
    const progressionTarget = guide?.target;
    if (progressionTarget) {
        activeProgressionTargets[exerciseKey] = progressionTarget;
    }

    // Initialize set count from workout plan if not already set
    if (!currentSetCounts[exerciseKey]) {
        currentSetCounts[exerciseKey] = ex.sets;
    }

    const numSets = currentSetCounts[exerciseKey];
    const { volumeLbs } = exerciseMetrics(exerciseKey);
    let workingIndex = 0;
    const setsHtml = Array.from({ length: numSets }, (_, i) => {
        const savedData = currentExerciseData[exerciseKey]?.[i] || {};
        const prevSet = lastSessionSets?.[i];
        const isWarmup = savedData.isWarmup ?? (!isOptional && numSets > 1 && i === 0);
        const targetReps = isWarmup ? null : guide?.reps[workingIndex++];

        return generateSetHTML({
            key: exerciseKey,
            exerciseId: ex.exerciseId,
            setIdx: i,
            reps: savedData.reps,
            weight: savedData.weight,
            isWarmup,
            isEdit: false,
            isOptional,
            prevReps: prevSet ? prevSet.reps : null,
            prevWeight: (prevSet && prevSet.weight > 0) ? Math.round(kgToLbs(prevSet.weight) * 10) / 10 : null,
            targetReps: targetReps ?? progressionTarget?.repRange.label ?? ex.reps,
            targetWeight: guide?.targetLbs,
            hasProgressionTarget: !!progressionTarget
        });
    }).join('');

    return generateExerciseHTML(exercise, exerciseKey, setsHtml, {
        isEdit: false,
        isOptional,
        volumeLbs,
        guideHtml: guide ? coach.renderLiftGuide(guide) : '',
        hasProgressionTarget: !!progressionTarget,
        isDone: !!completedExerciseState[exerciseKey],
        isPR: !!exercisePrResults[exerciseKey]?.isPR
    });
}

function getExtraCreditExercises(workout) {
    if (!workout.exercises.length) return [];
    const plannedIds = new Set(workout.exercises.map(ex => ex.exerciseId));
    return [...new Set(extraCreditExerciseIds)]
        .filter(id => getExercise(id)?.name && !plannedIds.has(id))
        .map(exerciseId => ({ exerciseId, sets: 2, reps: EXTRA_CREDIT_PICKS[exerciseId]?.reps, isOptional: true }));
}

function resetExtraCredit() {
    extraCreditExerciseIds = [];
    document.getElementById('extraCredit').open = false;
    document.getElementById('extraCreditLibrary').open = false;
    document.getElementById('extraCreditSearch').value = '';
}

function renderExtraCredit(workout = getCurrentWorkout()) {
    const panel = document.getElementById('extraCredit');
    panel.hidden = !workout.exercises.length;
    if (panel.hidden) return;

    document.getElementById('extraCreditExercises').innerHTML = getExtraCreditExercises(workout)
        .map(ex => renderWorkoutExercise(ex, true)).join('');
    const unavailableIds = new Set([...workout.exercises.map(ex => ex.exerciseId), ...extraCreditExerciseIds]);
    const picks = Object.entries(EXTRA_CREDIT_PICKS).filter(([id]) => getExercise(id)?.name && !unavailableIds.has(id));
    document.getElementById('extraCreditPicks').innerHTML = picks.map(([id, pick]) => `
        <div class="extra-credit-pick">
            <span><span class="exercise-name">${escapeHtml(getExercise(id).name)}</span><small class="text-muted-xs">${escapeHtml(pick.purpose)}</small></span>
            <button type="button" class="btn btn-secondary btn-small" data-extra-credit-add="${id}"
                aria-label="Add ${escapeAttr(getExercise(id).name)}">Add</button>
        </div>`).join('');
    renderExtraCreditLibrary();
}

function renderExtraCreditLibrary() {
    if (!document.getElementById('extraCreditLibrary').open) return;
    const query = document.getElementById('extraCreditSearch').value.trim().toLowerCase();
    const workout = getCurrentWorkout();
    const unavailableIds = new Set([...workout.exercises.map(ex => ex.exerciseId), ...extraCreditExerciseIds]);
    const matches = searchAvailableExercises(query, unavailableIds);
    document.getElementById('extraCreditOptions').innerHTML = matches.length ? matches.map(({ id, data: exercise }) => `
        <button type="button" class="btn btn-secondary edit-exercise-option" data-extra-credit-add="${escapeAttr(id)}">+ ${escapeHtml(exercise.name)}</button>
    `).join('') : '<p class="text-muted-xs">No matching exercises available to add.</p>';
}

function addExtraCreditExercise(id) {
    const workout = getCurrentWorkout();
    if (isSaving || !workout.exercises.length || !getExercise(id)?.name ||
        extraCreditExerciseIds.includes(id) || workout.exercises.some(ex => ex.exerciseId === id)) return;
    extraCreditExerciseIds.push(id);
    renderExtraCredit(workout);
    saveWorkoutProgress();
    document.getElementById(`exercise-bonus_${currentWorkoutDay}_${id}`)?.querySelector('[data-type="reps"]')?.focus();
}

function removeExtraCreditExercise(id) {
    if (isSaving || !getExtraCreditExercises(getCurrentWorkout()).some(ex => ex.exerciseId === id)) return;
    extraCreditExerciseIds = extraCreditExerciseIds.filter(exerciseId => exerciseId !== id);
    const key = `bonus_${currentWorkoutDay}_${id}`;
    delete currentExerciseData[key];
    delete currentSetCounts[key];
    saveWorkoutProgress();
    renderExtraCredit();
    document.getElementById('extraCreditSummary').focus();
}

/**
 * Show validation error (non-intrusive, auto-dismisses)
 */
function showInputError(input, error) {
    input.style.borderBottomColor = 'var(--accent-primary)';

    let errorEl = input.parentElement.querySelector('.input-error');
    if (!errorEl) {
        errorEl = document.createElement('div');
        errorEl.className = 'input-error';
        input.parentElement.appendChild(errorEl);
    }
    errorEl.textContent = error;

    setTimeout(() => {
        input.style.borderBottomColor = '';
        if (errorEl) errorEl.remove();
    }, 3000);
}

function updateExerciseData(input) {
    const mode = input.dataset.mode;
    const key = input.dataset.exercise, idx = parseInt(input.dataset.set), type = input.dataset.type;

    // Validate input
    const validation = validateWorkoutInput(type, input.value);

    if (!validation.isValid) {
        showInputError(input, validation.error);
        input.value = validation.sanitizedValue; // Use sanitized value
    }

    if (mode === 'manual') {
        if (!manualLogData[key]) manualLogData[key] = {};
        if (!manualLogData[key][idx]) manualLogData[key][idx] = { isWarmup: false };
        manualLogData[key][idx][type] = validation.sanitizedValue;
        return;
    }

    // Initialize structures
    if (!currentExerciseData[key]) currentExerciseData[key] = {};
    if (!currentExerciseData[key][idx]) currentExerciseData[key][idx] = { isWarmup: idx === 0 && currentSetCounts[key] > 1 && input.dataset.optional !== 'true' };

    // Save sanitized value
    currentExerciseData[key][idx][type] = validation.sanitizedValue;

    saveWorkoutProgress();
    const { volumeLbs, workingSets } = exerciseMetrics(key);
    const volume = document.getElementById(`exercise-volume-${key}`);
    if (volume) volume.textContent = `VOLUME: ${formatLiftVolumeLbs(volumeLbs)} lbs`;
    checkExerciseCompletion(key, workingSets);
}

function toggleWarmup(btn) {
    const { mode, exercise: key, set: idx } = btn.dataset;
    const rows = mode === 'manual' ? manualLogData : currentExerciseData;
    const on = btn.classList.toggle('active');
    btn.setAttribute('aria-pressed', String(on));
    rows[key] ??= {};
    rows[key][idx] ??= {};
    rows[key][idx].isWarmup = on;
    if (mode === 'manual') return;

    saveWorkoutProgress();
    const target = activeProgressionTargets[key];
    if (!key.startsWith('bonus_')) {
        const ex = getCurrentWorkout().exercises.find(e => key === currentWorkoutDay + '_' + e.exerciseId);
        const guide = ex && coach.getLiftGuide(ex.exerciseId, ex, getCoachSeason());
        const card = document.getElementById('exercise-' + key);
        let work = 0;
        card.querySelectorAll('.set-input-group').forEach(row => {
            const warm = row.querySelector('.warmup-btn').classList.contains('active');
            const hint = !warm && guide?.reps[work++];
            row.querySelector('[data-type="reps"]').placeholder = hint || target?.repRange.label || ex?.reps || '–';
        });
        const weight = btn.parentElement.querySelector('[data-type="weight"]');
        if (weight.dataset.work) weight.placeholder = on ? weight.dataset.warmup : weight.dataset.work;
    }
    checkExerciseCompletion(key);
}

function addSet(exerciseKey) {
    // Older drafts may have inherited a quoted count from an imported plan.
    currentSetCounts[exerciseKey] = (Number(currentSetCounts[exerciseKey]) || 3) + 1;
    saveWorkoutProgress();
    renderExercises();
}

function removeSet(exerciseKey) {
    const currentCount = currentSetCounts[exerciseKey] || 3;
    if (currentCount > 1) {
        currentSetCounts[exerciseKey] = currentCount - 1;
        // Remove data for the last set
        const lastSetIndex = currentCount - 1;
        if (currentExerciseData[exerciseKey] && currentExerciseData[exerciseKey][lastSetIndex]) {
            delete currentExerciseData[exerciseKey][lastSetIndex];
        }
        saveWorkoutProgress();
        renderExercises();
    }
}

const PR_TOAST_DURATION_MS = 3000;
const PR_TOAST_SWIPE_DISTANCE_PX = 50;
const PR_TOAST_SWIPE_VELOCITY_PX_MS = -0.35;
let prToastTimer = null;
let prToastSwipe = null;

function clearPrToastTimer() {
    if (!prToastTimer) return;
    window.clearTimeout(prToastTimer);
    prToastTimer = null;
}

function dismissPrToast() {
    const toast = document.getElementById('prToast');
    clearPrToastTimer();
    prToastSwipe = null;
    if (!toast) return;
    toast.classList.remove('dragging', 'active');
    toast.style.setProperty('--pr-toast-drag-y', '0px');
}

function schedulePrToastDismiss() {
    clearPrToastTimer();
    prToastTimer = window.setTimeout(dismissPrToast, PR_TOAST_DURATION_MS);
}

function setupPrToastSwipe() {
    const toast = document.getElementById('prToast');
    if (!toast) return;

    toast.addEventListener('pointerdown', event => {
        if (!toast.classList.contains('active') || event.button !== 0) return;
        clearPrToastTimer();
        prToastSwipe = {
            pointerId: event.pointerId,
            startY: event.clientY,
            startedAt: performance.now()
        };
        toast.classList.add('dragging');
        toast.setPointerCapture(event.pointerId);
    });

    toast.addEventListener('pointermove', event => {
        if (!prToastSwipe || event.pointerId !== prToastSwipe.pointerId) return;
        const dragY = Math.min(0, event.clientY - prToastSwipe.startY);
        toast.style.setProperty('--pr-toast-drag-y', `${dragY}px`);
        if (dragY < 0) event.preventDefault();
    });

    const finishSwipe = (event, wasCancelled = false) => {
        if (!prToastSwipe || event.pointerId !== prToastSwipe.pointerId) return;
        const dragY = Math.min(0, event.clientY - prToastSwipe.startY);
        const elapsedMs = Math.max(1, performance.now() - prToastSwipe.startedAt);
        const velocity = dragY / elapsedMs;
        const shouldDismiss = !wasCancelled && (
            dragY <= -PR_TOAST_SWIPE_DISTANCE_PX
            || (dragY <= -15 && velocity <= PR_TOAST_SWIPE_VELOCITY_PX_MS)
        );

        if (toast.hasPointerCapture(event.pointerId)) {
            toast.releasePointerCapture(event.pointerId);
        }
        toast.classList.remove('dragging');
        prToastSwipe = null;

        if (shouldDismiss) {
            dismissPrToast();
            return;
        }

        toast.style.setProperty('--pr-toast-drag-y', '0px');
        schedulePrToastDismiss();
    };

    toast.addEventListener('pointerup', event => finishSwipe(event));
    toast.addEventListener('pointercancel', event => finishSwipe(event, true));
}

setupPrToastSwipe();

function showPrToast(result) {
    const toast = document.getElementById('prToast');
    if (!toast || !result?.current) return;
    const kicker = document.getElementById('prToastKicker');
    const status = document.getElementById('prToastStatus');
    const currentLabel = document.getElementById('prToastCurrentLabel');
    const currentValue = document.getElementById('prToastCurrentValue');
    const previousValue = document.getElementById('prToastPreviousValue');
    const note = document.getElementById('prToastNote');

    if (result.mode === 'repsOnly') {
        kicker.textContent = 'PR!';
        status.textContent = result.matchedPR
            ? 'Matched season best'
            : result.previousBest
                ? 'New season best'
                : 'First season record';
        currentLabel.textContent = 'Max Reps';
        currentValue.textContent = `${result.current.reps} reps`;
        previousValue.textContent = result.previousBest
            ? `${result.previousBest.reps} reps`
            : 'None';
        note.textContent = result.matchedPR
            ? 'Matching the season high counts. Team over-celebration.'
            : 'Highest reps completed in one working set.';
    } else {
        const current = result.current;
        kicker.textContent = 'NEW PR!';
        status.textContent = current.usedFallback
            ? 'Estimated · Epley fallback'
            : 'Estimated 1 rep max';
        currentLabel.textContent = 'Est. 1RM';
        currentValue.textContent = formatWeightLbs(current.estimatedMaxKg);
        previousValue.textContent = result.previousBest
            ? formatWeightLbs(result.previousBest.estimatedMaxKg)
            : 'None';
        const sourceSet = `${current.reps} rep${current.reps === 1 ? '' : 's'} at ${formatWeightLbs(current.weightKg)}`;
        const fallbackNote = current.usedFallback
            ? ' Epley estimate is not lift-validated.'
            : '';
        note.textContent = `Projected from ${sourceSet}.${fallbackNote}`;
    }

    clearPrToastTimer();
    prToastSwipe = null;
    toast.classList.remove('dragging');
    toast.style.setProperty('--pr-toast-drag-y', '0px');
    toast.classList.remove('active');
    void toast.offsetWidth;
    toast.classList.add('active');
    schedulePrToastDismiss();
}

function applyExerciseDoneVisualState(exerciseKey) {
    const exerciseEl = document.getElementById(`exercise-${exerciseKey}`);
    if (!exerciseEl) return;
    const isDone = !!completedExerciseState[exerciseKey];
    const isPR = !!exercisePrResults[exerciseKey]?.isPR;
    exerciseEl.classList.toggle('exercise-done', isDone);
    exerciseEl.classList.toggle('exercise-pr', isDone && isPR);
    exerciseEl.querySelectorAll('.set-input, .warmup-btn, .btn-add-set-style, .btn-remove-set-style').forEach(control => {
        control.disabled = isDone;
    });
    const doneButton = exerciseEl.querySelector('[data-action="toggle-exercise-done"]');
    if (doneButton) {
        doneButton.textContent = isDone ? 'EDIT' : 'DONE';
        doneButton.classList.toggle('is-edit', isDone);
    }
}

function toggleExerciseDone(exerciseKey, exerciseId) {
    if (completedExerciseState[exerciseKey]) {
        delete completedExerciseState[exerciseKey];
        delete exercisePrResults[exerciseKey];
        applyExerciseDoneVisualState(exerciseKey);
        saveWorkoutProgress();
        return;
    }

    if (!activeSeason?.startDate) {
        showNotification('START A SEASON', 'Choose a season start date before finishing a lift.');
        openSeasonModal();
        return;
    }

    if (!recordHistoryReady) {
        showNotification('PR DATA UNAVAILABLE', 'Workout history could not be loaded, so this lift cannot be checked safely yet.');
        return;
    }
    if (!recordTracker) {
        showNotification('PR CHECK UNAVAILABLE', 'The PR calculator did not load. Refresh the app before finishing this lift.');
        return;
    }

    const workingSets = collectCurrentExerciseWorkingSets(exerciseKey)
        .filter(set => set.reps > 0)
        .map(set => ({ ...set, weight: Number.isFinite(set.weight) ? set.weight : 0 }));
    if (workingSets.length === 0) {
        showNotification('MISSING DATA', 'Enter reps for at least one working set before tapping Done.');
        return;
    }

    const result = recordTracker.evaluateExercise(exerciseId, workingSets);
    completedExerciseState[exerciseKey] = true;
    exercisePrResults[exerciseKey] = result;
    applyExerciseDoneVisualState(exerciseKey);
    saveWorkoutProgress();

    if (result.isPR) {
        const exerciseEl = document.getElementById(`exercise-${exerciseKey}`);
        exerciseEl.classList.remove('pr-celebrating');
        void exerciseEl.offsetWidth;
        exerciseEl.classList.add('pr-celebrating');
        window.setTimeout(() => exerciseEl?.classList.remove('pr-celebrating'), 1500);
        showPrToast(result);
    }
}

function collectCurrentExerciseWorkingSets(key) {
    return exerciseMetrics(key).workingSets;
}

function checkExerciseCompletion(key, workingSets = collectCurrentExerciseWorkingSets(key)) {
    const el = document.getElementById(`exercise-${key}`);
    if (!el) return;

    const target = activeProgressionTargets[key];
    const coachBtn = document.getElementById(`coach-btn-${key}`);
    if (!target) {
        el.classList.remove('completed');
        if (coachBtn) coachBtn.classList.remove('achieved');
        return;
    }

    const evaluation = coach.evaluateProgressionSets(workingSets, target);
    const targetHit = evaluation.planComplete;

    el.classList.toggle('completed', targetHit);
    if (coachBtn) {
        coachBtn.classList.toggle('achieved', evaluation.progressEarned);
        coachBtn.setAttribute('aria-label', `Coach for ${getExerciseForUI(target.exerciseId)?.name || target.exerciseId}`);
    }
    const status = document.getElementById(`coach-status-${key}`);
    if (status) {
        const label = evaluation.progressEarned ? (target.usesEstimatedMax ? 'New estimated strength best' : 'Increase earned for next session')
            : evaluation.planComplete ? 'Session target met'
            : evaluation.loggedSets > 0 ? `${evaluation.loggedSets} of ${evaluation.requiredSets} valid working sets. ${evaluation.statusLabel}.` : '';
        if (status.textContent !== label) status.textContent = label;
        status.hidden = !label;
        status.dataset.status = evaluation.progressEarned ? 'increase' : evaluation.planComplete ? 'complete' : 'incomplete';
    }
}

function getExerciseSetsFromLog(log, exerciseId) {
    return (log?.exercises || [])
        .filter(exercise => exercise.id === exerciseId)
        .flatMap(exercise => exercise.sets || []);
}

function buildPrRecapSeries(exerciseId, exerciseData, mode, currentLog) {
    const seasonLogs = getSeasonWorkoutLogs()
        .filter(log => !compareLogIds(log.id, currentLog.id))
        .reverse()
        .concat(currentLog);

    return seasonLogs.map(log => {
        const sets = getExerciseSetsFromLog(log, exerciseId);
        if (mode === 'repsOnly') {
            const workingReps = sets
                .filter(set => !set.isWarmup)
                .map(set => parseInt(set.reps, 10))
                .filter(reps => Number.isFinite(reps) && reps > 0);
            if (workingReps.length === 0) return null;
            return { date: log.date, value: Math.max(...workingReps) };
        }

        const estimate = window.WorkoutStrength?.getBestEstimatedOneRepMax(exerciseData, sets);
        return estimate
            ? { date: log.date, value: estimate.estimatedMaxKg }
            : null;
    }).filter(Boolean);
}

function buildWorkoutPrRecap(log) {
    if (!recordHistoryReady || !recordTracker || !window.WorkoutStrength) return [];

    return (log.exercises || []).map(exerciseLog => {
        const result = recordTracker.evaluateExercise(exerciseLog.id, exerciseLog.sets);
        if (!result.isPR) return null;

        const exerciseData = getExercise(exerciseLog.id) || { name: exerciseLog.name };
        return {
            exerciseName: exerciseData.name || exerciseLog.name || exerciseLog.id,
            result,
            series: buildPrRecapSeries(exerciseLog.id, exerciseData, result.mode, log)
        };
    }).filter(Boolean);
}

function renderWorkoutPrRecap(log, recapItems) {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const next = getWorkoutData(WorkoutDate.getScheduleDayIndex(trainingPlanData, tomorrow));
    const season = getCoachSeason();
    const pending = window.workoutOffline?.isPending(log.id);
    document.getElementById('recapSaved').textContent = pending ? 'Saved on device · Pending sync' : 'Workout saved';
    document.getElementById('sessionRecap').innerHTML = sessionRecap(log, getSeasonWorkoutLogs(),
        'Tomorrow · ' + next.name, id => {
            const plan = log.plannedExercises?.find(ex => ex.exerciseId === id);
            return plan ? coach.getLiftGuide(id, plan, season).today : '';
        }, exercisesData, window.WorkoutStrength);

    const content = document.getElementById('prRecapContent');
    const subtitle = document.getElementById('prRecapSubtitle');
    const footnote = document.getElementById('prRecapFootnote');
    const usesFallback = recapItems.some(item => item.result.current?.usedFallback);

    subtitle.textContent = recapItems.length
        ? `${log.workoutName} · ${recapItems.length} season PR${recapItems.length === 1 ? '' : 's'}` : log.workoutName;
    content.innerHTML = recapItems.map((item, itemIndex) => {
        const { result } = item;
        const current = result.current;
        const isRepOnly = result.mode === 'repsOnly';
        const recordLabels = isRepOnly
            ? `${result.matchedPR ? 'MATCHED REP PR' : 'REP PR'} · ${current.reps} reps`
            : 'ESTIMATED 1RM PR';

        let summaryValue;
        let summaryDetail;

        if (isRepOnly) {
            summaryValue = `${current.reps} REPS`;
            summaryDetail = 'Highest reps completed in one working set.';
        } else {
            summaryValue = `${formatWeightLbs(current.estimatedMaxKg)}${current.usedFallback ? '**' : ''}`;
            summaryDetail = `Projected from ${current.reps} rep${current.reps === 1 ? '' : 's'} at ${formatWeightLbs(current.weightKg)}.`;
        }

        const priorPoint = item.series.length > 1 ? item.series[item.series.length - 2] : null;
        const deltaValue = priorPoint
            ? isRepOnly
                ? `${current.reps - priorPoint.value >= 0 ? '+' : ''}${Math.round(current.reps - priorPoint.value)} reps`
                : `${kgToLbs(current.estimatedMaxKg - priorPoint.value) >= 0 ? '+' : ''}${Math.round(kgToLbs(current.estimatedMaxKg - priorPoint.value))} lb`
            : 'Baseline';
        const deltaClass = priorPoint ? '' : ' baseline';
        const chart = buildPrRecapChart(item.series, isRepOnly, `item-${itemIndex}`);

        return `
            <article class="pr-recap-card">
                <div class="pr-recap-card-head">
                    <div>
                        <div class="pr-recap-exercise">${escapeHtml(item.exerciseName)}</div>
                        <div class="pr-recap-records">${recordLabels}</div>
                    </div>
                    <div class="pr-recap-badge">PR</div>
                </div>
                <div class="pr-recap-summary">
                    <div class="pr-recap-summary-main">
                        <div class="pr-recap-summary-label">${isRepOnly ? 'Max Reps' : 'Estimated 1 Rep Max'}</div>
                        <div class="pr-recap-summary-value">${escapeHtml(summaryValue)}</div>
                        <div class="pr-recap-summary-detail">${escapeHtml(summaryDetail)}</div>
                    </div>
                    <div class="pr-recap-delta${deltaClass}">${escapeHtml(deltaValue)}</div>
                </div>
                ${chart}
            </article>`;
    }).join('');

    footnote.classList.toggle('no-display', !usesFallback);
    openModal('prRecapModal');
}

async function completeWorkout() {
    if (isSaving) return null;
    const workout = getCurrentWorkout();
    if (workout.exercises.length === 0) { showNotification('REST DAY', 'Today is a rest day!'); return null; }

    const { logExercises, hasEmptySets } = buildWorkoutPayload(
        [...workout.exercises, ...getExtraCreditExercises(workout)],
        currentWorkoutDay, currentExerciseData, currentSetCounts, getExerciseForUI
    );

    if (logExercises.length === 0) { showNotification('MISSING DATA', 'Please enter reps for at least one set!'); return null; }

    if (hasEmptySets) {
        pendingWorkoutData = { exercises: logExercises, isEdit: false };
        openModal('zeroRepsModal');
        return null;
    }

    return saveWorkoutData(logExercises);
}

async function saveWorkoutData(exercises) {
    if (isSaving) return null;
    isSaving = true;
    const card = document.getElementById('workoutCard');
    card.inert = true;
    const btn = document.getElementById('completeWorkoutBtn');
    if (btn) btn.disabled = true;
    try {
        const workout = getCurrentWorkout();
        const submittedKey = getWorkoutProgressDayKey();
        const submittedDraft = getStoredDraft(submittedKey);
        const logId = generateLogId();
        const log = { id: logId, date: new Date().toISOString(), workoutDay: currentWorkoutDay, workoutName: workout.name, exercises, weightUnit: 'kg', seasonId: activeSeason?.id || null };
        Object.assign(log, sessionLogFields(workout));
        if (/^[a-zA-Z0-9_-]{8,100}$/.test(log.sessionId || '')) log.id = `session-${log.sessionId}`;
        // Compare with the pre-save season history. After a successful upsert,
        // this workout becomes part of its own historical comparison set.
        const prRecap = buildWorkoutPrRecap(log);

        const success = await saveWorkoutLog(log, false);

        if (success) {
            const pending = window.workoutOffline?.isPending(log.id);
            showButtonSuccess(btn, pending ? 'SAVED ON DEVICE' : 'WORKOUT SAVED!', 2000, null, false);
            clearWorkoutProgress(submittedKey, submittedDraft);
            if (getWorkoutProgressDayKey() === submittedKey) {
                // Replace the submitted inputs before re-enabling interaction.
                if (resumedDraft) setTodaysWorkout();
                else updateWorkoutDisplay(true);
            }
            refreshUI(['logs', 'stats']);
            renderWorkoutPrRecap(log, prRecap);
        } else {
            if (btn) btn.disabled = false;
            showNotification('SAVE ERROR', 'Your workout is still open. Check your connection and device storage, then try again.');
        }
        return success ? log : null;
    } finally {
        card.inert = false;
        isSaving = false;
        // Re-enable so another workout can be logged this session; the guard only
        // needs the button disabled during the in-flight save.
        if (btn) btn.disabled = false;
    }
}

function closeZeroRepsModal() {
    closeModal('zeroRepsModal');
    pendingWorkoutData = null;
}

async function confirmCompleteWorkout() {
    if (!pendingWorkoutData) return;
    const { exercises, isEdit, isManual } = pendingWorkoutData;
    // After dropping zero-rep sets there may be nothing left to save.
    if (!exercises || exercises.length === 0) {
        closeZeroRepsModal();
        showNotification('MISSING DATA', 'Enter reps for at least one set before saving.');
        return;
    }
    closeZeroRepsModal();
    if (isEdit) {
        await finalizeEditedWorkoutSave(exercises);
    } else if (isManual) {
        await finalizeManualLogSave(exercises);
    } else {
        await saveWorkoutData(exercises);
    }
}

function renderRecentLogs() {
    const container = document.getElementById('recentLogs');
    const recent = getSeasonWorkoutLogs().slice(0, CONFIG.RECENT_LOGS_LIMIT);
    if (recent.length === 0) {
        container.innerHTML = emptyStateHtml('📋', 'No workouts logged yet');
        return;
    }
    container.innerHTML = recent.map(log => generateLogEntryHTML(log)).join('');
}

function exportSingleLog(id) { const log = findSeasonLog(id); if (log) exportSingleWorkout(log); }

function loadWorkoutForEditing(logId, addExercise = false) {
    const log = findSeasonLog(logId);
    if (!log) return;
    // Store a deep copy to avoid direct mutation until saved
    editingLogData = JSON.parse(JSON.stringify(log));
    // Populate Modal UI
    document.getElementById('editModalTitle').textContent = `EDIT ${log.workoutName.toUpperCase()}`;
    const date = new Date(log.date);
    document.getElementById('editModalSubtitle').textContent = formatDateFull(date);
    document.getElementById('editWorkoutDate').max = WorkoutDate.toInputValue(new Date().toISOString());
    document.getElementById('editWorkoutDate').value = WorkoutDate.toInputValue(log.date);
    document.getElementById('editExerciseSearch').value = '';
    document.getElementById('editAddExercisePanel').open = addExercise;
    document.getElementById('editExercisePickerStatus').textContent = '';
    renderEditExercises();
    // Close the viewer first so focus is moved into the editor last.
    closeModal('exerciseModal');
    openModal('editModal');
    if (addExercise) document.getElementById('editExerciseSearch').focus();
}

function renderEditExercises() {
    const container = document.getElementById('editExerciseList');
    if (!editingLogData) return;

    container.innerHTML = editingLogData.exercises.map((ex, exIdx) => {
        const exercise = getExerciseForUI(ex.id) || { id: ex.id, name: ex.name, muscles: [] };

        const setsHtml = ex.sets.map((set, setIdx) => {
            return generateSetHTML({
                setIdx: setIdx,
                reps: set.reps,
                weight: set.weight,
                isWarmup: set.isWarmup,
                isEdit: true,
                exIdx: exIdx
            });
        }).join('');

        return generateExerciseHTML(exercise, null, setsHtml, { isEdit: true, exIdx: exIdx });
    }).join('');
    renderEditExercisePicker();
}

function renderEditExercisePicker() {
    const container = document.getElementById('editExerciseOptions');
    if (!editingLogData) {
        container.innerHTML = '';
        return;
    }
    const query = document.getElementById('editExerciseSearch').value.trim().toLowerCase();
    const addedIds = new Set(editingLogData.exercises.map(ex => ex.id || ex.exerciseId));
    const matches = searchAvailableExercises(query, addedIds);
    container.innerHTML = matches.length ? matches.map(({ id, data: exercise }) => `
        <button type="button" class="btn btn-secondary edit-exercise-option"
            onclick="addExerciseToEdit('${escapeInlineJsString(id)}')">+ ${escapeHtml(exercise.name)}</button>
    `).join('') : '<p class="text-muted-xs">No matching exercises available to add.</p>';
}

function addExerciseToEdit(id) {
    if (!editingLogData) return;
    const exercise = getExercise(id);
    if (!exercise?.name || editingLogData.exercises.some(ex => (ex.id || ex.exerciseId) === id)) return;
    editingLogData.exercises.push({
        id, name: exercise.name,
        sets: [{ weight: 0, reps: 0, isWarmup: false, note: '' }]
    });
    document.getElementById('editExerciseSearch').value = '';
    document.getElementById('editAddExercisePanel').open = false;
    renderEditExercises();
    document.getElementById('editExercisePickerStatus').textContent = `${exercise.name} added. Enter its sets and save edits.`;
    const exIdx = editingLogData.exercises.length - 1;
    document.getElementById('editExerciseList').querySelector(`[data-ex-idx="${exIdx}"][data-type="reps"]`)?.focus();
}

function addEditSet(exIdx) {
    if (!editingLogData) return;
    const ex = editingLogData.exercises[exIdx];
    // Add a new set with default values, mimicking the last set's weight if possible
    const lastSet = ex.sets[ex.sets.length - 1] || { weight: 0, reps: 0 };
    ex.sets.push({
        weight: lastSet.weight,
        reps: lastSet.reps,
        isWarmup: false,
        note: ''
    });
    renderEditExercises();
}

function removeEditSet(exIdx) {
    if (!editingLogData) return;
    const ex = editingLogData.exercises[exIdx];
    if (ex.sets.length > 1) {
        ex.sets.pop();
        renderEditExercises();
    }
}

function updateEditExerciseData(exIdx, setIdx, type, value) {
    if (!editingLogData) return;

    // Validate input
    const validation = validateWorkoutInput(type, value);

    // Note: In edit mode, we don't have direct access to the input element here
    // The validation happens, but error display would need to be handled in the HTML generator
    // For now, we'll just use the sanitized value

    const set = editingLogData.exercises[exIdx].sets[setIdx];
    if (type === 'reps') {
        set.reps = validation.sanitizedValue ? parseInt(validation.sanitizedValue) : 0;
    } else if (type === 'weight') {
        // Convert back to kg for storage
        let weight = validation.sanitizedValue ? parseFloat(validation.sanitizedValue) : 0;
        if (weight > 0) weight = lbsToKg(weight);
        set.weight = weight;
    }
}

function toggleEditWarmup(exIdx, setIdx, btn) {
    if (!editingLogData) return;
    btn.classList.toggle('active');
    const on = btn.classList.contains('active');
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    editingLogData.exercises[exIdx].sets[setIdx].isWarmup = on;
}

function removeExerciseFromEdit(exIdx) {
    if (!editingLogData) return;
    if (editingLogData.exercises.length <= 1) {
        showNotification('CANNOT REMOVE', 'A workout must have at least one exercise.');
        return;
    }
    editingLogData.exercises.splice(exIdx, 1);
    renderEditExercises();
}

async function saveEditedWorkout() {
    if (!editingLogData || isSaving) return;
    const dateInput = document.getElementById('editWorkoutDate');
    dateInput.max = WorkoutDate.toInputValue(new Date().toISOString());
    if (!dateInput.reportValidity()) return;
    try {
        editingLogData.date = WorkoutDate.assertNotFuture(WorkoutDate.fromInputValue(dateInput.value, editingLogData.date));
    } catch (error) {
        showNotification('INVALID DATE', error.message);
        return;
    }
    const { cleanedExercises, hasZeroReps } = validateAndCleanWorkout(editingLogData.exercises);
    if (cleanedExercises.length === 0) {
        showNotification('MISSING DATA', 'Enter reps for at least one set, or delete the workout instead.');
        return;
    }
    if (hasZeroReps) {
        pendingWorkoutData = { exercises: cleanedExercises, isEdit: true };
        openModal('zeroRepsModal');
        return;
    }
    await finalizeEditedWorkoutSave(cleanedExercises);
}

async function finalizeEditedWorkoutSave(cleanedExercises) {
    if (isSaving || !editingLogData) return;
    const editSession = editingLogData;
    // The visible rows still index the unfiltered draft, including blank sets.
    const submittedRows = JSON.stringify(editSession.exercises);
    const savedLog = JSON.parse(JSON.stringify({ ...editSession, exercises: cleanedExercises }));
    isSaving = true;
    const saveBtn = document.getElementById('saveEditsBtn');
    if (saveBtn) saveBtn.disabled = true;
    try {
        // Save to Firebase - Use the original log ID and data structure
        const success = await saveToFirebase(savedLog, { requireExisting: true });

        if (success) {
            recordHistoryLogs = withSeasonLog(recordHistoryLogs, savedLog, activeSeason?.startDate);
            // Keep any newer draft edits, while advancing its loaded server version.
            if (editingLogData === editSession) {
                editSession.revision = savedLog.revision;
                editSession.updatedAt = savedLog.updatedAt;
            }
            refreshUI();
            // Success animation for save button
            const btn = document.getElementById('saveEditsBtn');
            const isUnchangedDraft = () => editingLogData === editSession
                && JSON.stringify(editSession.exercises) === submittedRows
                && editSession.revision === savedLog.revision
                && document.getElementById('editWorkoutDate').value === WorkoutDate.toInputValue(savedLog.date);
            if (btn && isUnchangedDraft()) {
                showButtonSuccess(btn, 'EDITS SAVED!', 2000, () => {
                    if (isUnchangedDraft()) closeEditModal();
                });
            } else {
                showNotification('SUCCESS', '✏️ Workout updated and synced!');
                if (isUnchangedDraft()) closeEditModal();
            }
        } else {
            if (saveBtn) saveBtn.disabled = false;
            showNotification('ERROR', '❌ Error saving changes. Please try again.');
        }
    } catch (error) {
        console.error('FAILED TO FINALIZE EDIT:', error);
        if (saveBtn) saveBtn.disabled = false;
        showNotification('ERROR', '❌ Error saving changes. Please try again.');
    } finally {
        isSaving = false;
        // Re-enable so a later edit isn't blocked by a leftover disabled state.
        if (saveBtn) saveBtn.disabled = false;
    }
}

function closeEditModal() {
    editingLogData = null;
    closeModal('editModal');
    document.getElementById('editExerciseList').innerHTML = '';
    document.getElementById('editExerciseOptions').innerHTML = '';
    document.getElementById('editExerciseSearch').value = '';
    document.getElementById('editExercisePickerStatus').textContent = '';
    document.getElementById('editAddExercisePanel').open = false;
}
// Delete Set Feature
let selectedSetForDeletion = null;
function flattenRecentSets() {
    const flatSets = [];
    // Look at the first N workouts or fewer if history is shorter
    const recentLogs = getSeasonWorkoutLogs().slice(0, CONFIG.SET_DELETION_LOG_SLICE);
    for (const log of recentLogs) {
        let workoutHasSets = false;
        for (let exIdx = 0; exIdx < log.exercises.length; exIdx++) {
            const exercise = log.exercises[exIdx];
            const exerciseData = getExercise(exercise.id);
            const exerciseName = exerciseData ? exerciseData.name : (exercise.name || 'Unknown Exercise');
            const sets = exercise.sets || [];
            if (sets.length > 0) workoutHasSets = true;
            for (let setIdx = 0; setIdx < sets.length; setIdx++) {
                const set = sets[setIdx];
                flatSets.push({
                    workoutId: log.id,
                    workoutDate: log.date,
                    exerciseIndex: exIdx,
                    exerciseId: exercise.id,
                    exerciseName: exerciseName,
                    setIndex: setIdx,
                    weight: set.weight || 0, // stored in kg
                    reps: set.reps || 0,
                    isWarmup: set.isWarmup || false,
                    isEmptyWorkout: false
                });
            }
        }
        // If no sets were found in any exercise of this workout, add a placeholder
        if (!workoutHasSets) {
            flatSets.push({
                workoutId: log.id,
                workoutDate: log.date,
                exerciseIndex: 0,
                exerciseId: 'empty',
                exerciseName: '(Empty Workout)',
                setIndex: 0,
                weight: 0,
                reps: 0,
                isWarmup: false,
                isEmptyWorkout: true
            });
        }
    }
    // Sort globally: Date DESC, Exercise Index DESC, Set Index DESC
    // This puts the absolute newest sets (from the end of the session) at the top
    return flatSets.sort((a, b) => {
        if (b.workoutDate !== a.workoutDate) return new Date(b.workoutDate) - new Date(a.workoutDate);
        if (b.exerciseIndex !== a.exerciseIndex) return b.exerciseIndex - a.exerciseIndex;
        return b.setIndex - a.setIndex;
    }).slice(0, CONFIG.MAX_RECENT_SETS); // Show up to N recent sets
}

function openDeleteSetModal() {
    selectedSetForDeletion = null;
    renderDeleteSetList();
    openModal('deleteSetModal');
}

function closeDeleteSetModal() {
    selectedSetForDeletion = null;
    closeModal('deleteSetModal');
}

function renderDeleteSetList() {
    const container = document.getElementById('deleteSetList');
    const sets = flattenRecentSets();
    if (sets.length === 0) {
        container.innerHTML = emptyStateHtml('📋', 'No sets found');
        return;
    }
    let html = `
    <table class="set-table">
            <thead>
                <tr>
                    <th>Date</th>
                    <th>Exercise</th>
                    <th>Weight</th>
                    <th>Reps</th>
                    <th>Type</th>
                    <th>Action</th>
                </tr>
            </thead>
            <tbody>`;
    sets.forEach((set, idx) => {
        const date = new Date(set.workoutDate);
        const dateStr = formatDate(date, DateFormats.SHORT);
        const weightLbs = displayWeight(set.weight);
        const typeLabel = set.isWarmup ? 'Warmup' : 'Working';
        const typeColor = set.isWarmup ? 'var(--warning)' : 'var(--accent-secondary)';
        const isSelected = selectedSetForDeletion &&
            compareLogIds(selectedSetForDeletion.workoutId, set.workoutId) &&
            selectedSetForDeletion.exerciseIndex === set.exerciseIndex &&
            selectedSetForDeletion.setIndex === set.setIndex;
        const emptyClass = set.isEmptyWorkout ? 'row-empty' : '';
        if (isSelected) {
            html += `
                <tr class="selected row-relative row-h-50 ${emptyClass}" id="deleteRow_${idx}">
                    <td colspan="6" style="padding: 0; position: relative;">
                        <div class="delete-overlay" id="overlay_${idx}" onclick="event.stopPropagation()">
                            <button class="delete-set-btn" id="deleteBtn_${idx}" onclick="event.stopPropagation(); confirmDeleteSet(${idx})">DELETE</button>
                            <button class="cancel-set-btn" onclick="event.stopPropagation(); cancelSetDeletion()">CANCEL</button>
                        </div>
                    </td>
                </tr>`;
        } else {
            html += `
                <tr class="row-relative ${emptyClass}"
                    id="deleteRow_${idx}"
                    onclick="selectSetForDeletion(${idx})">
                    <td>${escapeHtml(dateStr)}</td>
                    <td class="${set.isEmptyWorkout ? 'text-muted italic' : ''}">
                        <strong>${escapeHtml(set.exerciseName)}</strong>
                    </td>
                    <td>${set.isEmptyWorkout ? '<span class="text-muted">(Empty)</span>' : `${weightLbs} lbs`}</td>
                    <td>${set.isEmptyWorkout ? '<span class="text-muted">(Empty)</span>' : escapeHtml(set.reps)}</td>
                    <td style="color: ${set.isEmptyWorkout ? 'var(--text-muted)' : typeColor};">
                        ${set.isEmptyWorkout ? 'System Log' : escapeHtml(typeLabel)}
                    </td>
                    <td></td>
                </tr>`;
        }
    });
    html += `</tbody></table>`;
    container.innerHTML = html;
}

function selectSetForDeletion(idx) {
    if (isDeletingSet) return;
    const sets = flattenRecentSets();
    const clickedSet = sets[idx];
    // If clicking the same row, deselect it
    if (selectedSetForDeletion &&
        compareLogIds(selectedSetForDeletion.workoutId, clickedSet.workoutId) &&
        selectedSetForDeletion.exerciseIndex === clickedSet.exerciseIndex &&
        selectedSetForDeletion.setIndex === clickedSet.setIndex) {
        selectedSetForDeletion = null;
    } else {
        selectedSetForDeletion = clickedSet;
    }
    renderDeleteSetList();
}

function cancelSetDeletion() {
    selectedSetForDeletion = null;
    renderDeleteSetList();
}

function confirmDeleteSet(idx) {
    const btn = document.getElementById(`deleteBtn_${idx}`);
    const overlay = document.getElementById(`overlay_${idx}`);
    if (!btn) return;
    if (btn.textContent === 'DELETE') {
        btn.textContent = 'Sure?';
        btn.style.background = '#661414';
        btn.style.color = '#c62828';
        btn.style.border = '2px solid #c62828';
        btn.style.fontWeight = 'bold';
        if (overlay) {
            overlay.style.background = 'rgba(198, 40, 40, 0.7)';
        }
    } else if (btn.textContent === 'Sure?') {
        executeDeleteSet(idx);
    }
}
let isDeletingSet = false;
async function executeDeleteSet(idx) {
    if (isDeletingSet || !selectedSetForDeletion) return;
    isDeletingSet = true;
    const { workoutId, exerciseIndex, setIndex, isEmptyWorkout } = selectedSetForDeletion;
    try {
        const sourceWorkout = findSeasonLog(workoutId);
        if (!sourceWorkout) {
            showNotification('ERROR', '❌ Workout not found');
            return;
        }
        let remainingWorkout = null;
        if (isEmptyWorkout) {
            const deleted = await deleteFromFirebase(sourceWorkout);
            if (!deleted) throw new Error('Firebase delete failed.');
        } else {
            const workout = JSON.parse(JSON.stringify(sourceWorkout));
            workout.exercises[exerciseIndex].sets.splice(setIndex, 1);
            if (workout.exercises[exerciseIndex].sets.length === 0) {
                workout.exercises.splice(exerciseIndex, 1);
            }
            if (workout.exercises.length === 0) {
                const deleted = await deleteFromFirebase(sourceWorkout);
                if (!deleted) throw new Error('Firebase delete failed.');
            } else {
                const saved = await saveToFirebase(workout, { requireExisting: true });
                if (!saved) throw new Error('Firebase save failed.');
                remainingWorkout = workout;
            }
        }
        recordHistoryLogs = remainingWorkout
            ? withSeasonLog(recordHistoryLogs, remainingWorkout, activeSeason?.startDate)
            : withoutSeasonLog(recordHistoryLogs, workoutId);
        // Rebuild row indices immediately after the persisted list changes.
        selectedSetForDeletion = null;
        renderDeleteSetList();
        refreshUI();
    } catch (error) {
        console.error('FAILED TO DELETE SET:', error);
        // Nothing was changed and the row was never altered — leave the selection
        // intact so the user can retry.
        showNotification('ERROR', '❌ Error deleting set. Please try again.');
    } finally {
        isDeletingSet = false;
    }
}

function viewLogDetail(id) {
    const log = findSeasonLog(id);
    if (!log) return;
    const date = new Date(log.date);
    let html = `<p class="text-muted m-b-16">${formatDateFull(date)}</p>`;
    log.exercises.forEach(ex => {
        const exerciseId = ex.id || ex.exerciseId;
        let volumeLbs = 0;
        const setsHtml = ex.sets.map((set, i) => {
            const weightLbs = displayWeight(set.weight);
            const reps = parseInt(set.reps) || 0;
            volumeLbs += (reps * weightLbs);
            return `
                <div class="stat-pill text-sm" style="border-left: 2px solid ${set.isWarmup ? 'var(--warning)' : 'var(--accent-primary)'};">
                    <div class="text-xs text-muted">${set.isWarmup ? 'WARM' : 'SET ' + (i + 1)}</div>
                    <div>${escapeHtml(weightLbs)}lbs × ${escapeHtml(set.reps)} reps</div>
                </div>`;
        }).join('');

        html += `
            <div class="m-b-16">
                <h4 class="exercise-name cursor-pointer" onclick="showInstructions('${escapeInlineJsString(exerciseId)}')">${escapeHtml(ex.name)}</h4>
                <div class="grid-4">${setsHtml}</div>
                <div class="exercise-volume">VOLUME: ${formatLiftVolumeLbs(volumeLbs)} lbs</div>
            </div>`;
    });
    document.getElementById('modalExerciseName').textContent = log.workoutName;
    const info = [log.durationSeconds != null && formatClock(log.durationSeconds),
        log.effort && 'Effort ' + Number(log.effort) + '/10', log.notes].filter(Boolean);
    document.getElementById('modalExerciseDetails').innerHTML =
        (info.length ? `<p class="session-note">${escapeHtml(info.join(' · '))}</p>` : '') + html;
    // Store the log ID for the Edit button and show it
    const modal = document.getElementById('exerciseModal');
    modal.dataset.logId = id;
    const editBtn = modal.querySelector('.btn-primary');
    if (editBtn) editBtn.style.display = '';
    document.getElementById('addExerciseToLogBtn').style.display = '';
    openModal('exerciseModal');
}

function showInstructions(exerciseId) {
    const exercise = getExerciseForUI(exerciseId);
    if (exercise) {
        document.getElementById('instructionsModalTitle').textContent = exercise.name.toUpperCase();
        document.getElementById('instructionsModalContent').textContent = exercise.instructions || "No instructions given";
        openModal('instructionsModal');
    }
}

function getCurrentCoachTarget(exerciseKey) {
    const id = activeProgressionTargets[exerciseKey]?.exerciseId;
    if (!id) return null;
    const planned = getCurrentWorkout().exercises.find(ex => ex.exerciseId === id);
    return planned ? coach.buildCoachRecommendation(id, planned, getCoachSeason()) : null;
}

function showTrainingPlanModal(exerciseKey) {
    const target = getCurrentCoachTarget(exerciseKey);
    if (!target) return;
    const exercise = getExerciseForUI(target.exerciseId);
    const baseline = target.baselineSession;
    const current = target.recentSession;
    const weightLabel = kg => kg === 0 && target.coachConfig.allowZeroWeight ? 'Bodyweight' : target.guideSettings?.step ? coach.formatGuideWeight(kg) : formatWeightLbs(kg);
    const hasWeight = Number.isFinite(target.targetWeightKg);
    const prescription = target.action === 'setup' ? 'Set a rep range'
        : hasWeight ? weightLabel(target.targetWeightKg) : 'Choose a starting weight';
    const sets = target.requiredWorkingSets;
    const nextStep = weightLabel(target.stepKg);
    const currentSets = current?.workingSets || [];
    const evidence = currentSets.length ? `
        <table class="coach-evidence">
            <caption class="coach-caption">Working sets from ${escapeHtml(formatDate(current.log.date, DateFormats.LONG))}</caption>
            <thead><tr><th scope="col">Set</th><th scope="col">Weight</th><th scope="col">Reps</th></tr></thead>
            <tbody>${currentSets.map((set, index) => {
                const weight = set.weight === null || set.weight === '' ? NaN : Number(set.weight);
                const reps = Number(set.reps);
                return `<tr><th scope="row">${index + 1}</th><td>${Number.isFinite(weight) ? escapeHtml(weightLabel(weight)) : 'Missing'}</td><td>${Number.isInteger(reps) && reps > 0 ? reps : 'Missing'}</td></tr>`;
            }).join('')}</tbody>
        </table>` : '<p class="coach-caption">No working sets for this lift in the active season. Your first logged session gives the coach a starting point.</p>';
    const earlierSessions = target.recentSessions.filter(session => session !== current).map(session => `
        <div class="coach-history-row"><strong>${escapeHtml(formatDate(session.log.date, DateFormats.SHORT))}</strong>
            <span class="coach-caption">${escapeHtml(session.workingSets.map(set => `${set.weight !== null && set.weight !== '' && Number.isFinite(Number(set.weight)) ? weightLabel(Number(set.weight)) : 'Missing weight'} × ${set.reps || 'Missing'} reps`).join(' · '))}</span>
        </div>`).join('');
    const recentSummary = current
        ? `Last attempt: ${formatDate(current.log.date, DateFormats.SHORT)} · ${currentSets.length} working set${currentSets.length === 1 ? '' : 's'} logged`
        : 'No working sets logged this season.';
    const goalKg = baseline && coach.getPlanGoalIncreaseKg(target.planExercise) > 0
        ? coach.getPlanTargetWeightKg(target.planExercise, baseline.representativeWeightKg) : null;
    const currentWeight = current?.representativeWeightKg;
    const chartSessions = coach.getRecentProgressionSessions(target);
    const chartBaseline = baseline || chartSessions[chartSessions.length - 1];
    const chart = chartBaseline && chartSessions.some(session => session.representativeWeightKg > 0) ? coach.buildTrainingPlanChart(chartSessions, chartBaseline,
        coach.getPlanWeeklyTargetIncreaseKg(target.planExercise), goalKg !== null ? coach.getPlanGoalIncreaseKg(target.planExercise) : 0) : '';
    const liveSets = collectCurrentExerciseWorkingSets(exerciseKey);
    const liveEvaluation = coach.evaluateProgressionSets(liveSets, target);
    const hasLiveSets = coach.getWorkingSets(liveSets).length > 0;
    const setChart = coach.buildCoachSetChart(hasLiveSets ? liveSets : currentSets, target);
    const liveStatus = liveEvaluation.loggedSets > 0 ? `
        <div class="coach-live-status" data-status="${liveEvaluation.progressEarned ? 'increase' : 'complete'}">
            <strong>This workout: ${escapeHtml(liveEvaluation.progressEarned ? liveEvaluation.statusLabel : liveEvaluation.planComplete ? 'Session target met' : liveEvaluation.statusLabel)}.</strong>
            <span class="coach-caption">${liveEvaluation.loggedSets} valid working set${liveEvaluation.loggedSets === 1 ? '' : 's'} entered, ${sets} required.
            ${liveEvaluation.progressEarned ? 'Increase earned for your next session.' : ''}</span></div>` : '';
    const shownSets = coach.getWorkingSets(hasLiveSets ? liveSets : currentSets);
    const shownWeight = target.usesEstimatedMax || hasLiveSets ? target.targetWeightKg : currentWeight;
    const milestoneEvaluation = target.usesEstimatedMax && !hasLiveSets
        ? target.lastEvaluation : coach.evaluateProgressionSets(shownSets, { ...target, targetWeightKg: shownWeight });
    const growthSets = milestoneEvaluation.growthSets;
    const meterSets = target.usesEstimatedMax ? milestoneEvaluation.loggedSets : growthSets;
    const standardComplete = target.usesEstimatedMax ? milestoneEvaluation.complete : milestoneEvaluation.planComplete;
    const progressionComplete = target.usesEstimatedMax ? milestoneEvaluation.progressEarned : milestoneEvaluation.rangeProgressEarned;
    const milestoneWeight = Number.isFinite(shownWeight) ? weightLabel(shownWeight) : prescription;
    const canAddLoad = target.targetWeightKg > 0 && target.stepKg > 0;
    const nextEstimateWeight = target.usesEstimatedMax && milestoneEvaluation.bestEstimate
        ? coach.getNextLoadKg(Math.max(target.referenceEstimatedMaxKg, milestoneEvaluation.bestEstimate.estimatedMaxKg), target, shownSets) : null;
    const nextWeight = target.usesEstimatedMax
        ? weightLabel(nextEstimateWeight ?? target.targetWeightKg)
        : canAddLoad ? weightLabel((Number.isFinite(shownWeight) ? shownWeight : target.targetWeightKg) + target.stepKg) : null;
    const loadGain = baseline && Number.isFinite(currentWeight) ? currentWeight - baseline.representativeWeightKg : null;
    const loadGainLabel = Number.isFinite(loadGain) ? `${loadGain > 0 ? '+' : loadGain < 0 ? '−' : ''}${displayWeight(Math.abs(loadGain))} lbs` : null;
    const startAction = target.action === 'setup'
        ? '<a class="coach-primary-link" href="training-plan-editor.html">Edit rep range</a>'
        : target.action === 'baseline' ? '<button class="coach-primary-link" onclick="closeModal(\'trainingPlanModal\')">Log starting sets</button>' : '';
    document.getElementById('trainingPlanModalTitle').textContent = 'COACH';
    document.getElementById('trainingPlanModalContent').innerHTML = `
        <div class="training-coach-shell">
            <div class="coach-lift-heading"><h4 class="coach-heading">${escapeHtml(exercise?.name || target.exerciseId)}</h4>${target.recentSessions.length ? `<span class="coach-caption">${escapeHtml(target.confidence.detail)}</span>` : ''}</div>
            <section class="coach-section coach-prescription" data-action="${escapeHtml(target.action)}" aria-label="Workout recommendation">
                <div class="coach-action"><span class="coach-action-symbol" aria-hidden="true">${target.action === 'increase' ? '↗' : target.action === 'reduce' ? '↘' : '→'}</span>${escapeHtml(target.actionLabel)}</div>
                <div class="coach-weight${hasWeight ? '' : ' coach-instruction'}">${escapeHtml(prescription)}</div>
                ${target.repRange.min ? `<div class="coach-target-tiles" role="group" aria-label="${sets} working set${sets === 1 ? '' : 's'} × ${escapeHtml(target.repRange.label)} reps"><div><strong>${sets}</strong><span>Working sets</span></div><div><strong>${escapeHtml(target.repRange.label)}</strong><span>Reps per set</span></div></div>` : ''}
                ${target.reason === `Keep the same weight and build toward ${target.requiredWorkingSets} consecutive growth sets of ${target.repRange.max}+ reps.` ? '' : `<p class="coach-reason">${escapeHtml(target.reason)}</p>`}
                ${liveStatus}${startAction}
            </section>
            ${setChart ? `<section class="coach-section coach-performance" aria-label="Working set performance">
                <div class="coach-performance-heading"><div><h5 class="coach-section-title">${hasLiveSets ? 'This workout' : current ? 'Last workout' : 'Your set targets'}</h5></div><div class="coach-completion-meter" data-complete="${progressionComplete}"><div class="coach-completion-ring" style="--completion:${Math.min(meterSets / sets, 1) * 100}%" role="img" aria-label="${meterSets} of ${sets} ${target.usesEstimatedMax ? 'working sets' : 'consecutive growth sets'}"><span>${meterSets}<small>/${sets}</small></span></div><span>${target.usesEstimatedMax ? progressionComplete ? 'Estimated max improved' : 'Working sets logged' : `Growth ${growthSets === 1 ? 'set' : 'sets'}${progressionComplete ? ' complete' : ''}`}</span></div></div>
                <p class="coach-caption">${hasLiveSets ? 'Working sets entered so far.' : escapeHtml(recentSummary)}</p>
                ${setChart}
                <div class="coach-next-step"><span class="coach-kicker">${canAddLoad ? 'The path to your next increase' : 'Your session milestones'}</span><div class="coach-step-rail">
                    <div data-step="1" data-state="${standardComplete ? 'complete' : 'active'}" aria-label="Working sets: ${standardComplete ? 'complete' : 'in progress'}"><span class="coach-step-dot" aria-hidden="true">${standardComplete ? '' : '1'}</span><strong>${target.usesEstimatedMax ? 'Working sets' : hasWeight ? escapeHtml(milestoneWeight) : 'Find your weight'}</strong><span>${sets} full working sets</span></div>
                    <div data-step="2" data-state="${progressionComplete ? 'complete' : standardComplete ? 'active' : 'pending'}" aria-label="Progression reps: ${progressionComplete ? 'complete' : 'in progress'}"><span class="coach-step-dot" aria-hidden="true">${progressionComplete ? '' : '2'}</span><strong>${target.usesEstimatedMax ? 'Beat your estimated max' : `${target.repRange.max}+ reps`}</strong><span>${target.usesEstimatedMax ? 'Across your working sets' : `On ${sets} consecutive growth sets`}</span></div>
                    <div data-step="3" data-state="${progressionComplete ? canAddLoad ? 'active' : 'complete' : 'pending'}" ${progressionComplete && canAddLoad ? 'aria-current="step"' : ''}><span class="coach-step-dot" aria-hidden="true">${progressionComplete && !canAddLoad ? '' : '3'}</span><strong>${nextWeight ? escapeHtml(nextWeight) : hasWeight ? 'Build reps' : 'Baseline set'}</strong><span>${canAddLoad ? progressionComplete ? 'Next session' : 'Next session, once earned' : hasWeight ? 'Keep the full rep range' : 'Then follow your coach'}</span></div>
                </div></div>
            </section>` : ''}
            ${chart ? `<section class="coach-section" aria-label="Recent working weight trend">
                <h5 class="coach-section-title">Working weight trend</h5>
                <p class="coach-caption">Last 14 days · ${target.usesEstimatedMax ? 'weight for the upper rep target from each session’s best estimated max' : 'lightest valid working weight per session'} · lb</p>
                ${chart}
                <p class="coach-chart-note">The weight axis is zoomed to show changes.${goalKg !== null ? ' The dashed season reference gives context; completed sets determine your next weight.' : ''}</p>
            </section>` : ''}
            <div>
                <p class="coach-caption">${escapeHtml(recentSummary)}</p>
                ${current ? `<p class="coach-caption">${escapeHtml(target.confidence.detail)} Active season only.</p>
                <details class="coach-disclosure"><summary>View logged sets</summary>${evidence}${earlierSessions}</details>` : ''}
            </div>
            ${target.repRange.min ? `<details class="coach-disclosure"><summary>Session and progression rules</summary>
                <div class="coach-rules">
                    <div><div class="coach-rule-label">Session target</div><div class="coach-rule-value">${sets} working set${sets === 1 ? '' : 's'} with ${escapeHtml(target.repRange.min)}+ reps on every set${hasWeight ? ' at this weight' : ''}.</div></div>
                    <div><div class="coach-rule-label">${target.targetWeightKg > 0 ? 'Earn the next increase' : 'Build reps'}</div><div class="coach-rule-value">${target.usesEstimatedMax ? `Finish ${sets} working sets and exceed your best season estimated max. The strongest set counts even when weights vary.` : `${escapeHtml(target.repRange.max)}+ reps on every working set.`}${!target.usesEstimatedMax && target.targetWeightKg > 0 ? ` Then add ${escapeHtml(nextStep)} next session.` : target.usesEstimatedMax ? ' The next weight is recalculated from your new estimated max.' : target.targetWeightKg === 0 ? ' Added load needs a weighted progression plan.' : ' Log a full starting session first.'}</div></div>
                </div>
                <p>Warmups do not count. The first planned row starts as a warmup.</p>
            </details>` : ''}
            ${baseline ? `<section class="coach-section coach-season-card" aria-label="Season working weight progress">
                <div class="coach-season-heading"><div><span class="coach-kicker">The bigger picture</span><h5 class="coach-section-title">Season progress</h5></div>${loadGainLabel ? `<div class="coach-load-gain"><strong>${escapeHtml(loadGainLabel)}</strong><span>Working weight change</span></div>` : ''}</div>
                <dl class="coach-season-facts">
                    <div><dt>Starting weight</dt><dd>${escapeHtml(weightLabel(baseline.representativeWeightKg))}</dd></div>
                    <div><dt>Last working weight</dt><dd>${Number.isFinite(currentWeight) ? escapeHtml(weightLabel(currentWeight)) : 'No data'}</dd></div>
                    <div><dt>Season goal</dt><dd>${goalKg !== null ? escapeHtml(weightLabel(goalKg)) : 'Not set'}</dd></div>
                </dl>
                <p class="coach-caption">The season goal is a reference. Your next workout follows completed working sets.</p>
                <a class="coach-season-link" href="progression.html">Explore your season <span aria-hidden="true">↗</span></a>
            </section>` : ''}
            <details class="coach-disclosure coach-method"><summary>How this recommendation works</summary>
                <p>The coach uses the highest estimated one-rep max across this lift's working sets in the active season, with the same formula and actual reps as the PR modal. It converts that estimate to a weight for the upper end of your rep range and rounds up to a whole pound.</p>
                <p>A full session with a working set above your best season estimated max earns progression. Different weights and reps across sets are supported. Lifts without strength estimates use rep-range completion instead.</p>
                <p>Choose an available equipment setting for the calculated weight. Warmups and invalid entries are excluded. Estimates use the actual rep count and each lift’s configured formula, just like PRs.</p>
            </details>
        </div>`;
    openModal('trainingPlanModal');
}

function showExerciseHistory(exerciseId) {
    const exerciseName = getExerciseForUI(exerciseId).name;
    const mostRecentExercise = getCoachSeason().latestByExercise.get(exerciseId);
    const modal = document.getElementById('historyModal');
    const title = document.getElementById('historyModalTitle');
    const content = document.getElementById('historyModalContent');
    title.textContent = exerciseName.toUpperCase() + ' HISTORY';
    if (!mostRecentExercise) {
        content.innerHTML = emptyStateHtml('📊', 'No history found for this exercise');
    } else {
        const dateStr = formatDateFull(new Date(mostRecentExercise.date));
        let html = `<p class="history-date">Most recent: <strong>${dateStr}</strong></p>`;
        html += `<div class="m-t-12">`;
        let totalVolumeLbs = 0;
        mostRecentExercise.sets.forEach((set, i) => {
            const weightLbs = displayWeight(set.weight);
            const reps = parseInt(set.reps) || 0;
            totalVolumeLbs += (reps * weightLbs);
            const warmupClass = set.isWarmup ? 'warmup' : '';
            const label = set.isWarmup ? 'WARM' : `SET ${i + 1} `;
            html += `<div class="history-set ${warmupClass}">
                <span>${escapeHtml(label)}</span>
                <span><strong>${escapeHtml(weightLbs)} lbs</strong> × ${escapeHtml(set.reps)} reps</span>
            </div>`;
        });
        html += `</div>`;
        html += `<div class="exercise-volume">VOLUME: ${formatLiftVolumeLbs(totalVolumeLbs)} lbs</div>`;
        content.innerHTML = html;
    }
    openModal('historyModal');
}

function updateStats() {
    const todaysWorkout = getWorkoutData(WorkoutDate.getScheduleDayIndex(trainingPlanData));
    const season = getCoachSeason();
    const snapshot = coach.getSeasonSnapshot({
        season,
        plannedExercises: todaysWorkout?.exercises || [],
        prWindowDays: 14,
        activityWindowDays: 7
    });
    document.getElementById('seasonTitle').textContent = activeSeason?.name || 'CURRENT SEASON';
    document.getElementById('seasonWeek').textContent = `Week ${snapshot.week} · Started ${formatDate(snapshot.seasonStart, DateFormats.SHORT)}`;
    document.getElementById('weeklyPrCount').textContent = snapshot.prCount;

    const activityCard = document.getElementById('weeklyActivityCard');
    activityCard.classList.toggle('active', snapshot.activeRecently);
    document.getElementById('weeklyActivityValue').textContent = snapshot.activeRecently ? 'ACTIVE' : 'INACTIVE';
    document.getElementById('weeklyActivityDetail').textContent = snapshot.activeRecently
        ? `A workout was logged within the last seven days.`
        : 'Log any workout to activate the streak.';

    const opportunity = snapshot.workoutAdvice[0];
    // The weighted snapshot omits rep-only lifts. They still have a daily goal.
    const repLift = !opportunity && todaysWorkout?.exercises[0];
    document.getElementById('coachFocusValue').textContent = opportunity?.name ||
        (repLift ? getExerciseForUI(repLift.exerciseId).name : 'RECOVERY DAY');
    document.getElementById('coachFocusDetail').textContent = opportunity ? `${opportunity.actionLabel}. ${opportunity.reason}`
        : repLift ? coach.getLiftGuide(repLift.exerciseId, repLift, season).today : 'No lift is scheduled today.';
}

function renderPlanView() {
    const container = document.getElementById('planDays');
    const days = (trainingPlanData.schedule || []).map((_, idx) => getWorkoutData(idx));
    const sets = days.flatMap(day => day.exercises).reduce((sum, ex) => sum + Number(ex.sets), 0);
    document.getElementById('planTitle').textContent = trainingPlanData.name || 'Training plan';
    document.getElementById('planSummary').textContent = `${days.length} days · ${days.filter(d => d.exercises.length).length} workouts · ${sets} planned sets`;
    container.innerHTML = days.map((workout, idx) => {
        const isRest = workout.exercises.length === 0;
        const label = trainingPlanData.cycleLengthDays
            ? `Cycle Day ${idx + 1}`
            : `${dayNames[idx]}${isRest ? ' (Off)' : ''}`;
        return `
        <div class="plan-day" id="plan-${idx}">
            <button class="plan-day-header" aria-expanded="false" onclick="togglePlanDay('${idx}')">
                <div>
                    <div class="plan-day-title">${isRest ? 'REST DAY' : `DAY ${getWorkoutDayNumber(idx)} - ${escapeHtml(workout.name)}`}</div>
                    <div class="plan-day-subtitle">${escapeHtml(label)} • ${escapeHtml(workout.subtitle)}</div>
                </div>
                <span class="toggle-arrow">▾</span>
            </button>
            <div class="plan-day-exercises">
                ${isRest ? '<p class="text-muted m-t-12">Complete rest or light activity</p>' : workout.exercises.map(ex => {
            const exercise = getExerciseForUI(ex.exerciseId);
            return `
                    <div class="plan-exercise">
                        <div class="plan-exercise-row">
                            <button class="cursor-pointer text-bold exercise-name-col" onclick="showInstructions('${escapeInlineJsString(exercise.id)}')">${escapeHtml(exercise.name)}</button>
                            <span class="text-accent exercise-stats-col">${escapeHtml(ex.sets)} × ${escapeHtml(ex.reps)}</span>
                        </div>
                    </div>`;
        }).join('')}
            </div>
        </div>`;
    }).join('');
}

function togglePlanDay(day) {
    const panel = document.getElementById(`plan-${day}`);
    panel.querySelector('button').setAttribute('aria-expanded', String(panel.classList.toggle('expanded')));
}

let renderedLibrary;
function renderLibrary() {
    const index = getExerciseIndex();
    const term = document.getElementById('librarySearch').value.trim().toLowerCase();
    if (renderedLibrary?.catalog === exercisesData && renderedLibrary.filter === activeFilter) {
        if (renderedLibrary.term === term) return;
    } else {
        document.getElementById('muscleFilter').innerHTML = `
            <button aria-pressed="${!activeFilter}" class="filter-chip ${!activeFilter ? 'active' : ''}" onclick="filterLibrary(null)">All</button>
            ${index.categories.map(cat => `<button aria-pressed="${activeFilter === cat}" class="filter-chip ${activeFilter === cat ? 'active' : ''}" onclick="filterLibrary('${escapeInlineJsString(cat)}')">${escapeHtml(cat)}</button>`).join('')}`;
    }
    renderedLibrary = { catalog: exercisesData, filter: activeFilter, term };
    const filtered = index.entries.filter(row =>
        (!activeFilter || row.data.category === activeFilter) &&
        (row.name.includes(term) || row.muscles.some(muscle => muscle.includes(term)))
    );

    document.getElementById('libraryResults').textContent = filtered.length
        ? `${filtered.length} exercise${filtered.length === 1 ? '' : 's'}`
        : 'No matching exercises. Change your search or select All.';
    document.getElementById('libraryGrid').innerHTML = filtered.map(({ id, data: ex }) => `
        <button class="library-exercise" onclick="showExerciseInfo('${escapeInlineJsString(id)}')">
            <h4 class="library-exercise-name">${escapeHtml(ex.name)}</h4>
            <p class="library-exercise-muscles">${escapeHtml(ex.muscles.join(' • '))}</p>
            <span class="library-exercise-category">${escapeHtml(ex.category)}</span>
        </button>`).join('');
}

function filterLibrary(category) { activeFilter = category; renderLibrary(); }

function showExerciseInfo(id) {
    const ex = getExerciseForUI(id);
    if (!ex) return;
    document.getElementById('modalExerciseName').textContent = ex.name;
    document.getElementById('modalExerciseDetails').innerHTML = `<p><strong class="text-bold">Category:</strong> ${escapeHtml(ex.category)}</p><p><strong class="text-bold">Equipment:</strong> ${escapeHtml(ex.equipment)}</p><p><strong class="text-bold">Target:</strong> ${escapeHtml(ex.muscles.join(', '))}</p><div class="hr-muted"></div><p class="m-b-16 pre-wrap"><strong class="text-bold">Instructions:</strong><br>${escapeHtml(ex.instructions || "No instructions given")}</p><div class="hr-muted"></div><p class="text-sm text-muted"><strong class="text-bold">CSV Name:</strong> ${escapeHtml(getExportName(id))}</p><p class="text-sm text-muted"><strong class="text-bold">Multiplier:</strong> ${escapeHtml(getMultiplier(id))}</p>`;
    // Hide Edit button for library view
    const modal = document.getElementById('exerciseModal');
    modal.dataset.logId = '';
    const editBtn = modal.querySelector('.btn-primary');
    if (editBtn) editBtn.style.display = 'none';
    document.getElementById('addExerciseToLogBtn').style.display = 'none';
    openModal('exerciseModal');
}

function switchWorkout() {
    // Keep an unfinished workout selectable even if a plan edit removed it.
    unscheduledDrafts = getUnscheduledDrafts();
    const days = trainingPlanData.schedule.map((_, idx) => getWorkoutData(idx));
    const choices = [...days, ...unscheduledDrafts.map(draft => draft.workout)];
    document.getElementById('daySelector').innerHTML = choices.map((workout, idx) => {
        const draft = unscheduledDrafts[idx - days.length];
        const isRest = workout.exercises.length === 0;
        const saved = !draft && getStoredDraft(getScheduledDraftKey(idx));
        const label = draft || saved ? 'IN PROGRESS' : trainingPlanData.cycleLengthDays
            ? (isRest ? '' : `LIFT ${getWorkoutDayNumber(idx)}`)
            : `${dayNames[idx]} - ${isRest ? 'Rest' : `Day ${getWorkoutDayNumber(idx)}`}`;
        const isCurrent = draft ? resumedDraft?.key === draft.key : !resumedDraft && idx === currentWorkoutDay;
        return `
        <button class="day-selector-item ${isCurrent ? 'active' : ''}" onclick="selectWorkoutDay(${idx})">
            <div class="exercise-name text-lg">${escapeHtml(workout.name)}</div>
            ${label ? `<div class="text-muted-xs">${escapeHtml(label)}</div>` : ''}
        </button>`;
    }).join('');
    openModal('switchModal');
}

function selectWorkoutDay(day) {
    if (isSaving) return;
    if (session.startedAt && !session.pausedAt && (resumedDraft || day !== currentWorkoutDay)) {
        session.pausedAt = Date.now();
        saveWorkoutProgress();
    }
    resumedDraft = unscheduledDrafts[day - trainingPlanData.schedule.length] || null;
    currentWorkoutDay = resumedDraft?.day ?? day;
    updateWorkoutDisplay(true);
    updateStats();
    closeSwitchModal();
}

function closeSwitchModal() { closeModal('switchModal'); }

function toggleStatsDashboard() {
    const wrapper = document.getElementById('statsDashboardWrapper');
    const btn = document.getElementById('statsDashboardBtn');
    wrapper.classList.toggle('expanded');
    btn.classList.toggle('stats-active');
    btn.setAttribute('aria-expanded', String(wrapper.classList.contains('expanded')));
}

function setupTabs() {
    const tabs = Array.from(document.querySelectorAll('.nav-tab[data-tab]'));
    function showTab(tab) {
        for (const item of tabs) {
            item.classList.toggle('active', item === tab);
            if (item === tab) item.setAttribute('aria-current', 'page');
            else item.removeAttribute('aria-current');
            document.getElementById(`${item.dataset.tab}Tab`).style.display = item === tab ? 'block' : 'none';
        }
        if (tab.dataset.tab === 'library') renderLibrary();
        if (tab.dataset.tab === 'history') renderFullHistory();
        live.sync();
    }
    function followHash() {
        const name = window.location.hash.slice(1);
        showTab(tabs.find(tab => tab.dataset.tab === name) || tabs[0]);
    }
    for (const tab of tabs) {
        tab.addEventListener('click', () => {
            const name = tab.dataset.tab;
            if (name === 'workout' && tab.classList.contains('active')) {
                if (isSaving) return;
                updateCurrentDate();
                if (resumedDraft || currentWorkoutDay !== WorkoutDate.getScheduleDayIndex(trainingPlanData)) {
                    setTodaysWorkout();
                    updateStats();
                }
                document.getElementById('workoutCard').scrollIntoView();
                return;
            }
            if (window.location.hash !== `#${name}`) window.history.pushState(null, '', `#${name}`);
            showTab(tab);
            window.scrollTo(0, 0);
        });
    }
    window.addEventListener('hashchange', followHash);
    if (window.location.hash) followHash();
}

function renderFullHistory() {
    const container = document.getElementById('fullHistory');
    const subtitle = document.getElementById('historySubtitle');
    const seasonLogs = getSeasonWorkoutLogs();
    if (seasonLogs.length === 0) {
        container.innerHTML = emptyStateHtml('📋', 'No workouts logged in this season yet!');
        if (subtitle) subtitle.textContent = '';
        return;
    }
    if (subtitle) subtitle.textContent = `${seasonLogs.length} workout${seasonLogs.length === 1 ? '' : 's'} since ${formatDate(new Date(`${activeSeason.startDate}T00:00:00`), DateFormats.LONG)}`;

    const logsHtml = seasonLogs.map(log => generateLogEntryHTML(log, { full: true })).join('');

    container.innerHTML = `
        <div class="m-b-20 flex-wrap-gap">
            <button class="btn btn-export" onclick="exportToCSV()">EXPORT SEASON TO CSV</button>
            <button class="btn btn-secondary btn-delete" onclick="openDeleteSetModal()">DELETE SETS</button>
        </div>
        ${logsHtml}`;
}

// ============================================================================
// MANUAL LOG LOGIC
// ============================================================================
let selectedManualExerciseId = null;
let manualSetCount = 1;

function openManualLogModal() {
    if (document.getElementById('manualExerciseInputs').inert) return;
    selectedManualExerciseId = null;
    manualSetCount = 1;
    document.getElementById('manualExerciseSearch').value = '';
    document.getElementById('manualSearchResults').innerHTML = '';
    document.getElementById('manualExerciseInputs').classList.add('no-display');
    document.getElementById('submitManualLogBtn').disabled = true;
    openModal('manualLogModal');
}

function searchManualExercises() {
    const query = document.getElementById('manualExerciseSearch').value.toLowerCase().trim();
    const resultsContainer = document.getElementById('manualSearchResults');

    if (query.length < 2) {
        resultsContainer.innerHTML = '';
        return;
    }

    const matches = getExerciseIndex().entries
        .filter(row => row.name.includes(query))
        .slice(0, 10);

    if (matches.length === 0) {
        resultsContainer.innerHTML = '<p class="text-muted-xs">No exercises found.</p>';
        return;
    }

    resultsContainer.innerHTML = matches.map(({ id, data }) => `
        <div class="history-set" style="cursor: pointer; border-left: 3px solid var(--accent-secondary);" onclick="selectManualExercise('${escapeInlineJsString(id)}')">
            <div class="set-info">
                <span class="set-weight">${escapeHtml(data.name)}</span>
            </div>
        </div>
    `).join('');
}

function selectManualExercise(id) {
    selectedManualExerciseId = id;
    const exercise = exercisesData[id];
    document.getElementById('selectedManualExerciseName').textContent = exercise.name;
    document.getElementById('manualExerciseInputs').classList.remove('no-display');
    document.getElementById('manualSearchResults').innerHTML = '';
    document.getElementById('manualExerciseSearch').value = '';
    document.getElementById('submitManualLogBtn').disabled = false;

    manualSetCount = 1;
    manualLogData = {}; // Reset data for new manual exercise
    renderManualSets();
}

function renderManualSets() {
    const container = document.getElementById('manualSetsContainer');
    container.innerHTML = '';

    for (let i = 0; i < manualSetCount; i++) {
        const savedData = manualLogData[selectedManualExerciseId]?.[i] || {};
        const setHtml = generateSetHTML({
            key: selectedManualExerciseId,
            setIdx: i,
            reps: savedData.reps,
            weight: savedData.weight,
            isWarmup: savedData.isWarmup || false,
            isManual: true
        });

        const wrapper = document.createElement('div');
        wrapper.innerHTML = setHtml;
        container.appendChild(wrapper.firstElementChild);
    }
}

function addManualSet() {
    manualSetCount++;
    renderManualSets();
}

function removeManualSet() {
    if (manualSetCount > 1) {
        manualSetCount--;
        if (manualLogData[selectedManualExerciseId] && manualLogData[selectedManualExerciseId][manualSetCount]) {
            delete manualLogData[selectedManualExerciseId][manualSetCount];
        }
        renderManualSets();
    }
}

async function submitManualLog() {
    if (!selectedManualExerciseId) return;

    const exercises = [{
        id: selectedManualExerciseId,
        name: exercisesData[selectedManualExerciseId].name,
        sets: Array.from({ length: manualSetCount }, (_, i) => loggedSet(manualLogData[selectedManualExerciseId]?.[i]))
    }];

    const { cleanedExercises, hasZeroReps } = validateAndCleanWorkout(exercises);

    if (cleanedExercises.length === 0) {
        showNotification('MISSING DATA', 'Please enter reps for at least one set!');
        return;
    }

    if (hasZeroReps) {
        pendingWorkoutData = { exercises: cleanedExercises, isManual: true };
        openModal('zeroRepsModal');
        return;
    }

    await finalizeManualLogSave(cleanedExercises);
}

async function finalizeManualLogSave(exercises) {
    if (isSaving) return;
    const btn = document.getElementById('submitManualLogBtn');
    const inputs = document.getElementById('manualExerciseInputs');
    const search = document.getElementById('manualExerciseSearch');
    const results = document.getElementById('manualSearchResults');
    const lockInputs = locked => {
        inputs.inert = search.inert = results.inert = locked;
        btn.disabled = locked;
    };

    const logId = generateLogId();
    const log = {
        id: logId,
        date: new Date().toISOString(),
        workoutDay: -1, // Manual log
        workoutName: 'MANUAL ENTRY',
        exercises: exercises,
        weightUnit: 'kg',
        seasonId: activeSeason?.id || null
    };

    const prRecap = buildWorkoutPrRecap(log);
    isSaving = true;
    lockInputs(true);
    btn.textContent = 'SAVING...';

    let success = false;
    try {
        success = await saveWorkoutLog(log);
    } finally {
        isSaving = false;
        if (!success) {
            lockInputs(false);
            btn.textContent = 'SAVE LOG';
        }
    }

    if (success) {
        const pending = window.workoutOffline?.isPending(log.id);
        const label = pending ? 'SAVED ON DEVICE' : 'WORKOUT SAVED!';
        showButtonSuccess(btn, label, 1500, () => {
            closeModal('manualLogModal');
            btn.textContent = 'SAVE LOG';
            lockInputs(false);
            manualLogData = {};
            renderWorkoutPrRecap(log, prRecap);
        }, false);

        // Also trigger success state for the main "COMPLETE WORKOUT" button if it exists
        const mainBtn = document.getElementById('completeWorkoutBtn');
        showButtonSuccess(mainBtn, label, 2000, null, false);
    } else {
        showNotification('SAVE ERROR', 'Problem saving to Firebase.');
    }
}

// Public handlers referenced by the static markup and generated templates.
Object.assign(window, {
    openManualLogModal, openSeasonModal, toggleStatsDashboard, switchWorkout, completeWorkout,
    openDeleteSetModal, openForceSyncModal, exportToCSV, closeSwitchModal, loadWorkoutForEditing,
    closeModal, renderEditExercisePicker, saveEditedWorkout, closeEditModal, closeDeleteSetModal,
    confirmCompleteWorkout, closeZeroRepsModal, saveActiveSeasonStart, searchManualExercises,
    submitManualLog, addExerciseToEdit, confirmDeleteSet, cancelSetDeletion, selectSetForDeletion,
    showInstructions, togglePlanDay, filterLibrary, showExerciseInfo, selectWorkoutDay, selectManualExercise
});

window.workoutOffline = offlineControls(window, {
    snapshot() {
        let drafts;
        try { drafts = JSON.parse(localStorage.getItem(getProgressStorageKey())); } catch { drafts = null; }
        return { activeSeason, trainingPlan: trainingPlanData, progressionPlan: progressionPlanData,
            workouts: getSeasonWorkoutLogs(), drafts };
    },
    committed(log) {
        if (!findSeasonLog(log.id)) return;
        recordHistoryLogs = withSeasonLog(recordHistoryLogs, log, activeSeason?.startDate);
        refreshUI(['logs', 'stats']);
    },
    async reload() {
        if (!activeSeason || isSaving) return;
        const season = activeSeason;
        const current = recordHistoryLogs;
        const logs = await loadSeasonLogs(window, season.startDate);
        if (season !== activeSeason || isSaving || current !== recordHistoryLogs) return;
        recordHistoryLogs = logs;
        recordHistoryReady = true;
        refreshUI(document.activeElement?.matches('input, textarea') ? ['logs', 'stats'] : undefined);
    },
    status: updateSyncStatus,
    notify: showNotification
});

init();
