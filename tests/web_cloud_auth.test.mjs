import assert from 'node:assert/strict';
import { createHash, pbkdf2Sync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { cloudAuth, cloudSession, purgeCloudAuth } from '../hosts/web-worker/cloud-auth.mjs';

const origin = 'https://wa2.example';
const prefix = '/api/cloud-save/v1';
const originalPassword = 'synthetic password one';
const replacementPassword = 'synthetic password two';
const migration = readFileSync(new URL('../hosts/web-worker/migrations/0001_cloud_auth.sql', import.meta.url), 'utf8');

function localDatabase(t) {
    const sql = new DatabaseSync(':memory:');
    t.after(() => sql.close());
    sql.exec(migration);
    const d1 = {
        prepare(statement) {
            const prepared = sql.prepare(statement);
            return {
                bind(...values) {
                    return {
                        first: async () => prepared.get(...values) ?? null,
                        run: async () => ({ meta: { changes: prepared.run(...values).changes } }),
                    };
                },
            };
        },
        async batch(statements) {
            sql.exec('BEGIN');
            try {
                const results = await Promise.all(statements.map(statement => statement.run()));
                sql.exec('COMMIT');
                return results;
            } catch (error) {
                sql.exec('ROLLBACK');
                throw error;
            }
        },
    };
    return { sql, d1 };
}

function testWorker(t) {
    const { sql, d1 } = localDatabase(t);
    const env = {
        CLOUD_SAVE_DB: d1,
        CLOUD_SAVE_SESSION_SECRET: 'test-only-secret-never-used-in-a-live-worker',
        GITHUB_OAUTH_CLIENT_ID: 'test-client',
        GITHUB_OAUTH_CLIENT_SECRET: 'test-secret',
    };
    let authorize;
    let identity = { id: 12345, login: 'Case-Synthetic' };
    const provider = t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (url === 'https://github.com/login/oauth/access_token') {
            assert.equal(init.redirect, 'manual');
            assert.equal(init.body.get('redirect_uri'), origin + prefix + '/auth/callback');
            assert.equal(init.body.get('client_secret'), env.GITHUB_OAUTH_CLIENT_SECRET);
            assert.equal(createHash('sha256').update(init.body.get('code_verifier')).digest('base64url'),
                authorize.searchParams.get('code_challenge'));
            return Response.json({ access_token: 'synthetic-token' });
        }
        assert.equal(url, 'https://api.github.com/user');
        assert.equal(init.headers.Authorization, 'Bearer synthetic-token');
        return Response.json(identity);
    });

    function request(path, options = {}) {
        const headers = new Headers(options.headers);
        if (options.cookie) headers.set('Cookie', options.cookie);
        if (options.body) headers.set('Content-Type', 'application/json');
        if (options.method === 'POST' || options.body) headers.set('Origin', options.origin ?? origin);
        return new Request(origin + prefix + path, {
            headers,
            method: options.method ?? (options.body ? 'POST' : 'GET'),
            body: options.body && JSON.stringify(options.body),
        });
    }

    function call(path, options) {
        return cloudAuth(request(path, options), env, path.split('?')[0]);
    }

    async function startOAuth(mode, session) {
        const response = await call('/auth/github?mode=' + mode, { cookie: session });
        assert.equal(response.status, 303);
        authorize = new URL(response.headers.get('Location'));
        assert.equal(authorize.origin, 'https://github.com');
        assert.equal(authorize.searchParams.get('scope'), '');
        assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
        assert.equal(authorize.searchParams.get('redirect_uri'), origin + prefix + '/auth/callback');
        return {
            path: '/auth/callback?code=synthetic-code&state=' + authorize.searchParams.get('state'),
            cookie: getCookie(response),
        };
    }

    async function github(mode, currentCookie) {
        const flow = await startOAuth(mode, currentCookie);
        const response = await call(flow.path, { cookie: [flow.cookie, currentCookie].filter(Boolean).join('; ') });
        assert.equal(response.headers.get('Location'), '/?cloud-save=1');
        return getCookie(response, 1);
    }

    return { sql, env, request, call, github, startOAuth, provider, setIdentity: value => { identity = value; } };
}

function getCookie(response, index = 0) {
    const cookie = response.headers.getSetCookie()[index];
    assert.match(cookie, /; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax$/);
    return cookie.split(';')[0];
}

