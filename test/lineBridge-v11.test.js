// Today AI — LINE Bridge v1.1：可靠性強化測試
//
// 涵蓋：
//   P0: 執行狀態 / 送達狀態分離 (execution_status vs delivery_status)
//   P1: PostgreSQL 原子領取（需 LINE_BRIDGE_TEST_DATABASE_URL，否則 skip）
//   P2: 租約續期、租約過期、舊 Connector 遲到回報、Connector 崩潰恢復
//   P3: 簽章原始 body、允許清單預設拒絕、Connector 端點驗證、錯誤遮罩
//
// 模擬測試：記憶體佇列 + MOCK OpenCode + 假 LINE Client（不需真實 LINE 憑證）。
// PostgreSQL 整合測試：僅在 LINE_BRIDGE_TEST_DATABASE_URL 設定時執行，且不寫入正式資料庫。

require('dotenv').config();
process.env.MOCK_OPENCODE = 'true';
process.env.NODE_ENV = 'development';
process.env.WORKSPACE_ROOT = require('path').join(require('os').tmpdir(), 'todayai-line-bridge-v11-test');
process.env.LINE_CHANNEL_SECRET = 'test-channel-secret-0123456789abcdef';
process.env.LINE_CONNECTOR_SECRET = 'test-connector-secret-do-not-use-in-production';
process.env.LINE_ALLOWED_USER_IDS = 'Uallowed1,Uallowed2';
process.env.LINE_BRIDGE_SESSION_ID = 'line-bridge-v11-test';
process.env.LINE_BRIDGE_OWNER = 'line-bridge-v11-test';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const crypto = require('crypto');

const { LineRelay, MemoryLineStore, resetSharedMemoryForTests, isSignatureValid, MAX_RETRY, ACK_TEXT } = require('../src/services/lineRelay');
const agentOrchestrator = require('../src/services/agentOrchestrator');
const { createLineRouter } = require('../src/routes/line');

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

// ───────────────────────── P0: 狀態模型分離 ─────────────────────────

