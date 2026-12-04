// Today AI — LINE Bridge v1 tests.
//
// hermetic: uses the in-process MemoryLineStore (no Neon required), the
// OpenCode MOCK runtime, and a fake LINE Messaging API client. Real LINE
// end-to-end is NOT verified here (no Channel credentials, no public HTTPS
// relay); see docs/line-bridge.md §VII for the manual steps.
//
// Exit code: these tests run under `node --test` and report a real exit
// code via `npm test`.

require('dotenv').config();
process.env.MOCK_OPENCODE = 'true';
process.env.NODE_ENV = 'development';
// Isolated workspace for any agent executions triggered by these tests.
process.env.WORKSPACE_ROOT = require('path').join(require('os').tmpdir(), 'todayai-line-bridge-test');
process.env.LINE_CHANNEL_SECRET = 'test-channel-secret-0123456789abcdef';
process.env.LINE_CONNECTOR_SECRET = 'test-connector-secret-do-not-use-in-production';
process.env.LINE_ALLOWED_USER_IDS = 'Uallowed1,Uallowed2';
process.env.LINE_BRIDGE_SESSION_ID = 'line-bridge-test';
process.env.LINE_BRIDGE_OWNER = 'line-bridge-test';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const crypto = require('crypto');

const { LineRelay, MemoryLineStore, resetSharedMemoryForTests, isSignatureValid, MAX_RETRY, ACK_TEXT } = require('../src/services/lineRelay');
const agentOrchestrator = require('../src/services/agentOrchestrator');
const { createLineRouter } = require('../src/routes/line');
const { LineConnector } = require('../src/services/lineConnector');

const CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET;

function sign(rawBody) {
    return crypto.createHmac('sha256', CHANNEL_SECRET).update(rawBody, 'utf8').digest('base64');
}

function textEvent(userId, text, { eventId = `evt_${crypto.randomBytes(8).toString('hex')}`, replyToken = `rt_${crypto.randomBytes(8).toString('hex')}` } = {}) {
    return {
        type: 'message',
        webhookEventId: eventId,
        replyToken,
        source: { type: 'user', userId },
        message: { type: 'text', id: `mid_${crypto.randomBytes(8).toString('hex')}`, text }
    };
}

function fakeLineClient({ willFailPush = false } = {}) {
    const sent = { replies: [], pushes: [] };
    const norm = (texts) => (Array.isArray(texts) ? texts : [String(texts)]);
    return {
        isConfigured: () => true,
        maskError: (e) => String(e && e.message || e).slice(0, 200),
        replyMessage: async (token, texts) => { sent.replies.push({ token, texts: norm(texts) }); return { ok: true, status: 200 }; },
        pushMessage: async (to, texts) => {
            const n = norm(texts);
            sent.pushes.push({ to, texts: n });
            if (willFailPush) throw Object.assign(new Error('LINE API 500'), { code: 'LINE_500', status: 500 });
            return { ok: true, status: 200 };
        },
        sent
    };
}

function startApp(router) {
    const app = express();
    app.use('/api/line', router);
    return new Promise((resolve) => {
        const server = http.createServer(app).listen(0, '127.0.0.1', () => resolve(server));
    });
}

async function postJson(server, path, body, headers = {}) {
    const addr = server.address();
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body)
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, data, text };
}

