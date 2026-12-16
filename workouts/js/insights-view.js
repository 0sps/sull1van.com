import { compareSeasons, consumeBodyComparison, dateOf, dayOf, indexLogs, report } from './insights.js';
import { escapeHtml as esc } from './workout-logic.js';

const fmt = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const dateLabel = day => fmt.format(dateOf(day));
const fullDate = day => dateOf(day).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const number = value => Number.isFinite(value) ? String(+value.toFixed(1)) : '–';
const volume = lb => lb > 0 ? Math.round(lb).toLocaleString('en-US') + ' lb' : '–';
const delta = (change, unit = '%') => Number.isFinite(change) ? (change > 0 ? '+' : '') + number(change) + unit : '–';
const stat = (label, value) => `<div><span>${label}</span><strong>${value}</strong></div>`;
const stats = (...items) => `<div class="insight-stats">${items.join('')}</div>`;
const caption = text => `<p class="insight-caption">${text}</p>`;
const option = (key, label, chosen) => `<option value="${esc(key)}" ${key === chosen ? 'selected' : ''}>${esc(label)}</option>`;
const bodyMetrics = {
    weight: ['Bodyweight', 'lb'], waist: ['Waist', 'in'], bodyFat: ['Body fat', '%'], lean: ['Est. lean mass', 'lb']
};

function metricSeries(rows, key) {
    const points = new Map();
    for (const row of rows) if (Number.isFinite(row[key])) points.set(row.day, row[key]);
    return [...points].map(([day, value]) => ({ day, value }));
}

function chartTrack(series, start, end, index) {
    const { title, points, unit } = series;
    const values = points.map(p => p.value);
    const low = Math.min(...values), high = Math.max(...values);
    const x = day => 10 + 480 * (day - start) / Math.max(1, end - start);
    const y = value => low === high ? 62 : 109 - 94 * (value - low) / (high - low);
    const polyline = points.map(p => `${x(p.day).toFixed(2)},${y(p.value).toFixed(2)}`).join(' ');
    const change = points.length < 2 ? 'One reading' : delta(values.at(-1) - values[0], unit === '%' ? ' pp' : ' ' + unit);
    return `<div class="trend-track">
        <div class="trend-title"><strong>${title} (${unit})</strong> <span>${change}</span></div>
        <div class="trend-plot">
            <div><span>${number(high)}</span> <span>${low < high ? number(low) : ''}</span></div>
            <svg viewBox="0 0 500 124" preserveAspectRatio="none" role="img" aria-label="${title} in ${unit}">
                <path d="M10 15H490M10 62H490M10 109H490" fill="none" stroke="var(--border)"/>
                <polyline points="${polyline}" stroke="currentColor" vector-effect="non-scaling-stroke" stroke-width="2" fill="none"/>
                ${points.map(p => `<circle cx="${x(p.day)}" cy="${y(p.value)}" r="4" fill="currentColor"><title>${dateLabel(p.day)} · ${number(p.value)} ${unit}</title></circle>`).join('')}
                <path data-cross="${index}" d="M0 0V124" stroke="var(--text-secondary)" stroke-dasharray="4 4" />
            </svg>
        </div>
    </div>`;
}