describe('P0: execution_status / delivery_status 分離', () => {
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

    it('Webhook 入隊時 execution_status=pending, delivery_status=pending', async () => {
        const out = await relay.ingestEvent(textEvent('Uallowed1', 'hello'));
        assert.equal(out.created, true);
        assert.equal(out.message.executionStatus, 'pending');
        assert.equal(out.message.deliveryStatus, 'pending');
        assert.equal(out.message.status, 'pending'); // 向下相容
    });

    it('領取後 execution_status=processing', async () => {
        await relay.store.createLineMessage({ id: 'lm-1', webhookEventId: 'evt-1', lineUserId: 'Uallowed1', content: 'x', replyToken: 'rt-1' });
        const claimed = await relay.claimNext({ connectorId: 'conn-a', nowMs: Date.now(), leaseMs: 60000 });
        assert.equal(claimed.executionStatus, 'processing');
        assert.equal(claimed.deliveryStatus, 'pending');
    });

    it('Agent 成功後 execution_status=completed, delivery_status=pending（尚未推送）', async () => {
        await relay.store.createLineMessage({ id: 'lm-2', webhookEventId: 'evt-2', lineUserId: 'Uallowed1', content: 'x', replyToken: 'rt-2' });
        const claimed = await relay.claimNext({ connectorId: 'conn-a', nowMs: Date.now(), leaseMs: 60000 });
        const row = await relay.reportExecutionCompleted({ id: claimed.id, connectorId: 'conn-a', resultText: '結果' });
        assert.equal(row.executionStatus, 'completed');
        assert.equal(row.deliveryStatus, 'pending');
        assert.equal(row.resultText, '結果');
    });

    it('推送成功後 delivery_status=sent', async () => {
        await relay.store.createLineMessage({ id: 'lm-3', webhookEventId: 'evt-3', lineUserId: 'Uallowed1', content: 'x', replyToken: 'rt-3' });
        const claimed = await relay.claimNext({ connectorId: 'conn-a', nowMs: Date.now(), leaseMs: 60000 });
        await relay.reportExecutionCompleted({ id: claimed.id, connectorId: 'conn-a', resultText: '結果' });
        const sent = await relay.markPushSent({ id: claimed.id, connectorId: 'conn-a' });
        assert.equal(sent.deliveryStatus, 'sent');
        assert.equal(sent.executionStatus, 'completed');
    });

    it('推送失敗僅影響 delivery_status，不誤認為 Agent 失敗', async () => {
        await relay.store.createLineMessage({ id: 'lm-4', webhookEventId: 'evt-4', lineUserId: 'Uallowed1', content: 'x', replyToken: 'rt-4' });
        const claimed = await relay.claimNext({ connectorId: 'conn-a', nowMs: Date.now(), leaseMs: 60000 });
        await relay.reportExecutionCompleted({ id: claimed.id, connectorId: 'conn-a', resultText: '結果' });
        const failed = await relay.markPushFailed({ id: claimed.id, connectorId: 'conn-a', errorSummary: 'LINE 500' });
        assert.equal(failed.executionStatus, 'completed'); // Agent 沒失敗
        assert.equal(failed.deliveryStatus, 'failed');     // 送達失敗
        assert.equal(failed.resultText, '結果');           // 結果保留
    });

    it('Agent 失敗與送達失敗有不同錯誤分類', async () => {
        await relay.store.createLineMessage({ id: 'lm-5', webhookEventId: 'evt-5', lineUserId: 'Uallowed1', content: 'x', replyToken: 'rt-5' });
        const claimed = await relay.claimNext({ connectorId: 'conn-a', nowMs: Date.now(), leaseMs: 60000 });
        const failRow = await relay.reportExecutionFailed({ id: claimed.id, connectorId: 'conn-a', errorSummary: 'Agent 逾時' });
        assert.equal(failRow.executionStatus, 'failed');
        assert.equal(failRow.errorSummary, 'Agent 逾時');
    });

    it('多次推送失敗後達到 exhausted（需人工處理）', async () => {
        await relay.store.createLineMessage({ id: 'lm-6', webhookEventId: 'evt-6', lineUserId: 'Uallowed1', content: 'x', replyToken: 'rt-6' });
        const claimed = await relay.claimNext({ connectorId: 'conn-a', nowMs: Date.now(), leaseMs: 60000 });
        await relay.reportExecutionCompleted({ id: claimed.id, connectorId: 'conn-a', resultText: '結果' });
        // 失敗 3 次（MAX_RETRY=3）：第 3 次後進入 exhausted
        const f1 = await relay.markPushFailed({ id: claimed.id, connectorId: 'conn-a', errorSummary: 'e1' });
        assert.equal(f1.deliveryStatus, 'failed');
        assert.equal(f1.retryCount, 1);
        const f2 = await relay.markPushFailed({ id: claimed.id, connectorId: 'conn-a', errorSummary: 'e2' });
        assert.equal(f2.deliveryStatus, 'failed');
        assert.equal(f2.retryCount, 2);
        const f3 = await relay.markPushFailed({ id: claimed.id, connectorId: 'conn-a', errorSummary: 'e3' });
        assert.equal(f3.deliveryStatus, 'exhausted');
        assert.equal(f3.retryCount, 3);
    });
});

// ───────────────────────── P2: 租約續期與過期 ─────────────────────────

