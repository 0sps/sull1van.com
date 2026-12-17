import { elapsedSeconds, formatClock, pauseClock, swapChoices } from './workout-session.js';
import { escapeHtml, escapeAttr } from './workout-logic.js';

const byId = id => document.getElementById(id);
const keyFor = (ctx, id) => ctx.day + '_' + id;
const done = (ctx, id) => !!ctx.completed[keyFor(ctx, id)];
const count = (ctx, ex) => Number(ctx.counts[keyFor(ctx, ex.exerciseId)] || ex.sets);
const checked = (ctx, id) => ctx.state.checked?.[id] || [];
const openSet = (ctx, ex) => {
    const checks = checked(ctx, ex.exerciseId);
    for (let i = 0; i < count(ctx, ex); i++) if (!checks.includes(i)) return i;
    return -1;
};

// In Focus a logged set can be copied to the next row. In the worksheet,
// offer to repeat the last working set only into a completely blank working row.
export function repeatTarget(ctx, ex) {
    const id = ex.exerciseId;
    if (done(ctx, id)) return -1;
    const rows = ctx.data[keyFor(ctx, id)];
    if (!rows) return -1;
    const focused = ctx.state.focused;
    let i = focused ? openSet(ctx, ex) : count(ctx, ex) - 1;
    if (!focused) {
        while (i > 0 && !(rows[i - 1]?.reps > 0)) i--;
        const fromWarmup = rows[i - 1]?.isWarmup ?? (i === 1);
        if (fromWarmup || rows[i]?.isWarmup) return -1;
    }
    if (i < 1 || !(rows[i - 1]?.reps > 0)) return -1;
    if (rows[i]?.reps || rows[i]?.weight || checked(ctx, id).includes(i)) return -1;
    return i;
}

// Direct entry and Focus mode share one draft, including added sets.
export function sessionOverview(ctx) {
    const lifts = ctx.workout.exercises;
    const pending = lifts.filter(ex => !done(ctx, ex.exerciseId));
    const selectable = ctx.state.focused ? lifts : pending;
    const active = selectable.find(ex => ex.exerciseId === ctx.state.active) || pending[0] || lifts[0];
    let total = 0, logged = 0;
    for (const ex of lifts) {
        const size = count(ctx, ex);
        total += size;
        logged += checked(ctx, ex.exerciseId).filter(i => i >= 0 && i < size).length;
    }
    return { active, pending, logged, total };
}

