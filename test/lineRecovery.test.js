// LINE Bridge — 伺服器重啟恢復與 TaskService 相依性測試（M2 §六）
//
// 驗證：
//   1. LINE Bridge 的訊息狀態儲存在 line_messages（DB/隔離測試庫），
//      而非依賴 MemoryTaskStore 的 TaskService。
//   2. agentOrchestrator 為 process-local（重啟後清空），但 line_messages
//      的 processing + 過期 lease 可被新 Connector 恢復（不遺失、可重跑）。
//   3. 恢復後 Agent 會重新執行（因為 agentOrchestrator 狀態已遺失），
//      這是 at-least-once 語意；結果由 line_messages 保留。

require('dotenv').config();
process.env.MOCK_OPENCODE = 'true';
process.env.NODE_ENV = 'development';
process.env.WORKSPACE_ROOT = require('path').join(require('os').tmpdir(), 'todayai-line-recovery-test');
process.env.LINE_CHANNEL_SECRET = 'test-channel-secret-0123456789abcdef';
process.env.LINE_CONNECTOR_SECRET = 'test-connector-secret-do-not-use-in-production';
process.env.LINE_ALLOWED_USER_IDS = 'Uallowed1';
process.env.LINE_BRIDGE_SESSION_ID = 'line-bridge-recovery';
process.env.LINE_BRIDGE_OWNER = 'line-bridge-recovery';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const crypto = require('crypto');

const { LineRelay, MemoryLineStore, resetSharedMemoryForTests } = require('../src/services/lineRelay');
const { createLineRouter } = require('../src/routes/line');
const { LineConnector } = require('../src/services/lineConnector');
const agentOrchestrator = require('../src/services/agentOrchestrator');

const SECRET = 'conn-secret-test';

function fakeLineClient() {
    const sent = { pushes: [] };
    return {
        isConfigured: () => true,
        maskError: (e) => String(e && e.message || e).slice(0, 200),
        replyMessage: async () => ({ ok: true, status: 200 }),
        pushMessage: async (to, texts) => { sent.pushes.push({ to, texts }); return { ok: true, status: 200 }; },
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

async function enqueue(store, id) {
    return store.createLineMessage({
        id, webhookEventId: `evt-${id}`, lineUserId: 'Uallowed1',
        content: `task ${id}`, replyToken: `rt-${id}`
    });
}

describe('LINE Bridge 恢復與持久化', () => {
    let store, relay, client, server, servers, agentCalls;

    beforeEach(async () => {
        resetSharedMemoryForTests();
        agentOrchestrator._clearForTests();
        servers = [];
        store = new MemoryLineStore();
        client = fakeLineClient();
        relay = new LineRelay({
            store, lineClient: client, allowedUsers: new Set(['Uallowed1']), connectorSecret: SECRET,
        });
        server = await startApp(createLineRouter({ relay, lineClient: client }));
        servers.push(server);
        agentCalls = 0;
        const orig = agentOrchestrator.runTask;
        agentOrchestrator.runTask = async function (id, opts) {
            agentCalls += 1;
            return orig.call(agentOrchestrator, id, opts);
        };
        agentOrchestrator._origRunTask = orig;
    });

    afterEach(async () => {
        agentOrchestrator.runTask = agentOrchestrator._origRunTask;
        for (const s of servers) { try { s.close(); } catch {} }
        servers = [];
        agentOrchestrator._clearForTests();
    });

    const url = () => `http://127.0.0.1:${servers[0].address().port}`;
    const make = (id, opts = {}) => new LineConnector({
        relayUrl: url(), connectorId: id, connectorSecret: SECRET,
        pollMs: 20, leaseMs: 60000, agentTimeoutMs: 30000, enabled: true, ...opts
    });

    it('1. LINE Bridge 不依賴 TaskService（以 agentOrchestrator 為執行路徑）', () => {
        // lineConnector 使用 lineAgentAdapter → agentOrchestrator，非 TaskService。
        const connectorSrc = require('fs').readFileSync(
            require('path').join(__dirname, '..', 'src', 'services', 'lineConnector.js'), 'utf8'
        );
        assert.ok(connectorSrc.includes('lineAgentAdapter'), 'lineConnector 應使用 lineAgentAdapter');
        assert.ok(!connectorSrc.includes("require('./taskService')"), 'lineConnector 不應依賴 TaskService');
    });

    it('2. 伺服器重啟（agentOrchestrator 清空）後，processing 訊息可由新 Connector 恢復', async () => {
        const msg = await enqueue(store, 'recovery-1');
        relay.defaultLeaseMs = 50;
        const conn1 = make('conn-before-restart', { leaseMs: 50 });
        const claimed = await conn1.claimNext();
        assert.ok(claimed);
        assert.equal(claimed.executionStatus, 'processing');
        assert.equal(agentCalls, 0, '僅領取，尚未執行 Agent');

        // 模擬伺服器重啟：agentOrchestrator 的 process-local 任務被清空
        agentOrchestrator._clearForTests();
        // lease 過期
        await new Promise((r) => setTimeout(r, 80));

        // 新 Connector 啟動並恢復
        const conn2 = make('conn-after-restart', { leaseMs: 60000 });
        await conn2.pollOnce();

        assert.equal(agentCalls, 1, '恢復後 Agent 應重新執行一次');
        const rows = await store.listLineMessages({ status: 'completed' });
        assert.equal(rows.length, 1);
        assert.equal(rows[0].deliveryStatus, 'sent');
        assert.ok(rows[0].resultText && rows[0].resultText.length > 0);
        assert.equal(client.sent.pushes.length, 1);
    });

    it('3. 恢復採用 at-least-once：訊息不遺失，結果保留', async () => {
        // 訊息存在於 line_messages（模擬 DB），重啟後仍在
        const msg = await enqueue(store, 'recovery-2');
        // 模擬 Agent 曾執行但 Connector 在回報前崩溃：processing + 過期 lease
        relay.defaultLeaseMs = 40;
        const conn1 = make('conn-crash', { leaseMs: 40 });
        await conn1.claimNext();
        agentOrchestrator._clearForTests();
        await new Promise((r) => setTimeout(r, 70));

        // 新 Connector 恢復
        const conn2 = make('conn-recover');
        await conn2.pollOnce();

        // 訊息未遺失，且最終完成
        const all = await store.listLineMessages({});
        assert.equal(all.length, 1, '訊息不得遺失');
        assert.equal(all[0].executionStatus, 'completed');
        assert.equal(all[0].deliveryStatus, 'sent');
    });

    it('4. TaskService MemoryTaskStore 不影響 LINE 狀態（line_messages 為準）', async () => {
        // TaskService 使用記憶體 store；LINE 使用 line_messages。
        // 清空 agentOrchestrator（模擬重啟）不應影響 line_messages 的訊息。
        const msg = await enqueue(store, 'recovery-3');
        agentOrchestrator._clearForTests();
        const stillThere = await store.getLineMessageById(msg.id);
        assert.ok(stillThere, '重啟後 line_messages 仍應存在');
        assert.equal(stillThere.executionStatus, 'pending');
    });
});