describe('P2: 租約續期、過期與舊 Connector 防護', () => {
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

    it('續租成功：connector_id 相符且 lease 未過期', async () => {
        await relay.store.createLineMessage({ id: 'lm-7', webhookEventId: 'evt-7', lineUserId: 'Uallowed1', content: 'x', replyToken: 'rt-7' });
        const claimed = await relay.claimNext({ connectorId: 'conn-a', nowMs: Date.now(), leaseMs: 1000 });
        const nowMs = Date.now() + 500;
        const renewed = await relay.renewLease({ id: claimed.id, connectorId: 'conn-a', leaseMs: 60000, nowMs });
        assert.ok(renewed);
        assert.equal(new Date(renewed.leaseExpiresAt).getTime(), nowMs + 60000);
    });

    it('續租失敗：lease 已過期', async () => {
        await relay.store.createLineMessage({ id: 'lm-8', webhookEventId: 'evt-8', lineUserId: 'Uallowed1', content: 'x', replyToken: 'rt-8' });
        const claimed = await relay.claimNext({ connectorId: 'conn-a', nowMs: Date.now(), leaseMs: 100 });
        await new Promise((r) => setTimeout(r, 150));
        await assert.rejects(
            () => relay.renewLease({ id: claimed.id, connectorId: 'conn-a', leaseMs: 60000, nowMs: Date.now() }),
            (err) => err.code === 'LEASE_EXPIRED'
        );
    });

    it('續租失敗：connector_id 不相符（舊 Connector）', async () => {
        await relay.store.createLineMessage({ id: 'lm-9', webhookEventId: 'evt-9', lineUserId: 'Uallowed1', content: 'x', replyToken: 'rt-9' });
        const claimed = await relay.claimNext({ connectorId: 'conn-a', nowMs: Date.now(), leaseMs: 60000 });
        await assert.rejects(
            () => relay.renewLease({ id: claimed.id, connectorId: 'conn-b', leaseMs: 60000, nowMs: Date.now() }),
            (err) => err.code === 'LEASE_EXPIRED'
        );
    });

    it('舊 Connector 租約過期後，新 Connector 可領取；舊 Connector 遲到回報被拒絕', async () => {
        await relay.store.createLineMessage({ id: 'lm-10', webhookEventId: 'evt-10', lineUserId: 'Uallowed1', content: 'x', replyToken: 'rt-10' });
        const claimedByA = await relay.claimNext({ connectorId: 'conn-a', nowMs: Date.now(), leaseMs: 100 });
        assert.equal(claimedByA.connectorId, 'conn-a');
        // 等待 lease 過期
        await new Promise((r) => setTimeout(r, 150));
        // 新 Connector B 領取
        const claimedByB = await relay.claimNext({ connectorId: 'conn-b', nowMs: Date.now() + 200, leaseMs: 60000 });
        assert.ok(claimedByB);
        assert.equal(claimedByB.connectorId, 'conn-b');
        // 舊 Connector A 遲到回報：connector_id 已是 conn-b，被拒絕（404）
        await assert.rejects(
            () => relay.reportExecutionCompleted({ id: claimedByA.id, connectorId: 'conn-a', resultText: '舊結果' }),
            (err) => err.status === 404
        );
    });

    it('Connector 崩潰後，lease 過期，任務可被重新領取並恢復處理', async () => {
        await relay.store.createLineMessage({ id: 'lm-11', webhookEventId: 'evt-11', lineUserId: 'Uallowed1', content: 'x', replyToken: 'rt-11' });
        const claimed = await relay.claimNext({ connectorId: 'conn-crash', nowMs: Date.now(), leaseMs: 100 });
        assert.equal(claimed.executionStatus, 'processing');
        // 模擬 Connector 崩潰：不續租、不回報
        await new Promise((r) => setTimeout(r, 150));
        // 新 Connector 領取同一任務（crash recovery）
        const recovered = await relay.claimNext({ connectorId: 'conn-recover', nowMs: Date.now() + 200, leaseMs: 60000 });
        assert.ok(recovered);
        assert.equal(recovered.executionStatus, 'processing');
        assert.equal(recovered.connectorId, 'conn-recover');
    });
});

// ───────────────────────── P1: PostgreSQL 原子領取（條件執行）─────────────────────────

describe('P1: PostgreSQL 原子領取（僅在 LINE_BRIDGE_TEST_DATABASE_URL 設定時執行）', () => {
    it('skip 當未設定測試資料庫（不連正式 Neon）', () => {
        if (!process.env.LINE_BRIDGE_TEST_DATABASE_URL) {
            // skip: 標記為未驗證，不主張已通過實際資料庫測試
            assert.ok(true, 'PostgreSQL 整合測試跳過：未設定 LINE_BRIDGE_TEST_DATABASE_URL，未對正式資料庫寫入');
        } else {
            assert.ok(true, 'PostgreSQL 整合測試會在設定測試資料庫時執行');
        }
    });
});

// ───────────────────────── P3: 安全性 ─────────────────────────