function strengthView(data, state) {
    const { trends, adherence } = data;
    const { body, start, end, bodyKey } = state;
    const measures = body.filter(p => p.day >= start && p.day <= end);
    const bodyOptions = Object.keys(bodyMetrics).filter(key => measures.some(p => p[key]));
    const lift = trends.find(row => row.id === state.exercise) || trends[0];
    const metric = bodyOptions.includes(bodyKey) ? bodyKey : bodyOptions[0];
    const selected = metric && bodyMetrics[metric];
    const tracks = [];
    if (lift) {
        tracks.push({ title: lift.repsOnly ? 'Best working set' : 'Est. one-rep max', unit: lift.repsOnly ? 'reps' : 'lb', points: lift.points });
        const relative = metricSeries(lift.points, 'relative');
        if (relative.length) tracks.push({ title: 'Relative strength', unit: '× BW', points: relative });
    }
    if (metric) tracks.push({ title: selected[0], unit: selected[1], points: metricSeries(measures, metric) });
    const days = [...new Set(tracks.flatMap(t => t.points.map(p => p.day)))].sort((a,b) => a - b);
    const top = trends.filter(t => t.change > 0 && !t.repsOnly).slice(0,3);
    const stalled = trends.filter(t => t.stalled);
    const ranked = items => items.map(t => `<button data-exercise="${esc(t.id)}">${esc(t.name)} <strong>${delta(t.change)}</strong></button>`).join('');
    const bodyStats = bodyOptions.map(key => {
        const points = metricSeries(measures, key);
        const [name, unit] = bodyMetrics[key];
        return stat(name, points.length < 2 ? '–' : delta(points.at(-1).value - points[0].value, unit === '%' ? ' pp' : ' ' + unit));
    });
    const controls = `<div class="insight-controls">
        ${lift ? `<label>Lift<select id="insightLift">${trends.map(t => option(t.id, t.name, lift.id)).join('')}</select></label>` : ''}
        ${metric ? `<label>Compare<select id="insightMetric">${bodyOptions.map(k => option(k, bodyMetrics[k][0], metric)).join('')}</select></label>` : ''}
        </div>`;
    const html = `${controls}
        ${!lift ? caption('Log a working set to see strength trends.') : ''}
        ${stats(...bodyStats, ...(lift ? [stat(lift.repsOnly ? 'Rep change' : 'Strength change', delta(lift.change))] : []),
            stat('Plan adherence', adherence === null ? '–' : number(adherence) + '%'))}
        <div class="insight-pair">
            <div>
                ${tracks.map((t,i) => chartTrack(t, start, end, i)).join('')}
                ${days.length ? `<div class="trend-dates"><span>${dateLabel(start)}</span><span>${dateLabel(end)}</span></div>
                    <input id="insightScrub" aria-label="Explore chart dates" type="range" min="${start}" max="${end}" value="${days.at(-1)}" step="1">
                    <output id="insightReading" for="insightScrub"></output>` : ''}
                ${caption('Changes compare the first and latest daily values. Each point uses the day’s best working set.')}
                ${body.length ? caption('Relative strength uses the latest weight on or before each lift, up to 30 days earlier. Lean mass needs bodyweight and measured body fat in the same entry.') : ''}
            </div>
            <div class="trend-ranks">
                <h3>Fastest gains</h3>
                ${ranked(top) || caption('No estimated max increases yet. Compare at least two training days.')}
                <h3>Stalled lifts</h3>
                ${ranked(stalled) || caption('No stalls in this period.')}
                ${caption('No improvement over the first of the last three training days. Percentages cover the selected period.')}
                <a href="body.html#compare">${body.length ? 'Refresh Body comparison' : 'Compare with Body'} ↗</a>
                ${body.length && !metric ? caption('No measurements in this period. Choose another range.') : ''}
            </div>
        </div>`;
    return { html, tracks, days };
}

