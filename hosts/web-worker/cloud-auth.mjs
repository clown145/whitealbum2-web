import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const apiPrefix = '/api/cloud-save/v1';
const sessionCookie = '__Host-wa2-cloud-session';
const oauthCookie = '__Host-wa2-cloud-oauth';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const oauthLifetime = 10 * 60;
const sessionLifetime = 30 * 24 * 60 * 60;
const responseHeaders = {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
};
const usernamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const passwordIterations = 100_000;
const passwordEncoder = new TextEncoder();
const dummySalt = new Uint8Array(16);
const dummyHash = new Uint8Array(32);

function json(body, status = 200, extraHeaders) {
    const headers = new Headers(responseHeaders);
    if (extraHeaders) new Headers(extraHeaders).forEach((value, name) => headers.set(name, value));
    return Response.json(body, { status, headers });
}

function failure(status, error, headers) {
    return json({ error }, status, headers);
}

function redirect(location, cookies = []) {
    const headers = new Headers({ ...responseHeaders, Location: location });
    for (const cookie of cookies) headers.append('Set-Cookie', cookie);
    return new Response(null, { status: 303, headers });
}

function resultPage(error) {
    const query = new URLSearchParams({ 'cloud-save': '1' });
    if (error) query.set('cloud-error', error);
    return '/?' + query;
}

function cookie(name, value, seconds) {
    return `${name}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`;
}

function requestCookie(request, name) {
    const values = (request.headers.get('Cookie') ?? '').split(';').map(field => field.trim())
        .filter(field => field.startsWith(name + '='));
    if (values.length !== 1) return '';
    return values[0].slice(name.length + 1);
}

function nowSeconds() {
    return Math.floor(Date.now() / 1000);
}

function randomToken() {
    return randomBytes(32).toString('base64url');
}

function sha256(value) {
    return createHash('sha256').update(value).digest('base64url');
}

function signToken(secret, name, token) {
    return createHmac('sha256', secret).update(name + ':' + token).digest();
}

function signedCookie(env, name, token, lifetime) {
    const signature = signToken(env.CLOUD_SAVE_SESSION_SECRET, name, token).toString('base64url');
    return cookie(name, token + '.' + signature, lifetime);
}

function cookieTokenHash(request, env, name) {
    const value = requestCookie(request, name);
    if (value.length !== 87 || value[43] !== '.') return null;
    const token = value.slice(0, 43);
    const signature = value.slice(44);
    if (!tokenPattern.test(token) || !tokenPattern.test(signature)) return null;
    const expected = signToken(env.CLOUD_SAVE_SESSION_SECRET, name, token).toString('base64url');
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return null;
    return sha256(token);
}

function configured(env) {
    return env.CLOUD_SAVE_DB && typeof env.CLOUD_SAVE_SESSION_SECRET === 'string'
        && env.CLOUD_SAVE_SESSION_SECRET.length >= 32;
}

async function readJson(message, maximum) {
    const mediaType = message.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
    if (mediaType !== 'application/json' || !message.body) return null;
    const reader = message.body.getReader();
    const bytes = new Uint8Array(maximum);
    let length = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value.byteLength > bytes.length - length) {
                await reader.cancel();
                return null;
            }
            bytes.set(value, length);
            length += value.byteLength;
        }
        const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
        return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
    } catch {
        return null;
    } finally {
        reader.releaseLock();
    }
}

async function currentSession(request, env) {
    const tokenHash = cookieTokenHash(request, env, sessionCookie);
    if (!tokenHash) return null;
    return env.CLOUD_SAVE_DB.prepare(`
        SELECT u.id, u.github_login, u.username, u.auth_version, s.purpose, s.token_hash
        FROM cloud_auth_sessions s
        JOIN cloud_auth_users u ON u.id = s.user_id AND u.auth_version = s.auth_version
        WHERE s.token_hash = ? AND s.expires_at > ?
    `).bind(tokenHash, nowSeconds()).first();
}

function sessionState(session) {
    if (!session) return { state: 'signed-out' };
    if (session.purpose === 'setup') return { state: 'setup', username: session.github_login };
    if (session.purpose === 'reset') return { state: 'reset', username: session.username };
    return { state: 'ready', username: session.username, userId: session.id };
}

export async function cloudSession(request, env) {
    if (!configured(env)) return null;
    const session = await currentSession(request, env);
    if (session?.purpose !== 'ready') return null;
    return { id: session.id, username: session.username };
}

