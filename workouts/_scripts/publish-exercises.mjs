// Run after Jekyll in Netlify's production context. No deployment secrets in _site.
import { createHash, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import catalogTools from '../js/config.js';
import strength from '../js/strength.js';

const project = 'workout-c7be0';
const documents = 'projects/' + project + '/databases/(default)/documents';
const api = 'https://firestore.googleapis.com/v1/' + documents;
const tokenURL = 'https://oauth2.googleapis.com/token';
const sha = /^[0-9a-f]{40}$/;

async function accessToken(raw) {
    let key;
    try { key = JSON.parse(raw); }
    catch { throw new Error('Set FIREBASE_SERVICE_ACCOUNT_JSON to the complete JSON key in Netlify.'); }
    if (key?.type !== 'service_account' || key.project_id !== project || !key.client_email || !key.private_key) {
        throw new Error('Expected a workout-c7be0 service account key.');
    }
    const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: key.client_email, scope: 'https://www.googleapis.com/auth/datastore',
        aud: tokenURL, iat: now, exp: now + 600 };
    const payload = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode(claims);
    const signature = sign('RSA-SHA256', Buffer.from(payload), key.private_key).toString('base64url');
    const response = await fetch(tokenURL, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: payload + '.' + signature })
    });
    if (!response.ok) throw new Error('Google authentication failed (HTTP ' + response.status + ').');
    const token = (await response.json()).access_token;
    if (!token) throw new Error('Google returned no access token.');
    return token;
}

export function prepare(source) {
    const { lastUpdatedDate, ...exercises } = source;
    catalogTools.validateExercises(exercises);
    for (const [id, entry] of Object.entries(exercises)) {
        const profile = strength.getExerciseStrengthProfile(entry);
        if (profile.mode !== 'repsOnly' && !strength.evaluateFormula(profile.formula, 50, 8)) {
            throw new Error('Invalid strength formula for ' + id);
        }
    }
    const json = catalogTools.canonicalJSON(exercises);
    if (Buffer.byteLength(json) > 900000) throw new Error('Catalog is approaching the Firestore document limit.');
    return { exercises, hash: createHash('sha256').update(json).digest('hex'),
        schemaVersion: 1, exerciseCount: Object.keys(exercises).length };
}

function toValue(value) {
    if (Array.isArray(value)) return { arrayValue: { values: value.map(toValue) } };
    if (typeof value === 'string') return { stringValue: value };
    if (Number.isSafeInteger(value)) return { integerValue: String(value) };
    if (Number.isFinite(value)) return { doubleValue: value };
    if (typeof value === 'boolean') return { booleanValue: value };
    if (value === null) return { nullValue: null };
    return { mapValue: { fields: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toValue(v)])) } };
}

function priorVersion(snapshot) {
    const f = snapshot.fields;
    const prior = { schemaVersion: Number(f.schemaVersion?.integerValue), revision: Number(f.revision?.integerValue),
        exerciseCount: Number(f.exerciseCount?.integerValue), hash: f.hash?.stringValue };
    catalogTools.validateMetadata(prior);
    if (!snapshot.updateTime || !sha.test(f.sourceCommit?.stringValue)) throw new Error('Invalid previous publication.');
    return { ...prior, sourceCommit: f.sourceCommit.stringValue };
}

function checkHistory(previous, next) {
    try { execFileSync('git', ['merge-base', '--is-ancestor', previous, next]); }
    catch { throw new Error('Cannot confirm published commit is an ancestor. Use current main with full history.'); }
}

export async function publish(input, commit, request, assertAncestor = checkHistory) {
    if (!sha.test(commit)) throw new Error('Missing production commit.');
    const { exercises, ...identity } = input;
    for (let attempt = 0; attempt < 3; attempt++) {
        const response = await request('/exercises/metadata');
        if (!response.ok && response.status !== 404) throw new Error('Metadata read failed: HTTP ' + response.status);
        const snapshot = response.ok ? await response.json() : null;
        const prior = snapshot && priorVersion(snapshot);
        if (prior?.hash === identity.hash && prior.exerciseCount === identity.exerciseCount) {
            return { ...identity, revision: prior.revision };
        }
        if (prior) {
            if (prior.sourceCommit === commit) throw new Error('Same commit produced a different catalog.');
            assertAncestor(prior.sourceCommit, commit);
            if (identity.exerciseCount < prior.exerciseCount) {
                throw new Error('Exercise count decreased. Preserve existing IDs for historical workouts.');
            }
        }
        const revision = (prior?.revision ?? 0) + 1;
        const meta = { ...identity, revision };
        const write = (id, body) => ({ update: { name: documents + '/exercises/' + id, fields: toValue(body).mapValue.fields } });
        // Commit both documents together. If another build won, reread its revision before retrying.
        const result = await request(':commit', { writes: [
            { ...write('metadata', { ...meta, sourceCommit: commit }),
                currentDocument: snapshot ? { updateTime: snapshot.updateTime } : { exists: false },
                updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }] },
            { ...write('catalog', { schemaVersion: 1, revision, exercises }),
                currentDocument: { exists: Boolean(snapshot) } }
        ] });
        if (result.ok) return meta;
        const code = (await result.json()).error?.status;
        if (!['ABORTED', 'FAILED_PRECONDITION', 'ALREADY_EXISTS'].includes(code)) {
            throw new Error('Firestore catalog commit failed: HTTP ' + result.status + ' ' + code);
        }
    }
    throw new Error('Concurrent publication or incomplete catalog. Check exercises/metadata and exercises/catalog.');
}

export async function stamp(directory, source, meta) {
    const worker = resolve(directory, 'service-worker.js');
    const js = await readFile(worker, 'utf8');
    if (!js.includes("-source'")) throw new Error('Missing service worker revision placeholder.');
    await writeFile(resolve(directory, 'exercises.json'), JSON.stringify({ ...source, _catalog: meta }));
    await writeFile(worker, js.replace("-source'", "-catalog-" + meta.revision + "'"));
}

async function main() {
    const source = JSON.parse(await readFile(new URL('../exercises.json', import.meta.url), 'utf8'));
    const input = prepare(source);
    if (process.argv.includes('--check')) {
        console.log('Validated', input.exerciseCount, 'exercises.', input.hash);
        return;
    }
    const env = process.env;
    if (env.NETLIFY !== 'true' || env.CONTEXT !== 'production' || env.BRANCH !== 'main' ||
        env.NETLIFY_LOCAL === 'true' || env.COMMIT_REF !== execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()) {
        throw new Error('Only a Netlify production build of main can publish exercises.');
    }
    const token = await accessToken(env.FIREBASE_SERVICE_ACCOUNT_JSON);
    const meta = await publish(input, env.COMMIT_REF, (path, body) => fetch(api + path, {
        method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    }));
    await stamp('_site/workouts', source, meta);
    console.log('Exercise catalog ready. Revision', meta.revision, 'with', meta.exerciseCount, 'exercises.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => {
        console.error('Exercise publication failed.', error.message);
        process.exitCode = 1;
    });
}