function bindChart(panel, { tracks, days }, start, end) {
    const scrub = panel.querySelector('#insightScrub');
    if (!scrub) return;
    function read(day) {
        const x = 10 + 480 * (day - start) / Math.max(1, end - start);
        const labels = tracks.map((t,i) => {
            panel.querySelector(`[data-cross="${i}"]`).setAttribute('transform', `translate(${x},0)`);
            const p = t.points.find(p => p.day === day);
            return p ? `${t.title} ${number(p.value)} ${t.unit}` : '';
        }).filter(Boolean);
        const label = [fullDate(day), ...labels].join(' · ');
        scrub.setAttribute('aria-valuetext', label);
        panel.querySelector('#insightReading').textContent = label;
    }
    function nearest(day) {
        return days.reduce((prev, next) => Math.abs(prev - day) < Math.abs(next - day) ? prev : next);
    }
    scrub.oninput = () => read(nearest(Number(scrub.value)));
    scrub.onchange = () => { scrub.value = nearest(Number(scrub.value)); };
    scrub.onkeydown = e => {
        if (!['ArrowLeft','ArrowRight','ArrowDown','ArrowUp'].includes(e.key)) return;
        e.preventDefault();
        const step = ['ArrowLeft', 'ArrowDown'].includes(e.key) ? -1 : 1;
        const index = days.indexOf(nearest(Number(scrub.value))) + step;
        if (days[index] !== undefined) {
            scrub.value = days[index];
            read(days[index]);
        }
    };
    for (const svg of panel.querySelectorAll('.trend-plot svg')) {
        svg.onclick = e => {
            const box = svg.getBoundingClientRect();
            const pct = ((e.clientX - box.left) / box.width * 500 - 10) / 480;
            const day = nearest(start + (end - start) * pct);
            scrub.value = day;
            read(day);
        };
    }
    read(days.at(-1));
}

// Each path traces the left half of a region. Mirror it around x=70 so
// both front and back projections use the same selection and set totals.
const silhouettes = [
    {
        Shoulders:'M46 48Q31 49 29 64L28 77L42 69L47 57Z',
        Chest:'M69 56Q62 50 47 51L42 70Q52 81 69 74Z',
        Biceps:'M28 79L42 71Q43 87 32 101L23 98Z',
        Forearms:'M23 100L32 103Q28 119 17 136L10 133Q14 110 23 100',
        Core:'M44 74Q52 80 69 77L69 142L49 130L51 110Z',
        Quads:'M48 131L69 145L65 181Q64 196 58 204L48 200Q38 167 48 131',
        Shins:'M49 215L59 217L57 245L55 267L48 268L45 242Z'
    }, {
        Shoulders:'M47 48Q33 48 29 63L28 75L41 69Z',
        Back:'M69 37L48 48L42 71Q43 90 51 105L49 127L69 121ZM30 77L40 72L36 79Z',
        Triceps:'M28 78L41 71Q42 87 33 101L23 98Z',
        Forearms:'M23 100L32 103Q28 119 17 136L10 133Q14 110 23 100',
        Glutes:'M49 129L69 123L69 150Q58 158 45 151Z',
        Hamstrings:'M45 153Q54 160 67 154Q66 185 58 204L48 201Z',
        Calves:'M49 214L58 217Q66 235 55 258L48 259Q39 232 49 214'
    }
];

function anatomy(data, selected) {
    const peak = Math.max(1, ...data.muscles.map(m => m.sets));
    const halves = silhouettes.map((regions,i) => {
        const layers = Object.entries(regions).map(([name,d]) => {
            const { sets } = data.muscles.find(m => m.group === name);
            const color = sets ? `hsl(161 52% ${30 + 47 * sets / peak}%)` : '#34463e';
            return `<g data-muscle="${name}" fill="${color}" stroke="${name === selected ? '#fff' : '#101615'}" stroke-width="1.5">
                <title>${name} · ${sets} working sets</title>
                <path d="${d}"/><path d="${d}" transform="translate(140,0) scale(-1,1)"/>
            </g>`;
        }).join('');
        const outline = 'M70 33H62L61 41L44 48Q30 48 28 67L22 99Q14 108 9 134L4 145L9 157L13 153L14 141L19 146L18 136Q29 120 34 102L42 85L50 110L44 142Q40 161 47 204L48 214Q40 227 45 247L47 268L39 279L40 283L55 282L56 266L62 241Q66 223 60 211L68 167L70 150Z';
        return `<g transform="translate(${i*142},0)"><g fill="#283631"><ellipse cx="70" cy="23" rx="14" ry="18"/>
            <path d="${outline}"/><path d="${outline}" transform="translate(140,0) scale(-1,1)"/></g>
            ${layers}<text x="70" y="303" fill="var(--text-secondary)" text-anchor="middle" font-size="12">${i ? 'Back' : 'Front'}</text>
            </g>`;
    });
    return `<svg class="anatomy" viewBox="0 0 282 310" aria-hidden="true">${halves.join('')}</svg>`;
}