async function takeRateLimit(db, name, key, limit) {
    const interval = 5 * 60;
    const expires = Math.floor(nowSeconds() / interval + 1) * interval;
    const accepted = await db.prepare(`
        INSERT INTO cloud_auth_rate_limits (rate_key, expires_at, hits) VALUES (?, ?, 1)
        ON CONFLICT (rate_key, expires_at) DO UPDATE SET hits = hits + 1 WHERE hits < ?
        RETURNING hits
    `).bind(sha256(name + ':' + key), expires, limit).first();
    return accepted ? null : failure(429, 'rate-limited', { 'Retry-After': String(Math.max(1, expires - nowSeconds())) });
}

function limitIP(request, env, name, limit) {
    return takeRateLimit(env.CLOUD_SAVE_DB, name + ':ip', request.headers.get('CF-Connecting-IP') ?? 'local', limit);
}

export async function purgeCloudAuth(env) {
    if (!env.CLOUD_SAVE_DB) return;
    const db = env.CLOUD_SAVE_DB;
    const now = nowSeconds();
    await db.batch([
        db.prepare(`DELETE FROM cloud_auth_sessions WHERE token_hash IN
            (SELECT token_hash FROM cloud_auth_sessions WHERE expires_at <= ? ORDER BY expires_at LIMIT 500)`).bind(now),
        db.prepare(`DELETE FROM cloud_auth_oauth_flows WHERE state_hash IN
            (SELECT state_hash FROM cloud_auth_oauth_flows WHERE expires_at <= ? ORDER BY expires_at LIMIT 500)`).bind(now),
        db.prepare(`DELETE FROM cloud_auth_rate_limits WHERE rowid IN
            (SELECT rowid FROM cloud_auth_rate_limits WHERE expires_at <= ? ORDER BY expires_at LIMIT 500)`).bind(now),
    ]);
}

function validPassword(password) {
    return typeof password === 'string' && password.isWellFormed() && [...password].length >= 15
        && Buffer.byteLength(password) <= 256;
}

async function derivePassword(password, salt) {
    const key = await crypto.subtle.importKey('raw', passwordEncoder.encode(password), 'PBKDF2', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits({
        name: 'PBKDF2', hash: 'SHA-256', salt, iterations: passwordIterations,
    }, key, 256));
}

async function passwordHash(password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await derivePassword(password, salt);
    return ['pbkdf2', passwordIterations, Buffer.from(salt).toString('base64url'),
        Buffer.from(hash).toString('base64url')].join('$');
}

async function verifyPassword(password, storedHash) {
    const parts = storedHash?.split('$') ?? [];
    const [algorithm, iterations, salt, hash] = parts;
    const known = parts.length === 4 && algorithm === 'pbkdf2' && iterations === String(passwordIterations)
        && /^[A-Za-z0-9_-]{22}$/.test(salt)
        && tokenPattern.test(hash);
    const computed = await derivePassword(password, known ? Buffer.from(salt, 'base64url') : dummySalt);
    return timingSafeEqual(computed, known ? Buffer.from(hash, 'base64url') : dummyHash) && known;
}

async function createSession(db, user, purpose) {
    const token = randomToken();
    const lifetime = purpose === 'ready' ? sessionLifetime : oauthLifetime;
    const created = await db.prepare(`
        INSERT INTO cloud_auth_sessions (token_hash, user_id, purpose, auth_version, expires_at)
        SELECT ?, id, ?, auth_version, ? FROM cloud_auth_users WHERE id = ? AND auth_version = ?
        RETURNING token_hash
    `).bind(sha256(token), purpose, nowSeconds() + lifetime, user.id, user.auth_version).first();
    return created ? { token, lifetime } : null;
}

function revokeCookieSession(request, env) {
    const hash = cookieTokenHash(request, env, sessionCookie);
    if (!hash) return;
    return env.CLOUD_SAVE_DB.prepare('DELETE FROM cloud_auth_sessions WHERE token_hash = ?').bind(hash).run();
}

function oauthConfigured(env) {
    return env.GITHUB_OAUTH_CLIENT_ID && env.GITHUB_OAUTH_CLIENT_SECRET;
}

async function beginOAuth(request, env, url) {
    if (!oauthConfigured(env)) return redirect(resultPage('oauth-unavailable'));
    if (request.headers.get('Sec-Fetch-Site') === 'cross-site') return failure(403, 'forbidden-origin');
    const limited = await limitIP(request, env, 'oauth', 30);
    if (limited) return limited;
    const mode = url.searchParams.get('mode') ?? 'signup';
    if (mode !== 'signup' && mode !== 'reset') return failure(400, 'invalid-request');

    const target = mode === 'reset' ? await currentSession(request, env) : null;
    const state = randomToken();
    const browserToken = randomToken();
    const verifier = randomToken();
    await env.CLOUD_SAVE_DB.prepare(`
        INSERT INTO cloud_auth_oauth_flows (state_hash, browser_hash, verifier, mode, target_user_id, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
    `).bind(sha256(state), sha256(browserToken), verifier, mode, target?.id ?? null,
        nowSeconds() + oauthLifetime).run();

    const authorization = new URL('https://github.com/login/oauth/authorize');
    authorization.search = new URLSearchParams({
        client_id: env.GITHUB_OAUTH_CLIENT_ID,
        redirect_uri: url.origin + apiPrefix + '/auth/callback',
        scope: '',
        state,
        code_challenge: sha256(verifier),
        code_challenge_method: 'S256',
        prompt: 'select_account',
    });
    return redirect(authorization.href, [signedCookie(env, oauthCookie, browserToken, oauthLifetime)]);
}