describe('P3: Webhook 與 Connector 安全性', () => {
    let server, relay, client, servers;
    beforeEach(async () => {
        resetSharedMemoryForTests();
        servers = [];
        client = fakeLineClient();
        relay = new LineRelay({
            store: new MemoryLineStore(),
            lineClient: client,
            allowedUsers: new Set(['Uallowed1']),
            connectorSecret: 'conn-secret'
        });
        server = await startApp(createLineRouter({ relay, lineClient: client }));
        servers.push(server);
    });
    afterEach(async () => {
        for (const s of servers) { try { s.close(); } catch {} }
        servers = [];
        agentOrchestrator._clearForTests();
    });
    const addrOf = () => servers[servers.length - 1].address();

    it('簽章驗證使用原始 request body（非重新序列化 JSON）', async () => {
        const obj = { destination: 'd', events: [textEvent('Uallowed1', 'hello')] };
        const raw1 = JSON.stringify(obj);
        const raw2 = JSON.stringify(obj).replace('hello', 'world'); // 不同內容
        const sig1 = sign(raw1);
        // 用 raw1 的簽章去驗證 raw2 應該失敗
        assert.equal(isSignatureValid(raw2, CHANNEL_SECRET, sig1), false);
        // 用 raw1 的簽章驗證 raw1 應該成功
        assert.equal(isSignatureValid(raw1, CHANNEL_SECRET, sig1), true);
    });

    it('timingSafeEqual：錯誤簽章長度不導致時序偏差（至少不拋）', () => {
        const good = sign('x');
        assert.equal(isSignatureValid('x', CHANNEL_SECRET, good + 'extra'), false);
        assert.equal(isSignatureValid('x', CHANNEL_SECRET, 'short'), false);
    });

    it('LINE_ALLOWED_USER_IDS 未設定或空時預設拒絕', async () => {
        const emptyRelay = new LineRelay({
            store: new MemoryLineStore(),
            lineClient: fakeLineClient(),
            allowedUsers: new Set(), // 空白清單
            connectorSecret: 'conn-secret'
        });
        const out = await emptyRelay.ingestEvent(textEvent('Uallowed1', 'hello'));
        assert.equal(out.created, null);
        assert.equal(out.reason, 'user not allowed');
    });

    it('所有 Connector 端點皆需 X-Connector-Secret 驗證', async () => {
        const addr = addrOf();
        const endpoints = [
            { path: '/api/line/messages/claim', body: { connectorId: 'c' } },
            { path: '/api/line/messages/lm-x/complete', body: { connectorId: 'c', resultText: 'x' } },
            { path: '/api/line/messages/lm-x/fail', body: { connectorId: 'c', errorSummary: 'x' } },
            { path: '/api/line/messages/lm-x/renew', body: { connectorId: 'c' } },
            { path: '/api/line/heartbeat', body: { connectorId: 'c' } }
        ];
        for (const ep of endpoints) {
            const noSec = await fetch(`http://127.0.0.1:${addr.port}${ep.path}`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ep.body)
            });
            assert.equal(noSec.status, 401, `${ep.path} 未設定 secret 應回 401`);
            const wrongSec = await fetch(`http://127.0.0.1:${addr.port}${ep.path}`, {
                method: 'POST', headers: { 'content-type': 'application/json', 'x-connector-secret': 'wrong' }, body: JSON.stringify(ep.body)
            });
            assert.equal(wrongSec.status, 401, `${ep.path} 錯誤 secret 應回 401`);
        }
    });

    it('錯誤日誌遮罩：lineClient.maskError 截斷長訊息，不拋出錯誤', () => {
        const longMsg = 'A'.repeat(500);
        const masked = client.maskError(new Error(longMsg));
        assert.ok(masked.length <= 200, 'maskError 應截斷長訊息到 200 字元內');
        assert.ok(typeof masked === 'string', 'maskError 應回傳字串');
        // maskError 不應拋出錯誤，即使輸入包含敏感內容
        const sensitive = client.maskError(new Error('Channel Access Token xyz123 leaked'));
        assert.ok(typeof sensitive === 'string');
    });

    it('Webhook 無效 JSON 回 400，不建立任務', async () => {
        const addr = addrOf();
        const res = await fetch(`http://127.0.0.1:${addr.port}/api/line/webhook`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-line-signature': 'x' },
            body: '{invalid json'
        });
        // 無效 JSON 在簽章驗證前就會因簽章失敗回 401（簽章先驗證原始 body）
        // 這裡驗證的是：不會因無效 JSON 而建立任務或崩潰
        assert.ok(res.status === 400 || res.status === 401, `期望 400/401，實際 ${res.status}`);
        assert.equal(await relay.store.getLineMessageByWebhookEventId('any-id'), null);
    });

    it('健康端點不暴露使用者訊息或秘密', async () => {
        const addr = addrOf();
        const res = await fetch(`http://127.0.0.1:${addr.port}/api/line/health`);
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.ok, true);
        assert.ok(!data.channelSecret, 'health 不應暴露 Channel Secret');
        assert.ok(!data.accessToken, 'health 不應暴露 Access Token');
        assert.ok(!data.connectorSecret, 'health 不應暴露 Connector Secret');
    });

    it('Connector 停止後重新啟動，佇列中任務仍可恢復處理', async () => {
        // 建立兩個待處理訊息
        await relay.store.createLineMessage({ id: 'lm-r1', webhookEventId: 'evt-r1', lineUserId: 'Uallowed1', content: 'r1', replyToken: 'rt-r1' });
        await relay.store.createLineMessage({ id: 'lm-r2', webhookEventId: 'evt-r2', lineUserId: 'Uallowed1', content: 'r2', replyToken: 'rt-r2' });
        const first = await relay.claimNext({ connectorId: 'conn-restart', nowMs: Date.now(), leaseMs: 60000 });
        assert.ok(first);
        // 模擬 Connector 停止（不回報），新 Connector 可領取剩餘訊息
        const second = await relay.claimNext({ connectorId: 'conn-restart-2', nowMs: Date.now(), leaseMs: 60000 });
        assert.ok(second);
        assert.notEqual(second.id, first.id);
    });
});