function muscleView(data, selected, coverage) {
    const sorted = data.muscles.slice().sort((a,b) => b.sets - a.sets);
    const active = sorted.find(m => m.group === selected) || sorted[0];
    const ago = active.last === null ? '–' : data.cells.at(-1).day - active.last;
    const rows = sorted.map(m => `<button data-muscle="${m.group}" aria-pressed="${m === active}">${m.group} <b>${m.sets}</b></button>`).join('');
    return `<div class="insight-pair muscle-report">
        <div>${anatomy(data, active.group)}${caption('Brighter regions have more working sets. Tap a region or choose its name.')}</div>
        <div>
            <h3>${active.group}</h3>
            ${stats(stat('Working sets', active.sets), stat('Volume', volume(active.pounds)), stat('Days trained', active.days.size), stat('Days since', ago))}
            <div class="insight-list">
                <div><span>Last ${data.cycle} days</span><strong>${coverage < data.cycle ? '–' : active.recent + ' sets · ' + volume(active.recentLb)}</strong></div>
                <div><span>Prior ${data.cycle} days</span><strong>${coverage < data.cycle * 2 ? '–' : active.previous + ' sets · ' + volume(active.previousLb)}</strong></div>
            </div>
            ${caption([...active.lifts].map(esc).join(' · ') || 'No lifts recorded for this region in the selected period.')}
            <div class="muscle-list">${rows}</div>
        </div>
        </div>
        ${caption('Volume is logged load × reps. Each working set counts once per tagged region. Clear exercise names fill gaps in the catalog. ' +
            (data.unknown ? data.unknown + ' working sets have no matching region. ' : '') +
            (coverage >= data.cycle * 2 ? '' : 'Select a longer period to compare two full cycles.'))}`;
}

const states = { complete: 'Completed', partial: 'Incomplete', missed: 'Missed', today: 'Due today', extra: 'Other training', rest: 'Rest', unknown: 'Before plan' };
function dayDetail(cell) {
    return [fullDate(cell.day), cell.name, states[cell.state], cell.logged.length && 'Logged ' + cell.logged.join(', '),
        cell.sets > 0 && cell.sets + ' working sets'].filter(Boolean).join(' · ');
}

function consistencyView(data, catalog) {
    const columns = data.cycle > 14 || data.cycle < 3 ? 7 : data.cycle;
    const cells = data.cells.map((cell,i) => {
        const label = esc(dayDetail(cell));
        return `<button class="train-day" data-state="${cell.state}" data-day="${i}" aria-label="${label}" title="${label}">
            ${dateOf(cell.day).getDate()}</button>`;
    }).join('');
    const rates = data.rates.map(rate => `<div><span>${esc(catalog[rate.id]?.name || rate.id)}</span>
        <strong>${rate.done}/${rate.total} · ${Math.round(rate.done / rate.total * 100)}%</strong></div>`).join('');
    const legend = Object.entries(states).map(([key,label]) => `<span><i data-state="${key}"></i> ${label}</span>`).join('');
    const exceptions = data.cells.filter(cell => ['partial','missed'].includes(cell.state)).reverse();
    return `${stats(stat('Completed / planned', data.done + ' / ' + data.planned), stat('Missed', data.missed),
        stat('Incomplete', data.incomplete), stat('Avg. duration', data.timed ? number(data.averageSeconds/60) + ' min' : '–'))}
        <div class="insight-pair">
            <div>
                <h3>Training calendar</h3>
                <div class="train-legend">${legend}</div>
                <div class="train-calendar" style="--columns:${columns}">${cells}</div>
                <p id="insightDay" role="status">${esc(dayDetail(data.cells.at(-1)))}</p>
                ${exceptions.length ? `<details><summary>Review missed and incomplete workouts</summary>
                    ${exceptions.map(cell => caption(esc(dayDetail(cell)))).join('')}</details>` : ''}
            </div>
            <div>
                <h3>Exercise completion</h3>
                <div class="insight-list">${rates || caption('No scheduled exercises due yet.')}</div>
                ${caption('A workout counts when all required working sets are logged on its scheduled day. Unstarted workouts due today stay out of percentages. Extra sessions still count toward volume.')}
                ${caption('The current schedule applies from its start date. Saved exercise lists take priority for swaps. Average duration uses ' + data.timed + ' timed workouts.')}
            </div>
        </div>`;
}