async function githubIdentity(env, url, code, verifier) {
    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            client_id: env.GITHUB_OAUTH_CLIENT_ID,
            client_secret: env.GITHUB_OAUTH_CLIENT_SECRET,
            code,
            code_verifier: verifier,
            redirect_uri: url.origin + apiPrefix + '/auth/callback',
        }),
    });
    if (!tokenResponse.ok) return null;
    const token = (await readJson(tokenResponse, 8192))?.access_token;
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/.test(token)) return null;
    const userResponse = await fetch('https://api.github.com/user', {
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'User-Agent': 'WA2-Cloud-Save' },
    });
    if (!userResponse.ok) return null;
    const user = await readJson(userResponse, 16 * 1024);
    if (!Number.isSafeInteger(user?.id) || user.id < 1 || typeof user.login !== 'string'
        || !/^[A-Za-z0-9-]{1,39}$/.test(user.login)) return null;
    return { id: String(user.id), login: user.login };
}

async function completeOAuth(request, env, url) {
    const clearOAuth = cookie(oauthCookie, '', 0);
    const fail = error => redirect(resultPage(error), [clearOAuth]);
    if (!oauthConfigured(env)) return fail('oauth-unavailable');
    const state = url.searchParams.get('state') ?? '';
    const browserHash = cookieTokenHash(request, env, oauthCookie);
    if (!tokenPattern.test(state) || !browserHash) return fail('oauth-state');
    const db = env.CLOUD_SAVE_DB;
    const flow = await db.prepare(`
        DELETE FROM cloud_auth_oauth_flows WHERE state_hash = ? AND browser_hash = ? AND expires_at > ?
        RETURNING verifier, mode, target_user_id
    `).bind(sha256(state), browserHash, nowSeconds()).first();
    if (!flow) return fail('oauth-state');
    if (url.searchParams.has('error')) return fail('oauth-cancelled');
    const code = url.searchParams.get('code') ?? '';
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(code)) return fail('oauth-state');

    let identity;
    try {
        identity = await githubIdentity(env, url, code, flow.verifier);
    } catch {
        return fail('oauth-unavailable');
    }
    if (!identity) return fail('oauth-unavailable');

    let user;
    if (flow.mode === 'reset') {
        user = await db.prepare(`
            SELECT id, username, auth_version FROM cloud_auth_users WHERE github_id = ? AND username IS NOT NULL
        `).bind(identity.id).first();
        if (!user || (flow.target_user_id && user.id !== flow.target_user_id)) return fail('reset-required');
    } else {
        user = await db.prepare(`
            INSERT INTO cloud_auth_users (id, github_id, github_login) VALUES (?, ?, ?)
            ON CONFLICT (github_id) DO UPDATE SET github_login = excluded.github_login
            RETURNING id, username, auth_version
        `).bind(randomUUID(), identity.id, identity.login).first();
    }
    const purpose = flow.mode === 'reset' ? 'reset' : user.username ? 'ready' : 'setup';
    const session = await createSession(db, user, purpose);
    if (!session) return fail('oauth-unavailable');
    await revokeCookieSession(request, env);
    return redirect(resultPage(), [clearOAuth, signedCookie(env, sessionCookie, session.token, session.lifetime)]);
}

async function login(request, env, body) {
    const limited = await limitIP(request, env, 'login', 30);
    if (limited) return limited;
    if (typeof body.username !== 'string' || !usernamePattern.test(body.username) || !validPassword(body.password)) {
        return failure(401, 'invalid-credentials');
    }
    const db = env.CLOUD_SAVE_DB;
    const usernameKey = body.username.toLowerCase();
    const userLimit = await takeRateLimit(db, 'login:user', usernameKey, 8);
    if (userLimit) return userLimit;
    const user = await db.prepare(`
        SELECT id, username, password_hash, auth_version FROM cloud_auth_users WHERE username_key = ?
    `).bind(usernameKey).first();
    if (!await verifyPassword(body.password, user?.password_hash)) return failure(401, 'invalid-credentials');
    const session = await createSession(db, user, 'ready');
    if (!session) return failure(401, 'invalid-credentials');
    await revokeCookieSession(request, env);
    return json(sessionState({ ...user, purpose: 'ready' }), 200, {
        'Set-Cookie': signedCookie(env, sessionCookie, session.token, session.lifetime),
    });
}

