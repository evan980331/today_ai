// P4-13 personalization HTTP API tests. Express + personalization router,
// x-test-user identity. Read-only endpoints. No sleeps, no network, no DB.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { MemoryService, MemoryMemoryStore } = require('../src/services/memoryService');
const { MemoryRetrievalService } = require('../src/services/memoryRetrievalService');
const { PreferenceService } = require('../src/services/preferenceService');
const { HabitService, ObservationStore, HabitStore } = require('../src/services/habitService');
const { ProfileService, ProfileStore } = require('../src/services/profileService');
const { PersonalizationService } = require('../src/services/personalizationService');
const personalizationRouter = require('../src/routes/personalization');

let server = null;
let baseUrl = null;
let ctx = null;
let mseq = 0;
let hseq = 0;
let pseq = 0;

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
    const now = () => 1700000000000;
    const memSvc = new MemoryService({ store: new MemoryMemoryStore(), now, idGen: () => `memory_${(++mseq).toString(16).padStart(24, '0')}` });
    const prefs = new PreferenceService({ memories: memSvc });
    const habits = new HabitService({
        observationStore: new ObservationStore(), habitStore: new HabitStore(),
        now, idGen: (p) => `${p}_${(++hseq).toString(16).padStart(24, '0')}`, preferenceService: prefs
    });
    const profiles = new ProfileService({
        store: new ProfileStore(), now, idGen: () => `profile_${(++pseq).toString(16).padStart(24, '0')}`
    });
    const memories = new MemoryRetrievalService({ memories: memSvc, now });
    const person = new PersonalizationService({ profiles, preferences: prefs, habits, memories });
    ctx = { memSvc, prefs, habits, profiles, person };
    const app = express();
    app.use(express.json());
    app.set('personalizationService', person);
    app.use('/api', (req, res, next) => {
        const u = req.headers['x-test-user'];
        if (u) req.user = { username: String(u) };
        next();
    });
    app.use('/api', personalizationRouter);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (server) {
        if (server.closeAllConnections) server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
});

beforeEach(() => {
    ctx.memSvc.store.map.clear();
    ctx.habits.observations.clear();
    ctx.habits.habits.clear();
    ctx.profiles.store.clear();
});

async function seed() {
    await ctx.profiles.createProfile({ ownerId: 'alice', category: 'timezone', key: 'tz', value: 'Asia/Taipei', source: 'user_explicit' });
    await ctx.prefs.createPreference({ ownerId: 'alice', category: 'language', value: 'en', content: 'Prefer English.', source: 'user_explicit', importance: 3 });
}