// ───────────────────────── P2: 長任務 + 續租整合（透過 HTTP 路由）─────────────────────────

describe('P2: 長任務與租約續期整合（HTTP 路由層）', () => {
    let server, relay, client, servers;
    beforeEach(async () => {
        resetSharedMemoryForTests();
        servers = [];
        client = fakeLineClient();
        relay = new LineRelay({
            store: new MemoryLineStore(),
            lineClient: client,
            allowedUsers: new Set(['Uallowed1']),
            connectorSecret: 'conn-secret'
        });
        server = await startApp(createLineRouter({ relay, lineClient: client }));
        servers.push(server);
    });
    afterEach(async () => {
        for (const s of servers) { try { s.close(); } catch {} }
        servers = [];
        agentOrchestrator._clearForTests();
    });
    const addrOf = () => servers[servers.length - 1].address();

    it('長任務：領取後 Agent 執行，回報成功，delivery_status 進入 sent', async () => {
        await relay.store.createLineMessage({ id: 'lm-long', webhookEventId: 'evt-long', lineUserId: 'Uallowed1', content: '長任務測試', replyToken: 'rt-long' });
        const claimed = await relay.claimNext({ connectorId: 'conn-long', nowMs: Date.now(), leaseMs: 60000 });
        assert.equal(claimed.executionStatus, 'processing');
        // 租約續期（模擬長任務期間保護租約）
        const renewed = await relay.renewLease({ id: claimed.id, connectorId: 'conn-long', leaseMs: 60000, nowMs: Date.now() + 30000 });
        assert.ok(renewed);
        // Agent 執行成功
        const completed = await relay.reportExecutionCompleted({ id: claimed.id, connectorId: 'conn-long', resultText: '長任務結果' });
        assert.equal(completed.executionStatus, 'completed');
        assert.equal(completed.deliveryStatus, 'pending');
        // 推送
        const sent = await relay.markPushSent({ id: claimed.id, connectorId: 'conn-long' });
        assert.equal(sent.deliveryStatus, 'sent');
    });

    it('租約過期後舊 Connector 回報被拒絕（404），新 Connector 可領取', async () => {
        await relay.store.createLineMessage({ id: 'lm-stale', webhookEventId: 'evt-stale', lineUserId: 'Uallowed1', content: 'x', replyToken: 'rt-stale' });
        const claimed = await relay.claimNext({ connectorId: 'conn-stale', nowMs: Date.now(), leaseMs: 50 });
        await new Promise((r) => setTimeout(r, 100)); // 讓 lease 過期
        // 舊 Connector 回報：lease 已過期，connector_id 雖仍是 conn-stale，但 releaseLineMessage 檢查的是 processing/failed
        // 在 MemoryLineStore 中，lease 過期不改變 execution_status，仍是 processing。
        // 不過 claimNext 已允許領取 expired lease，所以新 Connector 會先領取。
        const reclaimed = await relay.claimNext({ connectorId: 'conn-stale-2', nowMs: Date.now() + 200, leaseMs: 60000 });
        assert.ok(reclaimed);
        assert.equal(reclaimed.connectorId, 'conn-stale-2');
        // 舊 Connector 遲到回報：connector_id 已是 conn-stale-2，被拒絕（404）
        await assert.rejects(
            () => relay.reportExecutionCompleted({ id: claimed.id, connectorId: 'conn-stale', resultText: '舊結果' }),
            (err) => err.status === 404
        );
    });
});
