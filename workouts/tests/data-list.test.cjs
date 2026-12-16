const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('Data Explorer filters and selects in place across limit and date queries', async () => {
    const html = fs.readFileSync(path.join(__dirname, '../data.html'), 'utf8');
    const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1].replace(/^\s*import .*;$/gm, '');
    const nodes = new Map(), requests = [];
    const element = id => {
        if (!nodes.has(id)) nodes.set(id, { value: '', style: {}, addEventListener() {} });
        return nodes.get(id);
    };
    let rows = [], renders = 0;
    Object.defineProperty(element('logList'), 'innerHTML', { set(markup) {
        renders++;
        rows = [...markup.matchAll(/data-log-id="([^"]+)"/g)].map(([, logId]) => {
            const checkbox = { checked: false };
            const row = {
                dataset: { logId }, hidden: false, querySelector: () => checkbox,
                classList: { toggle(name, value) { row[name] = value; } }
            };
            return row;
        });
    } });
    const context = vm.createContext({
        startWorkoutPage() {}, db: {}, runTransaction() {}, getWorkoutDocRef() {},
        addEventListener() {}, setTimeout() {}, console,
        document: { getElementById: element, querySelectorAll(selector) {
            if (selector === '.log-item:not([hidden])') return rows.filter(row => !row.hidden);
            if (selector === '.log-item.selected') return rows.filter(row => row.selected);
            assert.equal(selector, '#logList .log-item');
            return rows;
        } },
        getWorkoutCollectionRef: () => 'workouts',
        query: (...args) => args, limit: count => count, where: (...args) => args, orderBy: (...args) => args,
        async getDocs(q) {
            requests.push(q);
            return { docs: ['Push', 'Pull'].map((name, i) => ({
                id: String(i), data: () => ({ workoutName: name, date: '2026-05-05T12:00:00Z' })
            })) };
        }
    });
    context.window = context;
    vm.runInContext(script, context);
    await context.loadLogs(20);
    assert.deepEqual(requests[0], ['workouts', ['date', 'desc'], 20]);
    element('logSearch').value = 'puSH';
    context.filterLogs();
    context.selectVisibleLogs();
    assert.deepEqual(rows.map(row => row.querySelector().checked), [true, false]);
    element('logSearch').value = 'missing';
    context.filterLogs();
    assert.equal(element('noLogMatches').hidden, false);
    context.clearSelectedLogs();
    assert.equal(element('selectionCount').textContent, '0 selected');
    assert.equal(rows[0].querySelector().checked, false);
    assert.equal(renders, 1);
    element('startDate').value = element('endDate').value = '2026-05-05';
    await context.loadByDate();
    assert.deepEqual(requests[1].slice(2), [
        ['date', '>=', new Date(2026, 4, 5).toISOString()],
        ['date', '<=', new Date(2026, 4, 5, 23, 59, 59, 999).toISOString()]
    ]);
    assert.equal(element('syncStatus').textContent, 'Synced');
    assert.equal(element('noLogMatches').hidden, false);
    assert.equal(renders, 2);
});
