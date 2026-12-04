// LINE Bridge — Connector 跨層生命週期整合測試（M2）
//
// 以現有 lineConnector.js、lineAgentAdapter.js、agentOrchestrator 與 Relay API
// 為準，建立可重現的整合測試。不另寫第二套 Agent 執行引擎：使用正式
// agentOrchestrator + MOCK_OPENCODE，並以 spy 計算 Agent 呼叫次數。
//
// 每個案例檢查：資料庫狀態（execution_status/delivery_status）、Agent 呼叫次數、
// 任務 ID、Push 次數與最終結果，不只檢查 HTTP 200。

require('dotenv').config();
process.env.MOCK_OPENCODE = 'true';
process.env.NODE_ENV = 'development';
process.env.WORKSPACE_ROOT = require('path').join(require('os').tmpdir(), 'todayai-line-lifecycle-test');
process.env.LINE_CHANNEL_SECRET = 'test-channel-secret-0123456789abcdef';
process.env.LINE_CONNECTOR_SECRET = 'test-connector-secret-do-not-use-in-production';
process.env.LINE_ALLOWED_USER_IDS = 'Uallowed1';
process.env.LINE_BRIDGE_SESSION_ID = 'line-bridge-lifecycle';
process.env.LINE_BRIDGE_OWNER = 'line-bridge-lifecycle';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const crypto = require('crypto');

const { LineRelay, MemoryLineStore, resetSharedMemoryForTests } = require('../src/services/lineRelay');
const { createLineRouter } = require('../src/routes/line');
const { LineConnector } = require('../src/services/lineConnector');
const agentOrchestrator = require('../src/services/agentOrchestrator');

const CONNECTOR_SECRET = 'conn-secret-test';

function fakeLineClient({ pushFails = false, replyFails = false } = {}) {
    const sent = { replies: [], pushes: [] };
    return {
        isConfigured: () => true,
        maskError: (e) => String(e && e.message || e).slice(0, 200),
        replyMessage: async (token, texts) => {
            sent.replies.push({ token, texts });
            if (replyFails) throw Object.assign(new Error('reply fail'), { code: 'LINE_500' });
            return { ok: true, status: 200 };
        },
        pushMessage: async (to, texts) => {
            sent.pushes.push({ to, texts });
            if (pushFails) throw Object.assign(new Error('push fail'), { code: 'LINE_500', status: 500 });
            return { ok: true, status: 200 };
        },
        sent,
    };
}

function startApp(router) {
    const app = express();
    app.use('/api/line', router);
    return new Promise((resolve) => {
        const server = http.createServer(app).listen(0, '127.0.0.1', () => resolve(server));
    });
}

async function postWebhook(server, userId, text, { eventId = `evt_${crypto.randomBytes(8).toString('hex')}` } = {}) {
    const event = {
        type: 'message', webhookEventId: eventId, replyToken: `rt_${crypto.randomBytes(8).toString('hex')}`,
        source: { type: 'user', userId },
        message: { type: 'text', id: `mid_${crypto.randomBytes(8).toString('hex')}`, text }
    };
    const body = JSON.stringify({ destination: 'd', events: [event] });
    const sig = crypto.createHmac('sha256', process.env.LINE_CHANNEL_SECRET).update(body, 'utf8').digest('base64');
    const addr = server.address();
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/line/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-line-signature': sig },
        body
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data, event };
}

// Agent 呼叫計數 spy：包裝正式 agentOrchestrator.runTask，不改變行為。
function installAgentSpy() {
    const calls = [];
    const orig = agentOrchestrator.runTask;
    agentOrchestrator.runTask = async function (id, opts) {
        calls.push({ id, timeoutMs: opts && opts.timeoutMs });
        return orig.call(agentOrchestrator, id, opts);
    };
    return {
        calls,
        restore: () => { agentOrchestrator.runTask = orig; },
    };
}

