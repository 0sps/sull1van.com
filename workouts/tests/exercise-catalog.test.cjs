const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const publisher = import('../_scripts/publish-exercises.mjs');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const source = JSON.parse(read('exercises.json'));
const commit = 'a'.repeat(40), next = 'b'.repeat(40);

function cloud() {
    const calls = [];
    let snapshot;
    async function request(route, body) {
        calls.push({ route, body });
        if (route === '/exercises/metadata') return snapshot ? Response.json(snapshot) : new Response(null, {status: 404});
        assert.equal(route, ':commit');
        const [meta, catalog] = body.writes;
        assert.match(meta.update.name, /workout-c7be0\/databases\/\(default\)\/documents\/exercises\/metadata$/);
        assert.match(catalog.update.name, /\/exercises\/catalog$/);
        assert.deepEqual(meta.currentDocument, snapshot ? { updateTime: snapshot.updateTime } : { exists: false });
        assert.deepEqual(catalog.currentDocument, { exists: Boolean(snapshot) });
        assert.deepEqual(meta.updateTransforms, [{fieldPath:'updatedAt',setToServerValue:'REQUEST_TIME'}]);
        snapshot = { ...meta.update, updateTime: '2026-12-14T20:00:00Z' };
        return Response.json({});
    }
    return { calls, request };
}

test('publisher validates the real library, writes both documents once and ignores ordering and dates', async () => {
    const { publish, prepare } = await publisher;
    const server = cloud();
    const input = prepare(source);
    const meta = await publish(input, commit, server.request);
    assert.equal(meta.revision, 1);
    const fields = server.calls[1].body.writes[1].update.fields;
    assert.equal(fields.revision.integerValue, '1');
    assert.equal(fields.exercises.mapValue.fields.ex001.mapValue.fields.name.stringValue, source.ex001.name);
    assert.equal(Object.keys(fields.exercises.mapValue.fields).length, meta.exerciseCount);
    const reordered = Object.fromEntries(Object.entries(source).reverse());
    reordered.lastUpdatedDate = '2050-01-01';
    assert.deepEqual(await publish(prepare(reordered), next, server.request), meta);
    assert.equal(server.calls.length, 3);
    const edit = structuredClone(source);
    edit.ex001.name += ' updated';
    assert.equal((await publish(prepare(edit), next, server.request, (a,b) => {
        assert.equal(a, commit); assert.equal(b, next);
    })).revision, 2);
});

test('stale deploys, invalid source, failed authorization and accidental truncation stop publication', async () => {
    const { publish, prepare } = await publisher;
    for (const bad of [{}, { ex001: {} }, { ex001: { ...source.ex001, multiplier: 0 } },
        { ex001: { ...source.ex001, '1repmaxformula': 'invalid' } }]) assert.throws(() => prepare(bad));
    const server = cloud();
    await publish(prepare(source), commit, server.request);
    const tiny = prepare({ ex001: source.ex001 });
    await assert.rejects(publish(tiny, next, server.request, () => {throw Error('old');}), /old/);
    await assert.rejects(publish(tiny, next, server.request, () => {}), /decreased/);
    await assert.rejects(publish(tiny, next, async () => new Response(null, {status:403})), /403/);
    assert.equal(server.calls.filter(c=>c.body).length, 1);
});

test('concurrent first publication rechecks the winning revision', async () => {
    const { publish, prepare } = await publisher;
    const server = cloud();
    const input = prepare(source);
    await publish(input, commit, server.request);
    let i = 0;
    const meta = await publish(input, next, (route, body) => {
        if (++i === 1) return new Response(null, {status:404});
        if (i === 2) return Response.json({error:{status:'ALREADY_EXISTS'}}, {status:409});
        return server.request(route, body);
    });
    assert.equal(meta.revision, 1);
    assert.equal(i, 3);
});

async function record(revision) {
    const { prepare } = await publisher;
    return { ...prepare({ex001:{...source.ex001, name:'Lift ' + revision}}), revision };
}

