// P4-10 preference HTTP API tests. Express + preferences router,
// x-test-user identity. No sleeps, no network, no DB.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { MemoryService, MemoryMemoryStore } = require('../src/services/memoryService');
const { PreferenceService } = require('../src/services/preferenceService');
const preferencesRouter = require('../src/routes/preferences');

let server = null;
let baseUrl = null;
let svc = null;
let prefs = null;
let seq = 0;

function body(over = {}) {
    return {
        category: 'response_style', value: 'keep answers short',
        content: 'User prefers short answers.', source: 'user_explicit', ...over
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
    svc = new MemoryService({
        store: new MemoryMemoryStore(),
        now: () => 1700000000000,
        idGen: () => `memory_${(++seq).toString(16).padStart(24, '0')}`
    });
    prefs = new PreferenceService({ memories: svc });
    const app = express();
    app.use(express.json());
    app.set('preferenceService', prefs);
    app.use('/api', (req, res, next) => {
        const u = req.headers['x-test-user'];
        if (u) req.user = { username: String(u) };
        next();
    });
    app.use('/api', preferencesRouter);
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

describe('preference api', () => {
    it('POST creates; client ownerId is ignored-or-rejected', async () => {
        const r = await call('POST', '/api/preferences', { body: body() });
        assert.equal(r.status, 201);
        assert.equal(r.json.preference.state, 'active');
        const evil = await call('POST', '/api/preferences', { body: { ...body(), ownerId: 'mallory' } });
        assert.equal(evil.status, 400);
        assert.equal(evil.json.code, 'MEMORY_FORBIDDEN');
    });
    it('POST validation carries structured codes', async () => {
        const c = await call('POST', '/api/preferences', { body: body({ category: 'mood' }) });
        assert.equal(c.json.code, 'PREFERENCE_INVALID_CATEGORY');
        const s = await call('POST', '/api/preferences', { body: body({ source: 'model_inferred' }) });
        assert.equal(s.json.code, 'PREFERENCE_INVALID_SOURCE');
        const f = await call('POST', '/api/preferences', { body: body({ source: 'imported', confidence: 2 }) });
        assert.equal(f.json.code, 'PREFERENCE_INVALID_CONFIDENCE');
        const u = await call('POST', '/api/preferences', { body: { ...body(), status: 'deleted' } });
        assert.equal(u.status, 400);
    });
    it('GET list filters and GET one', async () => {
        await call('POST', '/api/preferences', { body: body({ category: 'language', value: 'zh-TW' }) });
        const l = await call('GET', '/api/preferences', { query: '?category=language' });
        assert.equal(l.json.returnedCount, 1);
        const id = l.json.preferences[0].memoryId;
        const g = await call('GET', `/api/preferences/${id}`);
        assert.equal(g.status, 200);
        assert.equal(g.json.preference.value, 'zh-TW');
        const miss = await call('GET', `/api/preferences/memory_${'f'.repeat(24)}`);
        assert.equal(miss.status, 404);
        assert.equal(miss.json.code, 'PREFERENCE_NOT_FOUND');
    });
    it('non-preference memory id is not found', async () => {
        const m = await svc.createMemory({ ownerId: 'alice', type: 'fact', content: 'plain fact' });
        const r = await call('GET', `/api/preferences/${m.memoryId}`);
        assert.equal(r.status, 404);
        assert.equal(r.json.code, 'PREFERENCE_NOT_FOUND');
    });
    it('PATCH updates with CAS; stale conflicts', async () => {
        const c = await call('POST', '/api/preferences', { body: body() });
        const id = c.json.memoryId;
        const p = await call('PATCH', `/api/preferences/${id}`, { body: { value: 'detailed answers', expectedVersion: 1 } });
        assert.equal(p.json.preference.value, 'detailed answers');
        const stale = await call('PATCH', `/api/preferences/${id}`, { body: { value: 'stale', expectedVersion: 1 } });
        assert.equal(stale.status, 409);
        assert.equal(stale.json.code, 'PREFERENCE_VERSION_CONFLICT');
    });
    it('revoke then repeat revoke; revoked leaves effective list', async () => {
        const c = await call('POST', '/api/preferences', { body: body() });
        const id = c.json.memoryId;
        const r = await call('POST', `/api/preferences/${id}/revoke`, { body: { expectedVersion: 1 } });
        assert.equal(r.json.preference.state, 'revoked');
        const again = await call('POST', `/api/preferences/${id}/revoke`, { body: {} });
        assert.equal(again.json.preference.state, 'revoked');
        const l = await call('GET', '/api/preferences');
        assert.equal(l.json.returnedCount, 0);
    });
    it('replace swaps active preference with history', async () => {
        const c = await call('POST', '/api/preferences', { body: body({ value: 'short' }) });
        const id = c.json.memoryId;
        const r = await call('POST', `/api/preferences/${id}/replace`, { body: { value: 'long', content: 'Changed mind.', expectedVersion: 1 } });
        assert.equal(r.json.new.preference.value, 'long');
        assert.equal(r.json.old.preference.state, 'replaced');
        const l = await call('GET', '/api/preferences');
        assert.equal(l.json.preferences[0].preference.value, 'long');
    });
    it('context endpoint returns bounded preferences', async () => {
        await call('POST', '/api/preferences', { body: body() });
        const r = await call('POST', '/api/preferences/context', { body: {} });
        assert.equal(r.status, 200);
        assert.ok(r.json.context.includes('<user_preferences>'));
        assert.ok(r.json.context.includes('keep answers short'));
    });
    it('rejects ownerId on every endpoint', async () => {
        const c = await call('POST', '/api/preferences', { body: body() });
        const id = c.json.memoryId;
        const g = await call('GET', '/api/preferences?ownerId=mallory');
        assert.equal(g.status, 400);
        assert.equal(g.json.code, 'MEMORY_FORBIDDEN');
        const p = await call('PATCH', `/api/preferences/${id}`, { body: { value: 'x', expectedVersion: 1, ownerId: 'mallory' } });
        assert.equal(p.status, 400);
        const v = await call('POST', `/api/preferences/${id}/revoke`, { body: { ownerId: 'mallory' } });
        assert.equal(v.status, 400);
        const r = await call('POST', `/api/preferences/${id}/replace`, { body: { value: 'x', expectedVersion: 1, owner: 'mallory' } });
        assert.equal(r.status, 400);
        const x = await call('POST', '/api/preferences/context', { body: { ownerId: 'mallory' } });
        assert.equal(x.status, 400);
    });
    it('requires authentication and rejects malformed ids', async () => {
        const a = await call('POST', '/api/preferences', { user: null, body: body() });
        assert.equal(a.status, 401);
        const b = await call('GET', '/api/preferences/not-an-id');
        assert.equal(b.status, 404);
    });
    it('PATCH on revoked preference is rejected', async () => {
        const c = await call('POST', '/api/preferences', { body: body() });
        const id = c.json.memoryId;
        await call('POST', `/api/preferences/${id}/revoke`, { body: {} });
        const p = await call('PATCH', `/api/preferences/${id}`, { body: { value: 'x', expectedVersion: 2 } });
        assert.equal(p.status, 409);
        assert.equal(p.json.code, 'PREFERENCE_INVALID_STATE');
    });
    it('cross-user access is not found', async () => {
        const c = await call('POST', '/api/preferences', { user: 'alice', body: body() });
        const g = await call('GET', `/api/preferences/${c.json.memoryId}`, { user: 'bob' });
        assert.equal(g.status, 404);
    });
});