function seasonView(summary) {
    if (!summary) return caption('No earlier season with a saved season ID was found.');
    return `<h3>Compared with ${esc(summary.previous)}</h3>
        ${stats(stat('Earlier workouts',summary.before),stat('Current workouts',summary.current),
            stat('Earlier working sets',summary.beforeSets),stat('Current working sets',summary.currentSets))}
        ${caption('Best estimated max or best rep count for each shared lift, previous season to current. Totals cover all logged days in each season.')}
        <div class="insight-list">${summary.shared.map(t => `<div><span>${esc(t.name)}</span><strong>${number(t.previous)} → ${number(t.best)} ${t.repsOnly ? 'reps' : 'lb'} · ${delta(t.gain)}</strong></div>`).join('') || caption('No matching lifts yet.')}</div>`;
}

// The dashboard already loaded the current season. Only read older history
// if a selected report extends beyond its boundary.
async function earlierHistory(start, stop) {
    const user = window.currentUser;
    const filters = [window.firebaseWhere('date', '<', dateOf(stop).toISOString())];
    if (Number.isFinite(start)) filters.push(window.firebaseWhere('date', '>=', dateOf(start).toISOString()));
    const snapshot = await window.firebaseGetDocs(window.firebaseQuery(
        window.getWorkoutCollectionRef(), ...filters, window.firebaseOrderBy('date', 'desc')
    ));
    if (user !== window.currentUser || snapshot.metadata?.fromCache) throw new Error('Incomplete history');
    return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
        .filter(log => dayOf(log.date) >= start && dayOf(log.date) < stop);
}

