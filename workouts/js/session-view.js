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

export function sessionView({ read, save, render, finishLift, notify, open, close, swap }) {
    let interval, lock, requesting = false, candidate, choices, controls;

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

    // Overview entry starts the same timer without changing the user's view.
    function startEntry() {
        const { state } = read();
        if (!state.startedAt) {
            start(state);
            sync();
        }
    }

    function select(id) {
        const { state } = read();
        start(state);
        state.active = id;
        state.focused = true;
        save();
        sync();
        byId('workoutCard').scrollIntoView({ block: 'start' });
    }

    function sync() {
        const ctx = read();
        const { workout, state, day } = ctx;
        const lifts = workout.exercises;
        const active = lifts.find(ex => ex.exerciseId === state.active) || lifts.find(ex => !done(ctx, ex.exerciseId)) || lifts[0];
        const focused = !!(active && state.focused && isVisible());
        document.body.classList.toggle('in-session', focused);
        byId('sessionHead').hidden = !active;
        // Retain the controls when rendering replaces the exercise cards.
        controls ||= byId('sessionBar');
        if (!controls.isConnected) byId('sessionDetails').before(controls);
        controls.hidden = !state.startedAt || !active;
        byId('sessionDetails').hidden = !active;
        byId('completeWorkoutBtn').hidden = !active;
        refreshClock();
        if (!active) {
            byId('sessionMode').hidden = true;
            return;
        }
        const activeId = active.exerciseId;
        state.active = activeId;
        const pending = lifts.filter(ex => !done(ctx, ex.exerciseId));
        byId('sessionMode').hidden = !focused && !pending.length;
        const total = lifts.reduce((n, ex) => n + count(ctx, ex), 0);
        const logged = lifts.reduce((n, ex) => n + checked(ctx, ex.exerciseId).filter(i => i < count(ctx, ex)).length, 0);
        byId('progressText').textContent = `${logged} of ${total} sets`;
        byId('orderToggle').setAttribute('aria-label', `${logged} of ${total} sets. Exercise order and rest time`);
        byId('sessionProgress').max = total;
        byId('sessionProgress').value = logged;
        byId('sessionMode').textContent = focused ? 'All exercises' : 'Focus mode';
        byId('pauseClock').hidden = !state.startedAt;
        byId('pauseClock').textContent = state.pausedAt ? 'Resume' : 'Pause';
        byId('elapsed').hidden = !state.startedAt;
        byId('restLength').value = state.restSeconds ?? 90;
        byId('sessionNotes').value = state.notes || '';
        byId('sessionEffort').value = state.effort || '';
        const index = lifts.indexOf(active);
        const next = [...lifts.slice(index + 1), ...lifts.slice(0, index)].find(ex => !done(ctx, ex.exerciseId));
        if (!pending.length) byId('restPanel').hidden = true;
        byId('upNext').hidden = !focused || !next;
        byId('upNext').textContent = next ? 'Next · ' + name(ctx, next.exerciseId) : '';
        const openIndex = openSet(ctx, active);
        byId('repeatSet').hidden = openIndex < 1 || done(ctx, activeId);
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
            const collapsed = finished && !focused && !state.expanded?.[id];
            card.classList.toggle('folded', collapsed);
            if (collapsed) disclose(card.querySelector('.lift-options-toggle'), false);
            const fold = card.querySelector('[data-fold]');
            fold.hidden = !finished || focused;
            fold.textContent = collapsed ? 'Show sets' : 'Collapse';
            fold.setAttribute('aria-expanded', String(!collapsed));
            const checks = checked(ctx, id);
            card.querySelectorAll('.set-input-group').forEach((row, i) => {
                const marked = checks.includes(i);
                const btn = row.querySelector('[data-check]');
                btn.setAttribute('aria-pressed', String(marked));
                btn.setAttribute('aria-label', (marked ? 'Undo' : 'Log') + ' set ' + (i+1));
                btn.textContent = marked ? '✓' : 'Log';
                btn.disabled = finished && !marked;
                row.classList.toggle('marked', marked);
                row.classList.toggle('current-set', !finished && !!state.startedAt && id === activeId && i === openIndex);
                row.querySelectorAll('input, .warmup-btn').forEach(el => { el.disabled = marked || finished; });
            });
            card.querySelector('.btn-remove-set-style').disabled = finished || count(ctx, ex) <= 1 || checks.includes(count(ctx, ex)-1);
        }
    }

    function nextLift(id) {
        const ctx = read();
        const lifts = ctx.workout.exercises;
        const index = lifts.findIndex(ex => ex.exerciseId === id);
        const next = [...lifts.slice(index+1), ...lifts.slice(0,index)].find(ex => !done(ctx, ex.exerciseId));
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
        else state.active = id;
        state.lastSet = null;
        save();
        sync();
    }

    function mark(id, i) {
        const ctx = read(), key = keyFor(ctx, id);
        const { state } = ctx;
        const ex = ctx.workout.exercises.find(ex => ex.exerciseId === id);
        if (!ex || i < 0 || i >= count(ctx, ex)) return;
        const checks = checked(ctx, id);
        state.checked ||= {};
        if (checks.includes(i)) {
            if (done(ctx, id)) finishLift(key, id);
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
        save();
        sync();
        if (state.focused && state.active !== id) {
            byId('workoutCard').scrollIntoView();
            byId('exercise-' + keyFor(ctx, state.active)).querySelector('.exercise-name button')?.focus({ preventScroll: true });
        }
        if (ctx.workout.exercises.every(row => done(ctx, row.exerciseId))) {
            byId('sessionDetails').open = true;
            byId('sessionDetails').scrollIntoView({ block: 'center' });
        }
    }

    function repeat(ex) {
        const ctx = read(), key = keyFor(ctx, ex.exerciseId), i = openSet(ctx, ex);
        const previous = ctx.data[key]?.[i - 1];
        if (!(previous?.reps > 0)) return;
        const row = byId('exercise-' + key).querySelectorAll('.set-input-group')[i];
        for (const input of row.querySelectorAll('input')) {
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
        if (button.matches('.lift-options-toggle, #orderToggle')) {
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
        if (d.focusLift) {
            disclose(byId('orderToggle'), false);
            return select(d.focusLift);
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
        } else if (button.id === 'sessionMode') {
            if (!state.focused) return select(active.exerciseId);
            state.focused = false;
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