async function setPassword(request, env, body, purpose) {
    const db = env.CLOUD_SAVE_DB;
    const session = await currentSession(request, env);
    if (session?.purpose !== purpose) return failure(401, purpose + '-required');
    if (!validPassword(body.password)) return failure(400, 'invalid-password');
    const username = purpose === 'setup' ? body.username : session.username;
    if (typeof username !== 'string' || !usernamePattern.test(username)) return failure(400, 'invalid-username');
    const limited = await limitIP(request, env, purpose, 18) ?? await takeRateLimit(db, purpose, session.id, 6);
    if (limited) return limited;
    const storedHash = await passwordHash(body.password);
    const token = randomToken();
    const now = nowSeconds();
    const version = session.auth_version + 1;
    // The hash and version identify precisely the transition made inside this
    // batch. A stale setup/reset cannot revoke or issue sessions for a newer one.
    try {
        const [updated] = await db.batch([
            db.prepare(`
                UPDATE cloud_auth_users
                SET username = ?, username_key = ?, password_hash = ?, auth_version = ?
                WHERE id = ? AND auth_version = ?
                AND EXISTS (SELECT 1 FROM cloud_auth_sessions
                    WHERE token_hash = ? AND user_id = ? AND auth_version = ? AND purpose = ? AND expires_at > ?)
            `).bind(username, username.toLowerCase(), storedHash, version, session.id, session.auth_version,
                session.token_hash, session.id, session.auth_version, purpose, now),
            db.prepare(`
                DELETE FROM cloud_auth_sessions WHERE user_id = ?
                AND EXISTS (SELECT 1 FROM cloud_auth_users WHERE id = ? AND auth_version = ? AND password_hash = ?)
            `).bind(session.id, session.id, version, storedHash),
            db.prepare(`
                INSERT INTO cloud_auth_sessions (token_hash, user_id, purpose, auth_version, expires_at)
                SELECT ?, id, 'ready', auth_version, ? FROM cloud_auth_users
                WHERE id = ? AND auth_version = ? AND password_hash = ?
            `).bind(sha256(token), now + sessionLifetime, session.id, version, storedHash),
        ]);
        if (updated.meta.changes !== 1) return failure(401, purpose + '-required');
    } catch (error) {
        if (String(error).includes('UNIQUE constraint failed: cloud_auth_users.username_key')) {
            return failure(409, 'username-taken');
        }
        throw error;
    }
    return json(sessionState({ id: session.id, username, purpose: 'ready' }), 200, {
        'Set-Cookie': signedCookie(env, sessionCookie, token, sessionLifetime),
    });
}

export async function cloudAuth(request, env, path) {
    if (!configured(env)) return failure(503, 'unavailable');
    const url = new URL(request.url);
    const get = path === '/auth/session' || path === '/auth/github' || path === '/auth/callback';
    const post = path === '/auth/login' || path === '/auth/setup' || path === '/auth/reset' || path === '/auth/logout';
    if (!get && !post) return failure(404, 'not-found');
    const method = get ? 'GET' : 'POST';
    if (request.method !== method) return failure(405, 'method-not-allowed', { Allow: method });
    if (get) {
        if (path === '/auth/github') return beginOAuth(request, env, url);
        if (path === '/auth/callback') return completeOAuth(request, env, url);
        return json(sessionState(await currentSession(request, env)));
    }
    if (request.headers.get('Origin') !== url.origin) return failure(403, 'forbidden-origin');
    if (path === '/auth/logout') {
        await revokeCookieSession(request, env);
        const browserHash = cookieTokenHash(request, env, oauthCookie);
        if (browserHash) {
            await env.CLOUD_SAVE_DB.prepare('DELETE FROM cloud_auth_oauth_flows WHERE browser_hash = ?')
                .bind(browserHash).run();
        }
        const response = json({ state: 'signed-out' });
        response.headers.append('Set-Cookie', cookie(sessionCookie, '', 0));
        response.headers.append('Set-Cookie', cookie(oauthCookie, '', 0));
        return response;
    }
    const body = await readJson(request, 2048);
    if (!body) return failure(400, 'invalid-request');
    if (path === '/auth/login') return login(request, env, body);
    return setPassword(request, env, body, path === '/auth/setup' ? 'setup' : 'reset');
}