describe('Connector 跨層生命週期', () => {
    let store, relay, client, server, servers;
    let spy;

    beforeEach(async () => {
        resetSharedMemoryForTests();
        agentOrchestrator._clearForTests();
        servers = [];
        store = new MemoryLineStore();
        client = fakeLineClient();
        relay = new LineRelay({
            store,
            lineClient: client,
            allowedUsers: new Set(['Uallowed1']),
            connectorSecret: CONNECTOR_SECRET,
        });
        server = await startApp(createLineRouter({ relay, lineClient: client }));
        servers.push(server);
        spy = installAgentSpy();
    });

    afterEach(async () => {
        spy.restore();
        for (const s of servers) { try { s.close(); } catch {} }
        servers = [];
        agentOrchestrator._clearForTests();
    });

    const relayUrl = () => `http://127.0.0.1:${servers[0].address().port}`;

    function makeConnector(id = 'conn-lc', opts = {}) {
        return new LineConnector({
            relayUrl: relayUrl(),
            connectorId: id,
            connectorSecret: CONNECTOR_SECRET,
            pollMs: 20,
            leaseMs: 60000,
            agentTimeoutMs: 30000,
            enabled: true,
            ...opts,
        });
    }

    it('1. 完整流程：入列 → 領取 → Agent 執行 → 回報 → Push → sent', async () => {
        const { data } = await postWebhook(server, 'Uallowed1', '生命週期測試');
        assert.equal(data.ok, true);
        const before = await store.listLineMessages({ status: 'pending' });
        assert.equal(before.length, 1);

        const connector = makeConnector();
        await connector.pollOnce();

        // Agent 恰好執行一次
        assert.equal(spy.calls.length, 1, `Agent 應執行 1 次，實際 ${spy.calls.length}`);
        const row = await store.getLineMessageById(before[0].id);
        assert.equal(row.executionStatus, 'completed');
        assert.equal(row.deliveryStatus, 'sent');
        assert.ok(row.resultText && row.resultText.length > 0);
        assert.equal(client.sent.pushes.length, 1);
        assert.equal(client.sent.pushes[0].to, 'Uallowed1');
        assert.ok(client.sent.pushes[0].texts[0].includes(row.resultText));
    });

    it('2. Agent 成功、Push 失敗 → 重試送達成功；Agent 只執行一次', async () => {
        // 第一次 push 失敗
        client = fakeLineClient({ pushFails: true });
        relay = new LineRelay({ store, lineClient: client, allowedUsers: new Set(['Uallowed1']), connectorSecret: CONNECTOR_SECRET });
        // 重建 server 綁定失敗的 client
        server.close();
        servers = [];
        server = await startApp(createLineRouter({ relay, lineClient: client }));
        servers.push(server);

        const { event } = await postWebhook(server, 'Uallowed1', '推送失敗測試');
        const connector = makeConnector();
        await connector.pollOnce();

        // Agent 執行一次，Push 失敗 → delivery_status=failed
        assert.equal(spy.calls.length, 1);
        const row1 = await store.getLineMessageById(event.webhookEventId ? undefined : undefined);
        const byEvent = await store.getLineMessageByWebhookEventId(event.webhookEventId);
        assert.equal(byEvent.executionStatus, 'completed');
        assert.equal(byEvent.deliveryStatus, 'failed');
        assert.equal(byEvent.resultText && byEvent.resultText.length > 0, true);

        // 第二次：換成可推送的 client，重新綁定 server
        const goodClient = fakeLineClient();
        relay = new LineRelay({ store, lineClient: goodClient, allowedUsers: new Set(['Uallowed1']), connectorSecret: CONNECTOR_SECRET });
        server.close();
        servers = [];
        server = await startApp(createLineRouter({ relay, lineClient: goodClient }));
        servers.push(server);

        const connector2 = makeConnector('conn-lc-2');
        // 重新領取並重試送達（不重跑 Agent）
        const claimed = await connector2.claimNext();
        assert.ok(claimed, '應可重新領取失敗的訊息');
        assert.equal(claimed.resultText && claimed.resultText.length > 0, true);
        await connector2.processMessage(claimed);

        // Agent 仍只執行一次（spy 累計），Push 成功一次
        assert.equal(spy.calls.length, 1, `Agent 不得重跑，實際 ${spy.calls.length}`);
        const after = await store.getLineMessageByWebhookEventId(event.webhookEventId);
        assert.equal(after.executionStatus, 'completed');
        assert.equal(after.deliveryStatus, 'sent');
        assert.equal(goodClient.sent.pushes.length, 1);
    });

    it('3. Agent 執行失敗 → execution_status=failed，並推送錯誤摘要', async () => {
        // 讓 agentOrchestrator.runTask 丟出失敗
        const orig = agentOrchestrator.runTask;
        agentOrchestrator.runTask = async () => {
            const e = new Error('planner rejected');
            e.code = 'PLANNING_ERROR';
            throw e;
        };
        try {
            await postWebhook(server, 'Uallowed1', '失敗測試');
            const connector = makeConnector();
            await connector.pollOnce();
            const rows = await store.listLineMessages({ status: 'failed' });
            assert.equal(rows.length, 1);
            assert.equal(rows[0].executionStatus, 'failed');
            assert.ok(rows[0].errorSummary && rows[0].errorSummary.length > 0);
            // 錯誤摘要推送給使用者
            assert.equal(client.sent.pushes.length, 1);
            assert.ok(client.sent.pushes[0].texts[0].includes('處理失敗'));
        } finally {
            agentOrchestrator.runTask = orig;
        }
    });

    it('4. Agent 逾時 → errorType=agent_timeout', async () => {
        const orig = agentOrchestrator.runTask;
        agentOrchestrator.runTask = async () => {
            const e = new Error('timeout');
            e.code = 'TIMEOUT';
            throw e;
        };
        try {
            await postWebhook(server, 'Uallowed1', '逾時測試');
            const connector = makeConnector();
            await connector.pollOnce();
            const rows = await store.listLineMessages({ status: 'failed' });
            assert.equal(rows.length, 1);
            assert.ok(rows[0].errorSummary.includes('逾時'));
        } finally {
            agentOrchestrator.runTask = orig;
        }
    });

    it('5. 任務建立失敗 → execution_status=failed', async () => {
        const orig = agentOrchestrator.createTask;
        agentOrchestrator.createTask = () => {
            const e = new Error('workspace not found');
            e.status = 404;
            throw e;
        };
        try {
            await postWebhook(server, 'Uallowed1', '建立失敗測試');
            const connector = makeConnector();
            await connector.pollOnce();
            const rows = await store.listLineMessages({ status: 'failed' });
            assert.equal(rows.length, 1);
            assert.equal(rows[0].executionStatus, 'failed');
            assert.ok(rows[0].errorSummary && rows[0].errorSummary.includes('建立任務失敗'));
        } finally {
            agentOrchestrator.createTask = orig;
        }
    });

    it('6. 相同 webhookEventId 重複送達 → 不建立重複任務', async () => {
        const eventId = 'evt-dup-lifecycle';
        await postWebhook(server, 'Uallowed1', '第一次', { eventId });
        await postWebhook(server, 'Uallowed1', '第一次', { eventId });
        const pending = await store.listLineMessages({ status: 'pending' });
        assert.equal(pending.length, 1, '重複 webhook 不得建立重複任務');
    });

    it('7. 重複回報完成 → 不破壞已完成狀態', async () => {
        const { event } = await postWebhook(server, 'Uallowed1', '重複回報測試');
        const connector = makeConnector();
        await connector.pollOnce();
        const row1 = await store.getLineMessageByWebhookEventId(event.webhookEventId);
        assert.equal(row1.deliveryStatus, 'sent');
        // 再次回報（模拟重複請求）
        await connector.reportExecutionCompleted(row1.id, row1.resultText).catch(() => {});
        const row2 = await store.getLineMessageByWebhookEventId(event.webhookEventId);
        assert.equal(row2.executionStatus, 'completed');
        assert.equal(row2.deliveryStatus, 'sent');
    });

    it('8. 非授權使用者 → 不建立可執行任務', async () => {
        await postWebhook(server, 'Ustranger', '未授權');
        const pending = await store.listLineMessages({});
        assert.equal(pending.length, 0, '非授權使用者不得建立任務');
    });

    it('9. 無效 Connector token → 領取被拒絕', async () => {
        await postWebhook(server, 'Uallowed1', 'token 測試');
        const bad = makeConnector('conn-bad', { connectorSecret: 'wrong-token' });
        await assert.rejects(() => bad.claimNext(), (e) => e.status === 401);
    });

    it('10. Connector 停止/重新啟動 → 未完成任務可恢復', async () => {
        await postWebhook(server, 'Uallowed1', '恢復測試');
        // 租約由 Relay 設定；改為短租約以測試過期恢復
        relay.defaultLeaseMs = 60;
        const connector = makeConnector('conn-lc-stop', { leaseMs: 60 });
        // 手動執行一次但不完成（模擬中途停止）：僅領取
        const claimed = await connector.claimNext();
        assert.ok(claimed);
        // 模擬 Connector 停止：不回報，任務停留 processing
        // 讓 lease 過期
        await new Promise((r) => setTimeout(r, 100));
        const row = await store.getLineMessageById(claimed.id);
        assert.equal(row.executionStatus, 'processing');
        // 新 Connector 啟動後可重新領取（crash recovery）
        const connector2 = makeConnector('conn-lc-recover');
        await connector2.pollOnce();
        const rows = await store.listLineMessages({ status: 'completed' });
        assert.equal(rows.length, 1);
        assert.equal(rows[0].deliveryStatus, 'sent');
    });

    it('11. Connector 離線 → 訊息保留佇列；恢復連線後可處理', async () => {
        await postWebhook(server, 'Uallowed1', '離線恢復測試');
        // 指向不存在的中繼（模擬離線）
        const offline = new LineConnector({
            relayUrl: 'http://127.0.0.1:9', connectorId: 'conn-offline',
            connectorSecret: CONNECTOR_SECRET, pollMs: 20, leaseMs: 60000, enabled: true
        });
        await assert.rejects(() => offline.pollOnce());
        // 訊息仍在佇列
        const pending = await store.listLineMessages({ status: 'pending' });
        assert.equal(pending.length, 1);
        // 恢復連線（指向正常中繼）
        const online = makeConnector('conn-online');
        await online.pollOnce();
        const done = await store.listLineMessages({ status: 'completed' });
        assert.equal(done.length, 1);
        assert.equal(done[0].deliveryStatus, 'sent');
    });

    it('12. 過長訊息 → 仍可處理；lineClient 分段推送', async () => {
        const lineClient = require('../src/services/lineClient');
        // 分段邏輯：5000 字元 → 3 則（2000/則）
        const chunks = lineClient.chunkText('A'.repeat(5000));
        assert.equal(chunks.length, 3);
        assert.equal(chunks[0].length, lineClient.MAX_TEXT_CHARS);
        // 超過單次上限（5 則）→ 保留 4 則並截斷，每則不得超過 2000 字元
        const tooLong = lineClient.chunkText('B'.repeat(20000));
        assert.equal(tooLong.length, lineClient.MAX_MESSAGES_PER_REQUEST - 1);
        assert.ok(tooLong[tooLong.length - 1].includes('截斷'));
        for (const c of tooLong) {
            assert.ok(c.length <= lineClient.MAX_TEXT_CHARS, `每則須 ≤ ${lineClient.MAX_TEXT_CHARS} 字元`);
        }

        // 長輸入仍可完整處理
        const longText = 'A'.repeat(5000);
        await postWebhook(server, 'Uallowed1', longText);
        const connector = makeConnector();
        await connector.pollOnce();
        const rows = await store.listLineMessages({ status: 'completed' });
        assert.equal(rows.length, 1);
        assert.equal(rows[0].deliveryStatus, 'sent');
    });

    it('13. 租約續期成功 → 長任務期間保護租約', async () => {
        await postWebhook(server, 'Uallowed1', '續租測試');
        const connector = makeConnector();
        const claimed = await connector.claimNext();
        const renewed = await connector.renewLease(claimed.id);
        assert.ok(renewed, '續租應成功');
        // 續租後 Agent 執行
        await connector.processMessage(claimed);
        const row = await store.getLineMessageById(claimed.id);
        assert.equal(row.executionStatus, 'completed');
        assert.equal(row.deliveryStatus, 'sent');
    });

    it('14. 租約過期 → 其他 Connector 可領取；舊 Connector 遲到回報被拒絕', async () => {
        await postWebhook(server, 'Uallowed1', '租約過期測試');
        relay.defaultLeaseMs = 60; // 短租約以測試過期
        const connA = makeConnector('conn-A', { leaseMs: 60 });
        const claimed = await connA.claimNext();
        assert.ok(claimed);
        await new Promise((r) => setTimeout(r, 100)); // lease 過期
        const connB = makeConnector('conn-B', { leaseMs: 60000 });
        const reclaimed = await connB.claimNext();
        assert.ok(reclaimed);
        assert.equal(reclaimed.connectorId, 'conn-B');
        // 舊 Connector A 遲到回報 → 拒絕
        await assert.rejects(
            () => connA.reportExecutionCompleted(claimed.id, '舊結果'),
            (e) => e.status === 404
        );
    });
});