function web({ cached, online = true, fallback, server, localFailure = false } = {}) {
    const reads = [], events = [];
    let saved = cached && JSON.stringify(cached);
    const context = {
        console: { warn() {} }, TextEncoder, URL, crypto: webcrypto,
        navigator: { onLine: online }, location: { href: 'https://example.test/workouts/app.html' },
        addEventListener() {}, document: { addEventListener() {} },
        CustomEvent: class { constructor(type, data) { this.detail = data.detail; } },
        dispatchEvent: e => events.push(e.detail),
        localStorage: { getItem: () => saved, setItem(key, value) {
            if (localFailure) throw Error('Storage full');
            saved = value;
        } },
        caches: { match: async url => {
            reads.push('fallback');
            assert.equal(url, 'https://example.test/workouts/exercises.json');
            if (fallback) return Response.json(fallback);
        } }
    };
    vm.runInNewContext(read('js/config.js'), context);
    context.WorkoutConfig.configure({
        doc: (_, collection, id) => collection + '/' + id,
        getDocFromServer: async ref => {
            reads.push(ref);
            const raw = typeof server === 'function' ? await server(ref) : server;
            if (!raw) return { exists: () => false };
            const { exercises, ...meta } = raw;
            const data = ref.endsWith('metadata') ? meta : {schemaVersion:1,revision:meta.revision,exercises};
            return { exists: () => true, data: () => data };
        }
    });
    return { load: () => context.WorkoutConfig.loadExercises({waitForRefresh:true}),
        fast: () => context.WorkoutConfig.loadExercises(), reads, events, saved: () => JSON.parse(saved) };
}

test('web downloads on first launch, uses metadata only on repeat, keeps data available on quota failure', async () => {
    const server = await record(1);
    const app = web({ server });
    await Promise.all([app.load(), app.load()]);
    assert.deepEqual(app.reads, ['exercises/metadata','exercises/catalog']);
    assert.deepEqual(app.saved(), server);
    await app.load();
    assert.deepEqual(app.reads.slice(2), ['exercises/metadata']);
    assert.equal((await web({server,localFailure:true}).load()).ex001.name, 'Lift 1');
});

test('saved copy returns immediately, then the verified refresh reaches open screens', async () => {
    let resolve;
    const waiting = new Promise(r => { resolve = r; });
    const app = web({cached:await record(1),server:()=>waiting});
    assert.equal((await app.fast()).ex001.name, 'Lift 1');
    const refreshed = app.load();
    resolve(await record(2));
    assert.equal((await refreshed).ex001.name, 'Lift 2');
    assert.equal(app.events.at(-1).ex001.name, 'Lift 2');
});

test('invalid cache recovers, corrupted download cannot replace working copy, and access errors never fetch JSON', async () => {
    const cached = await record(1), corrupt = await record(2);
    corrupt.exercises.ex001.name = 'tampered';
    assert.equal((await web({ cached:corrupt, server:cached }).load()).ex001.name, 'Lift 1');
    const app = web({cached,server:corrupt});
    assert.equal((await app.load()).ex001.name, 'Lift 1');
    assert.deepEqual(app.saved(), cached);
    const denied = web({server:()=>{ throw Object.assign(Error('denied'),{code:'permission-denied'}); }});
    await assert.rejects(denied.load(), /denied/);
    assert.deepEqual(denied.reads, ['exercises/metadata']);
});

test('a publication between the metadata and payload reads retries coherently', async () => {
    const a = await record(1), b = await record(2);
    let calls = 0;
    const app = web({server:()=>++calls === 1 ? a : b});
    assert.equal((await app.load()).ex001.name, 'Lift 2');
    assert.equal(calls, 4);
});

test('production fallback works on offline first use, upgrades old cache and cannot downgrade newer cache', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(),'exercise-stamp-'));
    t.after(() => fs.rmSync(directory, { recursive:true, force:true }));
    const worker = path.join(directory,'service-worker.js');
    fs.writeFileSync(worker,read('service-worker.js'));
    const { exercises, ...meta } = await record(2);
    await (await publisher).stamp(directory, exercises, meta);
    const fallback = JSON.parse(fs.readFileSync(path.join(directory,'exercises.json')));
    assert.match(fs.readFileSync(worker,'utf8'), /seans-log-v\d+-catalog-2/);
    for (const rev of [0,1,2,3]) {
        const app = web({online:false, cached:rev ? await record(rev) : null, fallback});
        assert.equal((await app.load()).ex001.name, 'Lift ' + Math.max(2,rev));
        assert.deepEqual(app.reads, ['fallback']);
    }
    await assert.rejects(web({online:false}).load(), /Connect/);
});