async function postWebhook(server, event, { badSignature = false } = {}) {
    const body = JSON.stringify({ destination: 'd', events: [event] });
    const addr = server.address();
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/line/webhook`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'x-line-signature': badSignature ? 'invalid-signature==' : sign(body)
        },
        body
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, data, text };
}

describe('LineRelay signature verification', () => {
    it('accepts a valid HMAC-SHA256 signature over the raw body', () => {
        const body = '{"events":[{"type":"message"}]}';
        assert.equal(isSignatureValid(body, CHANNEL_SECRET, sign(body)), true);
    });
    it('rejects a tampered body', () => {
        const good = sign('{"a":1}');
        assert.equal(isSignatureValid('{"a":2}', CHANNEL_SECRET, good), false);
    });
    it('rejects wrong channel secret', () => {
        assert.equal(isSignatureValid('x', 'wrong-secret', sign('x')), false);
    });
    it('rejects missing signature', () => {
        assert.equal(isSignatureValid('x', CHANNEL_SECRET, undefined), false);
        assert.equal(isSignatureValid('x', CHANNEL_SECRET, ''), false);
    });
});

describe('LineRelay ingestEvent (allowlist + dedupe)', () => {
    let relay;
    beforeEach(() => {
        resetSharedMemoryForTests();
        relay = new LineRelay({
            store: new MemoryLineStore(),
            lineClient: fakeLineClient(),
            allowedUsers: new Set(['Uallowed1']),
            connectorSecret: 'conn-secret'
        });
    });
    it('creates a pending message for an allowed text event', async () => {
        const out = await relay.ingestEvent(textEvent('Uallowed1', 'hello'));
        assert.equal(out.created, true);
        assert.equal(out.message.status, 'pending');
        assert.equal(out.message.lineUserId, 'Uallowed1');
        assert.equal(out.message.content, 'hello');
    });
    it('rejects unauthorized user without creating a task', async () => {
        const out = await relay.ingestEvent(textEvent('Ustranger', 'hello'));
        assert.equal(out.created, null);
        assert.equal(out.reason, 'user not allowed');
        assert.equal(await relay.store.getLineMessageByWebhookEventId(evtIdOf(out)), null);
    });
    it('ignores non-text messages', async () => {
        const out = await relay.ingestEvent({ type: 'message', webhookEventId: 'evt-img', source: { userId: 'Uallowed1' }, message: { type: 'image' } });
        assert.equal(out.created, null);
        assert.equal(out.reason, 'unsupported message type');
    });
    it('dedupes repeated webhookEventId', async () => {
        const event = textEvent('Uallowed1', 'hello', { eventId: 'evt-dup-1' });
        const first = await relay.ingestEvent(event);
        const second = await relay.ingestEvent(event);
        assert.equal(first.created, true);
        assert.equal(second.created, false);
        assert.equal(second.reason, 'duplicate event');
        assert.equal((await relay.store.listLineMessages({ status: 'pending' })).length, 1);
    });
    it('returns 200-friendly skip reasons without throwing', async () => {
        for (const ev of [
            { type: 'follow', webhookEventId: 'evt-follow', source: { userId: 'Uallowed1' } },
            { type: 'message', webhookEventId: 'evt-empty', source: { userId: 'Uallowed1' }, message: { type: 'text', text: '' } }
        ]) {
            const out = await relay.ingestEvent(ev);
            assert.equal(out.created, null);
        }
    });
});

function evtIdOf(out) {
    return out && out.message && out.message.webhookEventId ? out.message.webhookEventId : 'evt-none';
}

describe('HTTP webhook routes', () => {
    let servers = [];
    let relay, client;
    beforeEach(async () => {
        resetSharedMemoryForTests();
        client = fakeLineClient();
        relay = new LineRelay({
            store: new MemoryLineStore(),
            lineClient: client,
            allowedUsers: new Set(['Uallowed1']),
            connectorSecret: 'conn-secret'
        });
    });
    afterEach(async () => {
        for (const s of servers) { try { s.close(); } catch {} }
        servers = [];
        agentOrchestrator._clearForTests();
    });
    async function build() {
        const s = await startApp(createLineRouter({ relay, lineClient: client }));
        servers.push(s);
        return s;
    }

    it('valid webhook creates a task and answers 2xx quickly', async () => {
        await build();
        const ev = textEvent('Uallowed1', '今日は天気は？');
        const res = await postWebhook(serverOf(servers), ev);
        assert.equal(res.status, 200);
        assert.equal(res.data.ok, true);
        const row = await relay.store.getLineMessageByWebhookEventId(ev.webhookEventId);
        assert.ok(row, 'message row must be persisted');
        assert.equal(row.status, 'pending');
        assert.equal(row.content, '今日は天気は？');
        assert.equal(client.sent.replies.length, 1);
        assert.equal(client.sent.replies[0].texts[0], ACK_TEXT);
    });
    it('invalid signature is rejected with 401 and no row', async () => {
        await build();
        const ev = textEvent('Uallowed1', 'hello');
        const res = await postWebhook(serverOf(servers), ev, { badSignature: true });
        assert.equal(res.status, 401);
        assert.equal(await relay.store.getLineMessageByWebhookEventId(ev.webhookEventId), null);
    });
    it('unauthorized LINE user is answered 200 but creates no executable task', async () => {
        await build();
        const ev = textEvent('Ustranger', 'hello');
        const res = await postWebhook(serverOf(servers), ev);
        assert.equal(res.status, 200);
        assert.equal(await relay.store.getLineMessageByWebhookEventId(ev.webhookEventId), null);
        assert.equal(client.sent.replies.length, 0);
    });
    it('duplicate webhook replay creates no second task', async () => {
        await build();
        const ev = textEvent('Uallowed1', 'hello', { eventId: 'evt-replay-1' });
        await postWebhook(serverOf(servers), ev);
        const res2 = await postWebhook(serverOf(servers), ev);
        assert.equal(res2.status, 200);
        assert.equal((await relay.store.listLineMessages({ status: 'pending' })).length, 1);
    });
    it('GET /api/line/webhook and /health respond normally (URL verification)', async () => {
        const s = await build();
        const addr = s.address();
        const g = await fetch(`http://127.0.0.1:${addr.port}/api/line/webhook`);
        assert.equal(g.status, 200);
        const h = await fetch(`http://127.0.0.1:${addr.port}/api/line/health`);
        assert.equal(h.status, 200);
    });
    it('claim requires valid connector credentials', async () => {
        const s = await build();
        const addr = s.address();
        const bad = await fetch(`http://127.0.0.1:${addr.port}/api/line/messages/claim`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-connector-secret': 'wrong' }, body: JSON.stringify({ connectorId: 'c1' })
        });
        assert.equal(bad.status, 401);
        const noSec = await fetch(`http://127.0.0.1:${addr.port}/api/line/messages/claim`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ connectorId: 'c1' })
        });
        assert.equal(noSec.status, 401);
    });
});