export function sessionView({ read, save, render, finishLift, notify, open, close, swap }) {
    let interval, lock, requesting = false, candidate, choices, controls, copy;

    function disclose(button, expanded) {
        byId(button.getAttribute('aria-controls')).hidden = !expanded;
        button.setAttribute('aria-expanded', String(expanded));
    }

    const name = (ctx, id) => ctx.catalog[id]?.name || id;
    const isVisible = () => !document.hidden && byId('workoutTab').style.display !== 'none';
    const keepAwake = () => {
        const { state } = read();
        return isVisible() && state.startedAt && !state.pausedAt && state.focused;
    };
    async function updateLock() {
        if (!keepAwake()) {
            if (lock) await lock.release().catch(() => {});
            lock = null;
        } else if (!requesting && !lock && navigator.wakeLock) {
            requesting = true;
            try {
                const acquired = await navigator.wakeLock.request('screen');
                acquired.addEventListener('release', () => { if (lock === acquired) lock = null; });
                if (keepAwake()) lock = acquired;
                else await acquired.release();
            } catch { /* Low power mode or browser policy can deny a screen lock. */ }
            finally { requesting = false; }
        }
    }

    function tick() {
        const { state } = read();
        byId('elapsed').textContent = formatClock(elapsedSeconds(state));
        const rest = Math.max(0, Math.ceil(((state.restUntil || 0) - (state.pausedAt || Date.now())) / 1000));
        byId('restPanel').hidden = !rest;
        byId('remaining').textContent = formatClock(rest);
    }

    function refreshClock() {
        clearInterval(interval);
        tick();
        const { state } = read();
        if (state.startedAt && !state.pausedAt && isVisible()) interval = setInterval(tick, 1000);
        updateLock();
    }

    function start(state) {
        if (!state.startedAt) {
            state.startedAt = Date.now();
            state.sessionId ||= crypto.randomUUID();
        }
        if (state.pausedAt) pauseClock(state);
    }

    function updateRepeat(ctx, ex) {
        copy ||= byId('repeatSet');
        const i = repeatTarget(ctx, ex);
        copy.hidden = i < 0;
        if (copy.hidden) return;
        const card = byId('exercise-' + keyFor(ctx, ex.exerciseId));
        if (!card.contains(copy)) card.querySelector('.exercise-volume').before(copy);
    }

    // Entering a different lift changes where Focus picks up, never the scroll position.
    function startEntry(key, hasValue) {
        const ctx = read();
        const { state } = ctx;
        if (!key || (!state.startedAt && !hasValue)) return;
        const lift = ctx.workout.exercises.find(ex => keyFor(ctx, ex.exerciseId) === key);
        if (state.startedAt && (!lift || lift.exerciseId === state.active)) {
            if (lift) updateRepeat(ctx, lift);
            return;
        }
        if (lift) state.active = lift.exerciseId;
        if (!state.startedAt) start(state);
        sync();
    }

    function revealLift(ctx, id) {
        const card = byId('exercise-' + keyFor(ctx, id));
        if (ctx.state.focused) window.scrollTo(0, 0);
        else card.scrollIntoView({ block: 'nearest' });
        // Announce the lift, without preselecting its instructions button.
        const heading = card.querySelector('h4.exercise-name');
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
    }

    // Looking ahead in the overview should neither start nor resume the timer.
    function select(ctx, id, focused) {
        const { state } = ctx;
        disclose(byId('toolsToggle'), false);
        if (focused) start(state);
        if (!focused && done(ctx, id)) {
            state.expanded ||= {};
            state.expanded[id] = true;
        } else state.active = id;
        state.focused = focused;
        if (state.startedAt) save();
        sync();
        revealLift(ctx, id);
    }

    function sync() {
        const ctx = read();
        const { workout, state, day } = ctx;
        const lifts = workout.exercises;
        const { active, pending, total, logged } = sessionOverview(ctx);
        const focused = !!(active && state.focused && isVisible());
        document.body.classList.toggle('in-session', focused);
        const onToday = byId('workoutTab').style.display !== 'none';
        byId('appHeader').classList.toggle('today', onToday);
        byId('sessionHead').hidden = !active || !onToday;
        byId('focusProgress').hidden = !focused;
        byId('allExercises').hidden = !focused;
        byId('sessionMode').hidden = focused || !pending.length;
        const pause = byId('pauseClock');
        pause.hidden = !active || !onToday || !state.startedAt;
        const action = state.pausedAt ? 'Resume' : 'Pause';
        pause.querySelector('span').textContent = action;
        pause.setAttribute('aria-label', action);
        // Retain the controls when rendering replaces the exercise cards.
        controls ||= byId('sessionBar');
        if (!controls.isConnected) byId('sessionDetails').before(controls);
        controls.hidden = !state.startedAt || !active;
        byId('sessionDetails').hidden = !active;
        byId('completeWorkoutBtn').hidden = !active;
        refreshClock();
        if (!active) return;
        const activeId = active.exerciseId;
        state.active = activeId;
        byId('progressText').textContent = `${logged}/${total} sets`;
        const meterValue = byId('sessionProgress');
        meterValue.max = total;
        meterValue.value = logged;
        meterValue.setAttribute('aria-valuetext', `${logged} of ${total} sets`);
        byId('restLength').value = state.restSeconds ?? 90;
        byId('sessionNotes').value = state.notes || '';
        byId('sessionEffort').value = state.effort || '';
        const index = lifts.indexOf(active);
        byId('liftPosition').textContent = `Exercise ${index + 1} of ${lifts.length}`;
        const next = nextPending(ctx, index);
        if (!pending.length) byId('restPanel').hidden = true;
        byId('upNext').hidden = !focused || !next;
        byId('upNext').textContent = next ? 'Next · ' + name(ctx, next.exerciseId) : '';
        const openIndex = openSet(ctx, active);
        updateRepeat(ctx, active);
        byId('undoSet').hidden = !state.lastSet || (state.lastSet.id === activeId && !done(ctx, activeId));
        byId('nextLift').hidden = !focused || !done(ctx, activeId) || !next;
        if (!pending.length) byId('sessionDetails').before(controls);
        byId('liftList').innerHTML = lifts.map(({ exerciseId: id }, i) =>
            `<div><button data-focus-lift="${escapeAttr(id)}" class="${id === activeId ? 'current' : ''}">${done(ctx, id) ? '✓' : i+1} · ${escapeHtml(name(ctx, id))}</button>
            <button data-move="-1" data-index="${i}" aria-label="Move ${escapeAttr(name(ctx, id))} up" ${!i ? 'disabled' : ''}>↑</button>
            <button data-move="1" data-index="${i}" aria-label="Move ${escapeAttr(name(ctx, id))} down" ${i === lifts.length-1 ? 'disabled' : ''}>↓</button></div>`).join('');
        for (const ex of lifts) {
            const id = ex.exerciseId;
            const card = byId('exercise-' + day + '_' + id);
            if (!card) continue;
            const finished = done(ctx, id);
            card.hidden = focused && id !== activeId;
            if (id === activeId && pending.length && controls.parentElement !== card) card.append(controls);
            const collapsed = !focused && finished && !state.expanded?.[id];
            card.classList.toggle('folded', collapsed);
            if (collapsed) disclose(card.querySelector('.lift-options-toggle'), false);
            const fold = card.querySelector('[data-fold]');
            const checks = checked(ctx, id);
            fold.hidden = !finished || focused;
            fold.setAttribute('aria-expanded', String(!collapsed));
            if (collapsed) {
                const detail = `${checks.length} ${checks.length === 1 ? 'set' : 'sets'} logged`;
                const marker = card.classList.contains('exercise-pr') ? 'PR' : '✓';
                fold.innerHTML = `<span class="lift-index">${marker}</span>
                    <span>${escapeHtml(name(ctx, id))}<small>${escapeHtml(detail)}</small></span>`;
            } else if (finished) fold.textContent = 'Collapse';
            card.querySelectorAll('.set-input-group').forEach((row, i) => {
                const marked = checks.includes(i);
                const btn = row.querySelector('[data-check]');
                btn.setAttribute('aria-pressed', String(marked));
                btn.setAttribute('aria-label', (marked ? 'Undo ' : 'Log ') + row.querySelector('.warmup-btn').textContent.toLowerCase());
                btn.textContent = marked ? '✓' : 'Log';
                btn.disabled = finished && !marked;
                row.classList.toggle('marked', marked);
                row.classList.toggle('current-set', !finished && id === activeId && i === openIndex);
                row.querySelectorAll('input, .warmup-btn').forEach(el => { el.disabled = marked || finished; });
            });
            card.querySelector('.btn-remove-set-style').disabled = finished || count(ctx, ex) <= 1 || checks.includes(count(ctx, ex)-1);
        }
    }

    function nextPending(ctx, index) {
        const lifts = ctx.workout.exercises;
        return [...lifts.slice(index + 1), ...lifts.slice(0, index)].find(ex => !done(ctx, ex.exerciseId));
    }

    function nextLift(id) {
        const ctx = read();
        const next = nextPending(ctx, ctx.workout.exercises.findIndex(ex => ex.exerciseId === id));
        if (next) ctx.state.active = next.exerciseId;
        else {
            ctx.state.focused = false;
            ctx.state.restUntil = 0;
        }
    }

    function toggleLift(id) {
        const ctx = read(), key = keyFor(ctx, id);
        const { state } = ctx;
        const wasDone = done(ctx, id);
        finishLift(key, id);
        if (done(ctx, id) === wasDone) return;
        state.checked ||= {};
        state.checked[id] = wasDone ? [] : Object.entries(ctx.data[key] || {})
            .filter(([, row]) => row.reps > 0).map(([i]) => Number(i));
        if (!wasDone) nextLift(id);
        else {
            state.active = id;
            if (state.expanded) delete state.expanded[id];
        }
        state.lastSet = null;
        settle(ctx, id);
    }

    function mark(id, i) {
        const ctx = read(), key = keyFor(ctx, id);
        const { state } = ctx;
        const ex = ctx.workout.exercises.find(ex => ex.exerciseId === id);
        if (!ex || i < 0 || i >= count(ctx, ex)) return;
        const checks = checked(ctx, id);
        const previous = state.active;
        state.checked ||= {};
        if (checks.includes(i)) {
            if (done(ctx, id)) finishLift(key, id);
            if (state.expanded) delete state.expanded[id];
            state.checked[id] = checks.filter(n => n !== i);
            state.active = id;
            state.lastSet = null;
            state.restUntil = 0;
        } else {
            if (done(ctx, id)) return;
            if (!(ctx.data[key]?.[i]?.reps > 0)) {
                const input = byId('exercise-' + key).querySelectorAll('[data-type="reps"]')[i];
                input.focus();
                input.setCustomValidity('Enter reps to complete this set.');
                input.reportValidity();
                input.addEventListener('input', () => input.setCustomValidity(''), { once: true });
                return;
            }
            start(state);
            state.active = id;
            state.checked[id] = [...checks, i];
            state.lastSet = { id, i };
            state.restUntil = Date.now() + (state.restSeconds ?? 90) * 1000;
            if (openSet(ctx, ex) < 0) {
                finishLift(key, id);
                if (done(ctx, id)) nextLift(id);
                else {
                    state.checked[id] = checks;
                    state.lastSet = null;
                    state.restUntil = 0;
                }
            }
        }
        settle(ctx, previous);
    }

    function settle(ctx, previous) {
        save();
        sync();
        if (ctx.workout.exercises.every(row => done(ctx, row.exerciseId))) {
            byId('sessionDetails').open = true;
            byId('completeWorkoutBtn').scrollIntoView({ block: 'end' });
        } else if (ctx.state.active !== previous) {
            revealLift(ctx, ctx.state.active);
        }
    }

    function repeat(ex) {
        const ctx = read(), key = keyFor(ctx, ex.exerciseId), i = repeatTarget(ctx, ex);
        if (i < 0) return;
        const previous = ctx.data[key][i - 1];
        const row = byId('exercise-' + key).querySelectorAll('.set-input-group')[i];
        const fields = row.querySelectorAll('input');
        if (Array.from(fields).some(input => input.value !== '')) return;
        for (const input of fields) {
            input.value = previous[input.dataset.type] ?? '';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
    }

    function drawChoices() {
        const query = byId('swapSearch').value.trim().toLowerCase();
        const equipment = byId('swapEquipment').value;
        const matches = choices.filter(row => (!equipment || row.equipment === equipment) &&
            (!query || row.name.toLowerCase().includes(query)));
        byId('swapList').innerHTML = matches.map(row => `<button data-replacement="${escapeAttr(row.id)}">
            ${escapeHtml(row.name)}<small>${escapeHtml(row.detail)}</small></button>`).join('') || '<p>No matches. Try all equipment.</p>';
    }

    function choose(ex) {
        const ctx = read(), key = keyFor(ctx, ex.exerciseId);
        if (Object.values(ctx.data[key] || {}).some(row => row.weight || row.reps)) {
            notify('Lift in progress', 'Clear this lift’s entries before swapping, or add a different lift under Extra credit.');
            return;
        }
        candidate = ex;
        const exclude = new Set([...ctx.workout.exercises.flatMap(row => [row.exerciseId, row.originalId]), ...ctx.bonus]);
        if (ex.originalId) exclude.delete(ex.originalId);
        choices = swapChoices(ex.exerciseId, ctx.catalog, exclude, ctx.recent);
        const equipment = [...new Set(choices.map(row => row.equipment).filter(Boolean))].sort();
        byId('swapEquipment').innerHTML = '<option value="">All equipment</option>' +
            equipment.map(value => `<option>${escapeHtml(value)}</option>`).join('');
        byId('swapSearch').value = '';
        byId('swapTitle').textContent = 'Swap ' + name(ctx, ex.exerciseId);
        byId('swapPermanent').checked = false;
        byId('swapPermanent').disabled = ctx.resumed;
        drawChoices();
        open('swapModal');
    }

    async function click(event) {
        const button = event.target.closest('button');
        if (!button || button.matches('.set-input,.warmup-btn')) return;
        const ctx = read(), { state, workout } = ctx;
        if (ctx.saving) return;
        const lifts = workout.exercises;
        const active = lifts.find(ex => ex.exerciseId === state.active);
        const d = button.dataset;
        if (button.matches('.lift-options-toggle, #toolsToggle')) {
            disclose(button, button.getAttribute('aria-expanded') !== 'true');
            return;
        }
        if (d.replacement) {
            const permanent = byId('swapPermanent').checked && d.replacement !== candidate.originalId;
            if (permanent && !window.confirm('Replace ' + name(ctx, candidate.originalId || candidate.exerciseId) +
                ' with ' + name(ctx, d.replacement) + ' in every ' + workout.name + ' workout in your saved plan?')) return;
            byId('swapList').inert = true;
            try {
                await swap(candidate, d.replacement, permanent);
                close('swapModal');
            } catch (error) {
                notify('Swap unavailable', error.message);
            } finally { byId('swapList').inert = false; }
            return;
        }
        if (!active) return;
        if (d.swap) return choose(lifts.find(ex => ex.exerciseId === d.swap));
        if (d.focusLift) return select(ctx, d.focusLift, !!state.focused);
        if (d.startFocus) {
            disclose(button.closest('.exercise-item').querySelector('.lift-options-toggle'), false);
            return select(ctx, d.startFocus, true);
        }
        if (d.move) {
            const order = lifts.map(ex => ex.exerciseId);
            const i = Number(d.index), j = i + Number(d.move);
            [order[i], order[j]] = [order[j], order[i]];
            state.order = order;
            save();
            render();
            return;
        }
        if (d.check) return mark(d.check, Number(d.index));
        if (d.fold) {
            state.expanded ||= {};
            state.expanded[d.fold] = !state.expanded[d.fold];
        } else if (button.id === 'sessionMode' || button.id === 'allExercises') {
            return select(ctx, active.exerciseId, button.id === 'sessionMode');
        } else if (button.id === 'pauseClock') pauseClock(state);
        else if (button.id === 'undoSet' && state.lastSet) return mark(state.lastSet.id, state.lastSet.i);
        else if (button.id === 'repeatSet') return repeat(active);
        else if (button.id === 'nextLift') {
            nextLift(active.exerciseId);
        } else if (d.rest) {
            const now = state.pausedAt || Date.now();
            state.restUntil = d.rest === 'skip' ? 0 : Math.max(now, state.restUntil + Number(d.rest)*1000);
        } else return;
        save();
        sync();
    }

    function bind() {
        byId('appHeader').addEventListener('click', click);
        byId('quickTools').addEventListener('click', click);
        byId('workoutCard').addEventListener('click', click);
        byId('swapList').addEventListener('click', click);
        for (const id of ['swapSearch', 'swapEquipment']) byId(id).addEventListener('input', drawChoices);
        byId('sessionNotes').addEventListener('input', e => { read().state.notes = e.target.value; save(); });
        byId('sessionEffort').addEventListener('change', e => { read().state.effort = e.target.value; save(); });
        byId('restLength').addEventListener('change', e => {
            const state = read().state;
            state.restSeconds = Number(e.target.value);
            if (!state.restSeconds) state.restUntil = 0;
            save();
            tick();
        });
        document.addEventListener('visibilitychange', refreshClock);
        window.addEventListener('pageshow', refreshClock);
    }
    return { bind, sync, toggleLift, startEntry };
}