export function mountInsights({ activeSeason, plan, progressionPlan, coach }) {
    const panel = document.getElementById('insightPanel');
    const range = document.getElementById('insightRange');
    const views = document.getElementById('insightViews');
    const dates = document.getElementById('insightDates');
    const seasonStart = dayOf(activeSeason.startDate);
    const end = dayOf(new Date());
    let body = [];
    try { body = consumeBodyComparison(window.sessionStorage, window.currentUser); }
    catch { /* Body comparisons are optional when storage is blocked. */ }
    if (body.length) range.value = '90';
    const cycle = range.querySelector?.('[value=cycle]');
    if (cycle) cycle.textContent = 'Last ' + (plan.cycleLengthDays || 7) + ' days · One cycle';
    const state = { view: 'strength', body, end, start: seasonStart };
    const repOnly = id => progressionPlan?.exercises?.[id]?.targetMode === 'bodyweight';
    let loaded, index, data, advice = '', reading = false;
    let earliest = seasonStart;
    const earlier = [];

    function prepare(logs) {
        return indexLogs(logs, { catalog: loaded.catalog, plan, body, strength: window.WorkoutStrength, repOnly });
    }

    function draw(focus) {
        let chart;
        switch (state.view) {
            case 'strength':
                chart = strengthView(data, state);
                panel.innerHTML = chart.html + advice;
                bindChart(panel, chart, state.start, end);
                break;
            case 'muscles':
                panel.innerHTML = muscleView(data, state.muscle, end - earliest + 1);
                break;
            case 'consistency': panel.innerHTML = consistencyView(data, loaded.catalog); break;
            case 'seasons': panel.innerHTML = seasonView(compareSeasons(index, seasonStart, activeSeason.id)); break;
        }
        if (focus) panel.querySelector(focus)?.focus({ preventScroll: true });
    }

    async function refresh() {
        if (!loaded) return;
        for (const button of views.querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.report === state.view));
        range.disabled = state.view === 'seasons';
        state.start = range.disabled || range.value === 'season' ? seasonStart
            : end - (range.value === 'cycle' ? plan.cycleLengthDays || 7 : Number(range.value)) + 1;
        if (state.start > end) {
            dates.textContent = 'Your season begins on ' + fullDate(seasonStart) + '.';
            panel.innerHTML = '';
            return;
        }
        const from = range.disabled ? -Infinity : state.start;
        if (from < earliest) {
            dates.textContent = 'Loading earlier workouts…';
            panel.innerHTML = '';
            if (reading) return;
            reading = true;
            try {
                const logs = await earlierHistory(from, earliest);
                index = prepare(logs).concat(index);
                for (const log of logs) earlier.push(log);
                earliest = from;
            } catch {
                if (state.start < earliest || range.disabled) {
                    dates.textContent = 'Earlier history is unavailable. Check your connection or choose this season.';
                    panel.innerHTML = '<button data-retry>Retry</button>';
                }
                return;
            } finally { reading = false; }
            // The selected range may have changed while the read was in flight.
            return refresh();
        }
        data = report(index, { start: state.start, end, plan, date: window.WorkoutDate });
        dates.textContent = range.disabled ? 'Current season and most recent earlier season'
            : `${fullDate(state.start)} to ${fullDate(end)} · ${data.workouts} workouts · ${data.sets} working sets`;
        draw();
    }

    range.onchange = refresh;
    views.onclick = event => {
        const view = event.target.closest('[data-report]')?.dataset.report;
        if (view) { state.view = view; refresh(); }
    };
    panel.onchange = ({ target }) => {
        if (target.id === 'insightLift') state.exercise = target.value;
        else if (target.id === 'insightMetric') state.bodyKey = target.value;
        else return;
        draw('#' + target.id);
    };
    panel.onclick = event => {
        const item = event.target.closest('[data-muscle],[data-day],[data-exercise],[data-retry]');
        if (!item) return;
        const { muscle, day, exercise } = item.dataset;
        if (muscle) {
            state.muscle = muscle;
            draw('.muscle-list [aria-pressed="true"]');
        } else if (exercise) {
            state.exercise = exercise;
            draw('#insightLift');
            panel.scrollIntoView({ block: 'nearest' });
        } else if (day !== undefined) {
            panel.querySelector('#insightDay').textContent = dayDetail(data.cells[Number(day)]);
        } else refresh();
    };

    return update => {
        const firstLoad = !loaded;
        loaded = update;
        index = prepare([...earlier, ...loaded.logs]);
        advice = coach.renderTrainingTrends(update.season);
        const guides = new Map();
        for (const workout of Object.values(plan.workouts || {})) {
            for (const ex of workout.exercises || []) {
                if (guides.has(ex.id) || coach.isExerciseEligible(ex.id)) continue;
                const guide = coach.getLiftGuide(ex.id, ex, update.season);
                guides.set(ex.id, `<h4>${esc(loaded.catalog[ex.id]?.name || ex.id)}</h4>${coach.renderLiftGuide(guide, { settings: false })}`);
            }
        }
        if (guides.size) advice += `<details><summary>Current rep targets · ${guides.size} lifts</summary>${[...guides.values()].join('')}</details>`;
        refresh();
        if (firstLoad && (window.location?.hash === '#insights' || body.length)) {
            document.getElementById('insights').scrollIntoView({ block: 'start' });
        }
    };
}