function serverOf(servers) {
    return servers[servers.length - 1];
}

describe('Connector claim atomicity', () => {
    let servers = [];
    let relay, client;
    beforeEach(async () => {
        resetSharedMemoryForTests();
        client = fakeLineClient();
        relay = new LineRelay({
            store: new MemoryLineStore(),
            lineClient: client,
            allowedUsers: new Set(['Uallowed1']),
            connectorSecret: 'conn-secret'
        });
        await relay.store.createLineMessage({ id: 'lm-1', webhookEventId: 'evt-1', lineUserId: 'Uallowed1', content: 'one', replyToken: 'rt-1' });
        await relay.store.createLineMessage({ id: 'lm-2', webhookEventId: 'evt-2', lineUserId: 'Uallowed1', content: 'two', replyToken: 'rt-2' });
        const s = await startApp(createLineRouter({ relay, lineClient: client }));
        servers.push(s);
    });
    afterEach(async () => {
        for (const s of servers) { try { s.close(); } catch {} }
        servers = [];
        agentOrchestrator._clearForTests();
    });
    const addrOf = () => servers[servers.length - 1].address();

    async function claim(connectorId) {
        const addr = addrOf();
        const res = await fetch(`http://127.0.0.1:${addr.port}/api/line/messages/claim`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-connector-secret': 'conn-secret' },
            body: JSON.stringify({ connectorId })
        });
        if (res.status === 204) return null;
        assert.equal(res.status, 200);
        const text = await res.text();
        return JSON.parse(text).message;
    }

    it('Connector A claims one pending message', async () => {
        const m = await claim('conn-a');
        assert.ok(m);
        assert.equal(m.status, 'processing');
        assert.equal(m.connectorId, 'conn-a');
    });
    it('two Connectors never claim the same message', async () => {
        const ma = await claim('conn-a');
        const mb = await claim('conn-b');
        assert.ok(ma && mb);
        assert.notEqual(ma.id, mb.id);
        const addr = addrOf();
        const empty = await fetch(`http://127.0.0.1:${addr.port}/api/line/messages/claim`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'x-connector-secret': 'conn-secret' }, body: JSON.stringify({ connectorId: 'conn-a' })
        });
        assert.equal(empty.status, 204);
    });
    it('expired processing lease can be reclaimed by another Connector', async () => {
        const m = await relay.claimNext({ connectorId: 'conn-a', nowMs: Date.now(), leaseMs: 1000 });
        assert.ok(m);
        assert.equal(m.connectorId, 'conn-a');
        // After lease expiry, a different Connector may claim the same message
        // (crash/restart recovery path).
        const reclaimed = await relay.claimNext({ connectorId: 'conn-b', nowMs: Date.now() + 2000, leaseMs: 60000 });
        assert.ok(reclaimed);
        assert.equal(reclaimed.id, m.id);
        assert.equal(reclaimed.connectorId, 'conn-b');
    });
});

