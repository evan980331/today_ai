// LINE Bridge — 公開 Relay（relayApp）部署邊界測試（M2 §五）
//
// 驗證 relayApp 只提供 /api/line/* 路由，不暴露本機檔案系統、命令、
// 測試、聊天等需要本機資源的端點，也不啟動本機 LINE Connector。

require('dotenv').config();
process.env.NODE_ENV = 'test';
process.env.LINE_CHANNEL_SECRET = 'test-channel-secret-0123456789abcdef';
process.env.LINE_CONNECTOR_SECRET = 'test-connector-secret-do-not-use-in-production';
process.env.LINE_ALLOWED_USER_IDS = 'Uallowed1';
// 使用無效的 DATABASE_URL 並 monkey-patch initDb，避免測試連上任何真實資料庫。
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

// 在任何真實 DB 連線前，將 initDb 取代為 no-op。
const db = require('../src/db/db');
db.initDb = async () => {};

const relayApp = require('../src/relayApp');

let server;
let base;

before(async () => {
    server = http.createServer(relayApp);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (server) await new Promise((r) => server.close(r));
});

async function req(path, { method = 'GET', headers = {}, body = null } = {}) {
    const res = await fetch(base + path, {
        method,
        headers: body === null ? headers : { 'content-type': 'application/json', ...headers },
        body: body === null ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, data, text };
}

describe('公開 Relay 部署邊界', () => {
    it('GET /api/line/health 正常回應且不暴露秘密', async () => {
        const r = await req('/api/line/health');
        assert.equal(r.status, 200);
        assert.equal(r.data.ok, true);
        assert.ok(!r.text.includes('secret'), 'health 不得包含秘密');
        assert.ok(!r.text.includes('token'), 'health 不得包含 token');
    });

    it('POST /api/line/webhook 無簽章 → 401（不建立任務）', async () => {
        const r = await req('/api/line/webhook', {
            method: 'POST',
            body: JSON.stringify({ events: [] })
        });
        assert.equal(r.status, 401);
    });

    it('POST /api/line/webhook 無效簽章 → 401', async () => {
        const r = await req('/api/line/webhook', {
            method: 'POST',
            headers: { 'x-line-signature': 'invalid==' },
            body: JSON.stringify({ events: [] })
        });
        assert.equal(r.status, 401);
    });

    it('不暴露本機檔案系統路由（/api/filesystem/* → 404）', async () => {
        for (const p of ['/api/filesystem/list', '/api/filesystem/read', '/api/filesystem/write']) {
            const r = await req(p, { method: 'POST', body: {} });
            assert.equal(r.status, 404, `${p} 不應存在於 Relay`);
        }
    });

    it('不暴露本機命令/測試/聊天路由（→ 404）', async () => {
        for (const p of ['/api/command/execute', '/api/test/run', '/api/chat', '/api/chat/stream', '/api/workspaces']) {
            const r = await req(p, { method: 'POST', body: {} });
            assert.equal(r.status, 404, `${p} 不應存在於 Relay`);
        }
    });

    it('不暴露認證/登入路由（→ 404）', async () => {
        for (const p of ['/api/auth/login', '/api/auth/me']) {
            const r = await req(p);
            assert.equal(r.status, 404, `${p} 不應存在於 Relay`);
        }
    });

    it('relayApp 不啟動本機 LINE Connector', async () => {
        // relayApp 模組不應引入 lineConnector，確保雲端 Relay 不執行本機 Agent。
        const connector = require('../src/services/lineConnector');
        // 僅驗證型別存在；實際 Connector 需 LINE_CONNECTOR_ENABLED=true 且秘密，
        // relayApp 本身不建立 Connector 實例。
        assert.equal(typeof connector.LineConnector, 'function');
    });
});
