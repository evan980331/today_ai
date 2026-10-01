// P4-12 profile HTTP API tests. Express + profiles router, x-test-user
// identity. No sleeps, no network, no DB.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { ProfileService, ProfileStore } = require('../src/services/profileService');
const profilesRouter = require('../src/routes/profiles');

let server = null;
let baseUrl = null;
let svc = null;
let seq = 0;

function body(over = {}) {
    return {
        category: 'language', key: 'primary_language', value: 'zh-TW',
        source: 'user_explicit', ...over
    };
}

async function call(method, path, { user = 'alice', body: payload, query = '' } = {}) {
    const headers = {};
    if (user) headers['x-test-user'] = user;
    if (payload !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}${query}`, {
        method, headers, body: payload !== undefined ? JSON.stringify(payload) : undefined
    });
    let json = null;
    try { json = await res.json(); } catch {}
    return { status: res.status, json };
}

before(async () => {
    delete process.env.DATABASE_URL;
    svc = new ProfileService({
        store: new ProfileStore(),
        now: () => 1700000000000,
        idGen: () => `profile_${(++seq).toString(16).padStart(24, '0')}`
    });
    const app = express();
    app.use(express.json());
    app.set('profileService', svc);
    app.use('/api', (req, res, next) => {
        const u = req.headers['x-test-user'];
        if (u) req.user = { username: String(u) };
        next();
    });
    app.use('/api', profilesRouter);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (server) {
        if (server.closeAllConnections) server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
});

beforeEach(() => { svc.store.clear(); });

describe('profile api', () => {
    it('POST creates; client ownerId rejected', async () => {
        const r = await call('POST', '/api/profiles', { body: body() });
        assert.equal(r.status, 201);
        assert.match(r.json.profileId, /^profile_/);
        assert.equal(r.json.state, 'active');
        const evil = await call('POST', '/api/profiles', { body: { ...body(), ownerId: 'mallory' } });
        assert.equal(evil.status, 400);
        assert.equal(evil.json.code, 'MEMORY_FORBIDDEN');
    });
    it('POST validation carries structured codes', async () => {
        const c = await call('POST', '/api/profiles', { body: body({ category: 'personality' }) });
        assert.equal(c.json.code, 'PROFILE_FORBIDDEN_CATEGORY');
        const k = await call('POST', '/api/profiles', { body: body({ key: 'Bad Key!' }) });
        assert.equal(k.json.code, 'PROFILE_INVALID_KEY');
        const s = await call('POST', '/api/profiles', { body: body({ source: 'model_inference' }) });
        assert.equal(s.json.code, 'PROFILE_INVALID_SOURCE');
        const v = await call('POST', '/api/profiles', { body: body({ value: 'password= hunter2hunter' }) });
        assert.equal(v.json.code, 'PROFILE_SECRET_CONTENT');
        const u = await call('POST', '/api/profiles', { body: { ...body(), state: 'revoked' } });
        assert.equal(u.status, 400);
    });
    it('GET list filters and GET one', async () => {
        await call('POST', '/api/profiles', { body: body() });
        const l = await call('GET', '/api/profiles', { query: '?category=language&key=primary_language' });
        assert.equal(l.json.returnedCount, 1);
        const id = l.json.profiles[0].profileId;
        const g = await call('GET', `/api/profiles/${id}`);
        assert.equal(g.status, 200);
        assert.equal(g.json.value, 'zh-TW');
        const miss = await call('GET', `/api/profiles/profile_${'f'.repeat(24)}`);
        assert.equal(miss.status, 404);
        assert.equal(miss.json.code, 'PROFILE_NOT_FOUND');
    });
    it('PATCH updates with CAS; immutable fields rejected', async () => {
        const c = await call('POST', '/api/profiles', { body: body() });
        const id = c.json.profileId;
        const p = await call('PATCH', `/api/profiles/${id}`, { body: { value: 'en-US', expectedVersion: 1 } });
        assert.equal(p.json.value, 'en-US');
        assert.equal(p.json.version, 2);
        const stale = await call('PATCH', `/api/profiles/${id}`, { body: { value: 'stale', expectedVersion: 1 } });
        assert.equal(stale.status, 409);
        assert.equal(stale.json.code, 'PROFILE_VERSION_CONFLICT');
        // Unknown PATCH fields are rejected by the route allowlist first;
        // service-level immutability is covered in profile-service tests.
        const imm = await call('PATCH', `/api/profiles/${id}`, { body: { category: 'timezone', expectedVersion: 2 } });
        assert.equal(imm.status, 400);
        assert.equal(imm.json.code, 'MEMORY_INVALID_METADATA');
    });
    it('archive revoke restore lifecycle over HTTP', async () => {
        const c = await call('POST', '/api/profiles', { body: body() });
        const id = c.json.profileId;
        const a = await call('POST', `/api/profiles/${id}/archive`, { body: { expectedVersion: 1 } });
        assert.equal(a.json.state, 'archived');
        const l = await call('GET', '/api/profiles');
        assert.equal(l.json.returnedCount, 0);
        const back = await call('POST', `/api/profiles/${id}/restore`, { body: { expectedVersion: 2 } });
        assert.equal(back.json.state, 'active');
        const v = await call('POST', `/api/profiles/${id}/revoke`, { body: { expectedVersion: 3 } });
        assert.equal(v.json.state, 'revoked');
        const dead = await call('POST', `/api/profiles/${id}/restore`, { body: { expectedVersion: 4 } });
        assert.equal(dead.status, 409);
        assert.equal(dead.json.code, 'PROFILE_INVALID_STATE');
    });
    it('replace swaps identity with history link', async () => {
        const c = await call('POST', '/api/profiles', { body: body() });
        const id = c.json.profileId;
        const r = await call('POST', `/api/profiles/${id}/replace`, { body: { value: 'en-US', expectedVersion: 1 } });
        assert.equal(r.status, 201);
        assert.equal(r.json.new.value, 'en-US');
        assert.equal(r.json.new.metadata.replacedProfileId, id);
        assert.equal(r.json.old.state, 'archived');
    });
    it('context endpoint returns bounded profiles', async () => {
        await call('POST', '/api/profiles', { body: body() });
        const r = await call('POST', '/api/profiles/context', { body: {} });
        assert.equal(r.status, 200);
        assert.ok(r.json.context.includes('<user_profile>'));
        assert.ok(r.json.context.includes('zh-TW'));
    });
    it('rejects ownerId on every endpoint', async () => {
        const c = await call('POST', '/api/profiles', { body: body() });
        const id = c.json.profileId;
        const g = await call('GET', '/api/profiles?ownerId=mallory');
        assert.equal(g.status, 400);
        const p = await call('PATCH', `/api/profiles/${id}`, { body: { value: 'x', expectedVersion: 1, ownerId: 'mallory' } });
        assert.equal(p.status, 400);
        const a = await call('POST', `/api/profiles/${id}/archive`, { body: { ownerId: 'mallory' } });
        assert.equal(a.status, 400);
        const r = await call('POST', `/api/profiles/${id}/replace`, { body: { value: 'x', expectedVersion: 1, owner: 'mallory' } });
        assert.equal(r.status, 400);
        const x = await call('POST', '/api/profiles/context', { body: { ownerId: 'mallory' } });
        assert.equal(x.status, 400);
    });
    it('requires authentication and rejects malformed ids', async () => {
        const a = await call('POST', '/api/profiles', { user: null, body: body() });
        assert.equal(a.status, 401);
        const b = await call('GET', '/api/profiles/not-an-id');
        assert.equal(b.status, 404);
    });
    it('scoped creation and state-filtered listing', async () => {
        const r = await call('POST', '/api/profiles', { body: body({ workspaceId: 'ws_9', key: 'w', value: 'v' }) });
        assert.equal(r.json.scope, 'workspace');
        await call('POST', `/api/profiles/${r.json.profileId}/archive`, { body: { expectedVersion: 1 } });
        const h = await call('GET', '/api/profiles', { query: '?state=archived&workspaceId=ws_9' });
        assert.equal(h.json.returnedCount, 1);
        const bad = await call('GET', '/api/profiles', { query: '?limit=0' });
        assert.equal(bad.status, 400);
    });
    it('imported creation and confidence validation over HTTP', async () => {
        const missing = await call('POST', '/api/profiles', { body: body({ source: 'imported', explicit: false }) });
        assert.equal(missing.status, 400);
        assert.equal(missing.json.code, 'PROFILE_INVALID_CONFIDENCE');
        const ok = await call('POST', '/api/profiles', { body: body({ source: 'imported', explicit: false, confidence: 0.5, key: 'k', value: 'v' }) });
        assert.equal(ok.status, 201);
        const badConf = await call('PATCH', `/api/profiles/${ok.json.profileId}`, { body: { confidence: 5, expectedVersion: 1 } });
        assert.equal(badConf.status, 400);
    });
    it('replace requires version and context filters revoked', async () => {
        const c = await call('POST', '/api/profiles', { body: body() });
        const nov = await call('POST', `/api/profiles/${c.json.profileId}/replace`, { body: { value: 'x' } });
        assert.equal(nov.status, 409);
        await call('POST', `/api/profiles/${c.json.profileId}/revoke`, { body: { expectedVersion: 1 } });
        const ctx = await call('POST', '/api/profiles/context', { body: {} });
        assert.equal(ctx.json.context, '');
    });
    it('PATCH metadata and invalid confidence over HTTP', async () => {
        const c = await call('POST', '/api/profiles', { body: body() });
        const id = c.json.profileId;
        const m = await call('PATCH', `/api/profiles/${id}`, { body: { metadata: { origin: 'ui' }, expectedVersion: 1 } });
        assert.deepEqual(m.json.metadata, { origin: 'ui' });
        const bad = await call('PATCH', `/api/profiles/${id}`, { body: { confidence: -1, expectedVersion: 2 } });
        assert.equal(bad.status, 400);
    });
    it('replace with category override and bad context budget', async () => {
        const c = await call('POST', '/api/profiles', { body: body() });
        const r = await call('POST', `/api/profiles/${c.json.profileId}/replace`, { body: { category: 'timezone', key: 'tz', value: 'UTC', expectedVersion: 1 } });
        assert.equal(r.json.new.category, 'timezone');
        const bad = await call('POST', '/api/profiles/context', { body: { maxChars: 99999 } });
        assert.equal(bad.status, 400);
    });
    it('cross-user access fails closed', async () => {
        const c = await call('POST', '/api/profiles', { user: 'alice', body: body() });
        const g = await call('GET', `/api/profiles/${c.json.profileId}`, { user: 'bob' });
        assert.equal(g.status, 404);
        const p = await call('PATCH', `/api/profiles/${c.json.profileId}`, { user: 'bob', body: { value: 'x', expectedVersion: 1 } });
        assert.equal(p.status, 404);
    });
});