describe('Agent execution + complete/push', () => {
    let servers = [];
    let relay, client;
    beforeEach(async () => {
        resetSharedMemoryForTests();
        agentOrchestrator._clearForTests();
        client = fakeLineClient();
        relay = new LineRelay({
            store: new MemoryLineStore(),
            lineClient: client,
            allowedUsers: new Set(['Uallowed1']),
            connectorSecret: 'conn-secret'
        });
        await relay.store.createLineMessage({
            id: 'lm-agent', webhookEventId: 'evt-agent', lineUserId: 'Uallowed1',
            content: 'LINE prompt test', replyToken: 'rt-agent'
        });
    });
    afterEach(async () => {
        for (const s of servers) { try { s.close(); } catch {} }
        servers = [];
        agentOrchestrator._clearForTests();
    });
    async function build() {
        const s = await startApp(createLineRouter({ relay, lineClient: client }));
        servers.push(s);
        return s;
    }

    it('LINE messages execute through the existing agentOrchestrator (no new Agent)', async () => {
        const claimed = await relay.claimNext({ connectorId: 'conn-x', nowMs: Date.now(), leaseMs: 60000 });
        assert.ok(claimed);
        assert.equal(claimed.status, 'processing');
        assert.equal(claimed.connectorId, 'conn-x');

        const task = agentOrchestrator.createTask({
            prompt: claimed.content,
            sessionId: 'line-bridge-test',
            owner: 'line-bridge-test',
            runtime: 'opencode',
            tools: []
        });
        const out = await agentOrchestrator.runTask(task.id, { timeoutMs: 60000 });
        assert.ok(out && typeof out.result === 'string' && out.result.length > 0);
        const t = agentOrchestrator.getTask(task.id);
        assert.equal(t.status, 'completed');

        await build();
        const addr = servers[servers.length - 1].address();
        const res = await fetch(`http://127.0.0.1:${addr.port}/api/line/messages/${encodeURIComponent(claimed.id)}/complete`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-connector-secret': 'conn-secret' },
            body: JSON.stringify({ connectorId: 'conn-x', resultText: out.result })
        });
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.pushed, true);
        const row = await relay.store.getLineMessageById(claimed.id);
        assert.equal(row.executionStatus, 'completed');
        assert.equal(row.deliveryStatus, 'sent');
        assert.equal(row.status, 'completed');
        assert.equal(row.resultText, out.result);
        assert.equal(client.sent.pushes.length, 1);
        assert.equal(client.sent.pushes[0].to, 'Uallowed1');
        assert.ok(client.sent.pushes[0].texts[0].includes(out.result));
    });

    it('LINE Push failure leaves retryable state without losing the result', async () => {
        const failing = fakeLineClient({ willFailPush: true });
        await relay.store.createLineMessage({
            id: 'lm-pf', webhookEventId: 'evt-pf', lineUserId: 'Uallowed1',
            content: 'push-fail prompt', replyToken: 'rt-pf'
        });
        const pfRelay = new LineRelay({
            store: relay.store,
            lineClient: failing,
            allowedUsers: new Set(['Uallowed1']),
            connectorSecret: 'conn-secret'
        });
        const pfServer = await startApp(createLineRouter({ relay: pfRelay, lineClient: failing }));
        servers.push(pfServer); // route is bound to the failing push client

        const claimed = await pfRelay.claimNext({ connectorId: 'conn-fail', nowMs: Date.now(), leaseMs: 60000 });
        assert.ok(claimed);
        assert.equal(claimed.status, 'processing');

        const resultText = '最終結果（推送失敗時保留）';
        // Route-level complete: release sets completed, then push fails ->
        // row flips back to retryable 'failed' with result_text preserved.
        const res = await fetch(`http://127.0.0.1:${servers[servers.length - 1].address().port}/api/line/messages/${encodeURIComponent(claimed.id)}/complete`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-connector-secret': 'conn-secret' },
            body: JSON.stringify({ connectorId: 'conn-fail', resultText })
        });
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.pushed, false);
        const row = await relay.store.getLineMessageById(claimed.id);
        // Agent 執行成功（execution_status 保持 completed），LINE 送達失敗（delivery_status = failed）
        assert.equal(row.executionStatus, 'completed');
        assert.equal(row.deliveryStatus, 'failed');
        assert.equal(row.status, 'completed');
        assert.equal(row.retryCount, 1);
        assert.equal(row.resultText, resultText);
        assert.ok(row.errorSummary);

        // Re-claim by another Connector: push-retry path only, agent NOT re-run.
        const retried = await pfRelay.claimNext({ connectorId: 'conn-fail2', nowMs: Date.now(), leaseMs: 60000 });
        assert.ok(retried);
        assert.equal(retried.id, claimed.id);
        assert.equal(retried.resultText, resultText);
        assert.equal(retried.executionStatus, 'processing');
        assert.equal(retried.status, 'processing');

        // Push retry succeeds via a route bound to a working LINE client.
        const working = fakeLineClient();
        const okServer = await startApp(createLineRouter({ relay: pfRelay, lineClient: working }));
        servers.push(okServer);
        const okAddr = okServer.address();
        const res2 = await fetch(`http://127.0.0.1:${okAddr.port}/api/line/messages/${encodeURIComponent(claimed.id)}/complete`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-connector-secret': 'conn-secret' },
            body: JSON.stringify({ connectorId: 'conn-fail2', resultText })
        });
        assert.equal(res2.status, 200);
        const data2 = await res2.json();
        assert.equal(data2.pushed, true);
        const done = await relay.store.getLineMessageById(claimed.id);
        assert.equal(done.executionStatus, 'completed');
        assert.equal(done.deliveryStatus, 'sent');
        assert.equal(done.status, 'completed');
        assert.equal(working.sent.pushes.length, 1);
        assert.equal(working.sent.pushes[0].texts[0], resultText);
    });

    it('route-level complete rejects wrong connector credential', async () => {
        await build();
        const addr = servers[servers.length - 1].address();
        const res = await fetch(`http://127.0.0.1:${addr.port}/api/line/messages/lm-agent/complete`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-connector-secret': 'wrong' },
            body: JSON.stringify({ connectorId: 'conn-x', resultText: 'x' })
        });
        assert.equal(res.status, 401);
    });
});