test('GitHub enrolment, independent login, GitHub fallback and reset share one account', async t => {
    const worker = testWorker(t);
    const { call, github, env, request } = worker;
    assert.deepEqual(await (await call('/auth/session')).json(), { state: 'signed-out' });
    assert.equal((await call('/auth/setup', { body: { username: 'Synthetic', password: originalPassword } })).status, 401);

    const setup = await github('signup');
    assert.deepEqual(await (await call('/auth/session', { cookie: setup })).json(),
        { state: 'setup', username: 'Case-Synthetic' });
    assert.equal(await cloudSession(request('/auth/session', { cookie: setup }), env), null);
    const weak = await call('/auth/setup', { cookie: setup, body: { username: 'Synthetic', password: 'weak' } });
    assert.deepEqual(await weak.json(), { error: 'invalid-password' });

    const configured = await call('/auth/setup', { cookie: setup, body: { username: 'Synthetic', password: originalPassword } });
    const firstSession = getCookie(configured);
    const ready = await configured.json();
    assert.deepEqual(ready, { state: 'ready', username: 'Synthetic', userId: ready.userId });
    assert.deepEqual(await cloudSession(request('/auth/session', { cookie: firstSession }), env),
        { id: ready.userId, username: 'Synthetic' });
    assert.deepEqual(await (await call('/auth/session', { cookie: setup })).json(), { state: 'signed-out' });
    assert.deepEqual(await (await call('/auth/session', {
        cookie: firstSession.slice(0, -1) + (firstSession.endsWith('A') ? 'B' : 'A'),
    })).json(), { state: 'signed-out' });
    const { password_hash } = worker.sql.prepare('SELECT password_hash FROM cloud_auth_users').get();
    assert.match(password_hash, /^pbkdf2\$100000\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    const [, , salt, proof] = password_hash.split('$');
    assert.equal(proof, pbkdf2Sync(originalPassword, Buffer.from(salt, 'base64url'), 100_000, 32, 'sha256')
        .toString('base64url'));

    const derivation = t.mock.method(crypto.subtle, 'deriveBits');
    const unknown = await call('/auth/login', { body: { username: 'unknown', password: originalPassword } });
    assert.deepEqual(await unknown.json(), { error: 'invalid-credentials' });
    const independent = await call('/auth/login', { body: { username: 'synthetic', password: originalPassword } });
    assert.deepEqual(await independent.json(), ready);
    const derivationCosts = derivation.mock.calls.map(({ arguments: [params, , bits] }) =>
        [params.hash, params.iterations, params.salt.byteLength, bits]);
    assert.deepEqual(derivationCosts, Array(2).fill(['SHA-256', 100_000, 16, 256]));
    const secondSession = getCookie(independent);
    worker.setIdentity({ id: 12345, login: 'Renamed-Synthetic' });
    const thirdSession = await github('signup');
    assert.deepEqual(await (await call('/auth/session', { cookie: thirdSession })).json(), ready);

    const reset = await github('reset', thirdSession);
    assert.deepEqual(await (await call('/auth/session', { cookie: reset })).json(), { state: 'reset', username: 'Synthetic' });
    assert.equal(await cloudSession(request('/auth/session', { cookie: reset }), env), null);
    const changed = await call('/auth/reset', { cookie: reset, body: { password: replacementPassword } });
    assert.deepEqual(await changed.json(), ready);
    const newSession = getCookie(changed);
    for (const cookie of [firstSession, secondSession, thirdSession, reset]) {
        assert.deepEqual(await (await call('/auth/session', { cookie })).json(), { state: 'signed-out' });
    }
    const stalePassword = await call('/auth/login', { body: { username: 'synthetic', password: originalPassword } });
    assert.deepEqual(await stalePassword.json(), { error: 'invalid-credentials' });
    assert.deepEqual(await (await call('/auth/login', { body: { username: 'synthetic', password: replacementPassword } })).json(), ready);

    assert.equal((await call('/auth/logout', { method: 'POST', cookie: newSession, origin: 'https://elsewhere.example' })).status, 403);
    assert.equal((await call('/auth/logout', { method: 'POST', cookie: newSession })).status, 200);
    assert.deepEqual(await (await call('/auth/session', { cookie: newSession })).json(), { state: 'signed-out' });
});

test('OAuth state is bound to the browser, single-use and removed when expired', async t => {
    const { call, startOAuth, provider, env, sql } = testWorker(t);
    const flow = await startOAuth('signup');
    assert.equal((await call(flow.path)).headers.get('Location'), '/?cloud-save=1&cloud-error=oauth-state');
    assert.equal(provider.mock.callCount(), 0);
    assert.equal((await call(flow.path, { cookie: flow.cookie })).headers.get('Location'), '/?cloud-save=1');
    assert.equal((await call(flow.path, { cookie: flow.cookie })).headers.get('Location'), '/?cloud-save=1&cloud-error=oauth-state');
    assert.equal(provider.mock.callCount(), 2);

    await startOAuth('signup');
    sql.exec('UPDATE cloud_auth_oauth_flows SET expires_at = 1; UPDATE cloud_auth_rate_limits SET expires_at = 1');
    await purgeCloudAuth(env);
    assert.equal(sql.prepare('SELECT count(*) AS count FROM cloud_auth_oauth_flows').get().count, 0);
    assert.equal(sql.prepare('SELECT count(*) AS count FROM cloud_auth_rate_limits').get().count, 0);
});

test('rejects other origins and rate limits repeated login requests per IP', async t => {
    t.mock.method(Date, 'now', () => 1_800_000_030_000);
    const { call } = testWorker(t);
    const body = { username: '', password: originalPassword };
    assert.equal((await call('/auth/login', { origin: 'https://elsewhere.example', body })).status, 403);
    for (let count = 0; count < 30; count++) {
        assert.equal((await call('/auth/login', { headers: { 'CF-Connecting-IP': '192.0.2.1' }, body })).status, 401);
    }
    const limited = await call('/auth/login', { headers: { 'CF-Connecting-IP': '192.0.2.1' }, body });
    assert.equal(limited.status, 429);
    assert.deepEqual(await limited.json(), { error: 'rate-limited' });
    assert.equal(limited.headers.get('Cache-Control'), 'no-store');
    assert.ok(Number(limited.headers.get('Retry-After')) > 0);
    assert.equal((await call('/auth/login', { headers: { 'CF-Connecting-IP': '192.0.2.2' }, body })).status, 401);
});

test('can retain GitHub login names at both ends of the supported length', async t => {
    const { call, github, setIdentity } = testWorker(t);
    for (const [id, username] of [[1, 'Q'], [2, 'GitHub' + 'A'.repeat(33)]]) {
        setIdentity({ id, login: username });
        const cookie = await github('signup');
        const response = await call('/auth/setup', { cookie, body: { username, password: originalPassword } });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).username, username);
    }
});