describe('personalization api', () => {
    it('requires authentication on all endpoints', async () => {
        const a = await call('POST', '/api/personalization/context', { user: null, body: {} });
        assert.equal(a.status, 401);
        const b = await call('GET', '/api/personalization', { user: null });
        assert.equal(b.status, 401);
        const c = await call('POST', '/api/personalization/resolve', { user: null, body: {} });
        assert.equal(c.status, 401);
    });
    it('rejects client ownerId on all endpoints', async () => {
        const a = await call('POST', '/api/personalization/context', { body: { ownerId: 'mallory' } });
        assert.equal(a.status, 400);
        assert.equal(a.json.code, 'PERSONALIZATION_FORBIDDEN');
        const b = await call('GET', '/api/personalization', { query: '?ownerId=mallory' });
        assert.equal(b.status, 400);
        const c = await call('POST', '/api/personalization/resolve', { body: { owner: 'mallory' } });
        assert.equal(c.status, 400);
    });
    it('rejects unknown fields', async () => {
        const a = await call('POST', '/api/personalization/context', { body: { wipe: true } });
        assert.equal(a.status, 400);
        const b = await call('POST', '/api/personalization/resolve', { body: { maxChars: 100 } });
        assert.equal(b.status, 400);
        const c = await call('GET', '/api/personalization', { query: '?limit=5' });
        assert.equal(c.status, 400);
    });
    it('validates scope query and budgets', async () => {
        const a = await call('POST', '/api/personalization/context', { body: { taskId: 'bad' } });
        assert.equal(a.status, 400);
        assert.equal(a.json.code, 'PERSONALIZATION_INVALID_SCOPE');
        const b = await call('POST', '/api/personalization/context', { body: { query: 42 } });
        assert.equal(b.status, 400);
        assert.equal(b.json.code, 'PERSONALIZATION_INVALID_QUERY');
        const c = await call('POST', '/api/personalization/context', { body: { maxChars: 99999 } });
        assert.equal(c.status, 400);
        const d = await call('POST', '/api/personalization/context', { body: { includeHabitCandidates: 'yes' } });
        assert.equal(d.status, 400);
    });
    it('POST context returns the full envelope', async () => {
        await seed();
        const r = await call('POST', '/api/personalization/context', { body: {} });
        assert.equal(r.status, 200);
        assert.ok(r.json.context.includes('<personalization_context>'));
        assert.ok(Array.isArray(r.json.resolved));
        assert.ok(Array.isArray(r.json.conflicts));
        assert.ok(Array.isArray(r.json.sources));
        assert.ok(r.json.counts);
        assert.equal(typeof r.json.truncated, 'boolean');
    });
    it('GET summary has no context string', async () => {
        await seed();
        const r = await call('GET', '/api/personalization');
        assert.equal(r.status, 200);
        assert.ok(!('context' in r.json));
        assert.equal(r.json.counts.profile, 1);
        assert.equal(r.json.counts.preference, 1);
        const f = await call('GET', '/api/personalization', { query: '?taskId=bad' });
        assert.equal(f.status, 400);
    });
    it('POST resolve inspects deterministically', async () => {
        await seed();
        const a = await call('POST', '/api/personalization/resolve', { body: {} });
        const b = await call('POST', '/api/personalization/resolve', { body: {} });
        assert.deepEqual(a.json, b.json);
        assert.ok(!('context' in a.json));
    });
    it('resolve honors scope filters and candidate flag', async () => {
        await seed();
        const scoped = await call('POST', '/api/personalization/resolve', { body: { workspaceId: 'ws_far' } });
        assert.ok(scoped.json.resolved.every((e) => e.scope === 'global'));
        const bad = await call('POST', '/api/personalization/resolve', { body: { conversationId: 'bad id' } });
        assert.equal(bad.status, 400);
    });
    it('GET summary supports query and candidate params', async () => {
        await seed();
        const q = await call('GET', '/api/personalization', { query: '?query=Asia' });
        assert.equal(q.status, 200);
        const badFlag = await call('GET', '/api/personalization', { query: '?includeHabitCandidates=maybe' });
        assert.equal(badFlag.status, 400);
        const okFlag = await call('GET', '/api/personalization', { query: '?includeHabitCandidates=true' });
        assert.equal(okFlag.status, 200);
    });
    it('tiny budgets yield empty context with truncation', async () => {
        await seed();
        const r = await call('POST', '/api/personalization/context', { body: { maxChars: 1 } });
        assert.equal(r.status, 200);
        assert.equal(r.json.context, '');
        assert.equal(r.json.truncated, true);
        const edge = await call('POST', '/api/personalization/context', { body: { maxChars: 20000 } });
        assert.equal(edge.json.truncated, false);
    });
    it('resolve accepts query and task scope', async () => {
        await seed();
        const r = await call('POST', '/api/personalization/resolve', { body: { query: 'Taipei', taskId: `task_${'a'.repeat(24)}` } });
        assert.equal(r.status, 200);
        assert.ok(Array.isArray(r.json.resolved));
        const bad = await call('POST', '/api/personalization/resolve', { body: { conversationId: 'nope nope' } });
        assert.equal(bad.status, 400);
        assert.equal(bad.json.code, 'PERSONALIZATION_INVALID_SCOPE');
    });
    it('empty bodies are valid read requests', async () => {
        const a = await call('POST', '/api/personalization/context', { body: {} });
        assert.equal(a.json.truncated, false);
        const b = await call('POST', '/api/personalization/resolve', { body: {} });
        assert.deepEqual(b.json.resolved, []);
        assert.deepEqual(b.json.counts, { profile: 0, preference: 0, habit: 0, memory: 0, conflicts: 0 });
    });
    it('context accepts query workspace and candidate flag', async () => {
        await seed();
        const r = await call('POST', '/api/personalization/context', { body: { query: 'Taipei', workspaceId: 'ws_1', includeHabitCandidates: true } });
        assert.equal(r.status, 200);
        assert.ok(r.json.context.includes('Asia/Taipei'));
    });
    it('resolve with conversation scope narrows', async () => {
        await seed();
        const conv = `conversation-${'c'.repeat(8)}`;
        const r = await call('POST', '/api/personalization/resolve', { body: { conversationId: conv } });
        assert.equal(r.status, 200);
        assert.ok(r.json.resolved.every((e) => e.scope === 'global'));
    });
    it('cross-user data never leaks', async () => {
        await seed();
        const r = await call('POST', '/api/personalization/context', { user: 'bob', body: {} });
        assert.equal(r.status, 200);
        assert.equal(r.json.context, '');
        assert.deepEqual(r.json.resolved, []);
    });
    it('endpoints are read-only across all layers', async () => {
        await seed();
        async function counts() {
            return {
                memories: (await ctx.memSvc.listMemories('alice')).length,
                preferences: (await ctx.prefs.retrievePreferences({ ownerId: 'alice' })).totalCandidates,
                habits: (await ctx.habits.listHabits({ ownerId: 'alice' })).totalCandidates,
                profiles: (await ctx.profiles.listProfiles({ ownerId: 'alice' })).totalCandidates
            };
        }
        const before = await counts();
        await call('POST', '/api/personalization/context', { body: { includeHabitCandidates: true } });
        await call('GET', '/api/personalization');
        await call('POST', '/api/personalization/resolve', { body: { query: 'x' } });
        assert.deepEqual(await counts(), before);
    });
});