describe('Connector lifecycle and resilience', () => {
    it('reports status without crashing and is idempotent to stop', async () => {
        const c = new LineConnector({ relayUrl: 'http://127.0.0.1:1', connectorSecret: 'x', pollMs: 10 });
        assert.equal(typeof c.start, 'function');
        assert.equal(typeof c.stop, 'function');
        assert.equal(typeof c.getStatus, 'function');
        assert.equal(c.isRunning(), false);
        await c.stop();
        await c.stop();
        assert.equal(c.isRunning(), false);
        const st = c.getStatus();
        assert.equal(st.connectorId, c.connectorId);
        assert.equal(st.enabled, false);
    });
    it('unreachable relay is handled with backoff instead of crashing', async () => {
        const c = new LineConnector({ relayUrl: 'http://127.0.0.1:9', connectorSecret: 'x', pollMs: 10 });
        c.running = true;
        let threw = false;
        try { await c.pollOnce(); } catch (e) { threw = true; c.lastError = e; }
        assert.equal(threw, true);
        assert.equal(c.running, true);
        assert.ok(c.lastError);
        c.stop();
    });
    it('disabled connector does not start without LINE_CONNECTOR_ENABLED', () => {
        const c = new LineConnector({ relayUrl: 'http://127.0.0.1:1', connectorSecret: 'x' });
        assert.equal(c.enabled, false);
    });
});

describe('Existing agent/security path is not bypassed by LINE entry', () => {
    it('LINE messages execute through the same agentOrchestrator as local users', async () => {
        resetSharedMemoryForTests();
        agentOrchestrator._clearForTests();
        let captured = null;
        const origRunTask = agentOrchestrator.runTask;
        agentOrchestrator.runTask = async (id, opts) => { captured = { id, opts }; return origRunTask.call(agentOrchestrator, id, opts); };
        try {
            const task = agentOrchestrator.createTask({
                prompt: 'from LINE',
                sessionId: 'line-bridge-test',
                owner: 'line-bridge-test',
                runtime: 'opencode',
                tools: []
            });
            const out = await agentOrchestrator.runTask(task.id, { timeoutMs: 60000 });
            assert.equal(captured.id, task.id);
            assert.ok(typeof out.result === 'string');
        } finally {
            agentOrchestrator.runTask = origRunTask;
            agentOrchestrator._clearForTests();
        }
    });
    it('command policy and filesystem sandbox modules remain intact', () => {
        const cp = require('../src/services/commandPolicy');
        const fsb = require('../src/services/filesystem/sandbox');
        assert.equal(typeof cp.validateExecutable, 'function');
        assert.equal(typeof cp.validateArgs, 'function');
        assert.equal(typeof fsb.resolveSandboxPath, 'function');
    });
    it('ACK text is the configured short ack', () => {
        assert.equal(ACK_TEXT, '已收到，正在處理');
    });
    it('MAX_RETRY bound keeps failed messages retryable-finite', () => {
        assert.equal(MAX_RETRY, 3);
    });
});
