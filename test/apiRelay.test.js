// API 入口路由分派測試（M3-D0 §2）
//
// 驗證 api/relay.js（Vercel serverless 入口，LINE Relay 專用）：
//   - /api/line/* → relayApp（公開，僅傳輸/佇列，不暴露本機資源）
//   - 其他 /api/* → 404（絕不回退完整 IDE app）
//   - 未知路徑 → 404
//
// 此入口絕不載入 src/app（完整 IDE app），確保公開 Relay 絕不暴露
// 本機檔案系統、命令執行、聊天等本機資源。

require('dotenv').config();
process.env.NODE_ENV = 'test';
process.env.LINE_CHANNEL_SECRET = 'test-channel-secret-0123456789abcdef';
process.env.LINE_CONNECTOR_SECRET = 'test-connector-secret-do-not-use-in-production';
process.env.LINE_ALLOWED_USER_IDS = 'Uallowed1';
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

// api/relay.js 僅載入 src/relayApp，不載入 src/app（完整 IDE app）。
const relayHandler = require('../api/relay');

let server;
let base;

before(async () => {
    server = http.createServer(relayHandler);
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
        body: body === null ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, data, text };
}

describe('API 入口路由分派（api/relay.js，Relay 專用）', () => {
    it('LINE webhook 路徑由 relayApp 處理（無簽章 → 401，不回退完整 app）', async () => {
        const r = await req('/api/line/webhook', {
            method: 'POST',
            body: JSON.stringify({ events: [] })
        });
        // DATABASE_URL 未設定 → relayApp 回 503；無論如何不會回退完整 app
        assert.ok(r.status === 401 || r.status === 503,
            `LINE webhook 應由 relayApp 處理，實際 ${r.status}`);
    });

    it('LINE webhook 無效簽章 → 401（由 relayApp 驗證，不回退完整 app）', async () => {
        const r = await req('/api/line/webhook', {
            method: 'POST',
            headers: { 'x-line-signature': 'invalid==' },
            body: JSON.stringify({ events: [] })
        });
        assert.ok(r.status === 401 || r.status === 503);
    });

    it('LINE health 由 relayApp 處理（200，不暴露秘密）', async () => {
        const r = await req('/api/line/health');
        assert.equal(r.status, 200);
        assert.equal(r.data.ok, true);
        assert.ok(!r.text.includes('secret'), 'health 不得包含秘密');
        assert.ok(!r.text.includes('token'), 'health 不得包含 token');
    });

    it('本機檔案系統路由不透過 relayApp 公開（→ 404，不進入完整 app）', async () => {
        for (const p of ['/api/filesystem/list', '/api/filesystem/read', '/api/filesystem/write']) {
            const r = await req(p, { method: 'POST', body: {} });
            assert.equal(r.status, 404,
                `${p} 應由 relayApp 回 404（不進入完整 app），實際 ${r.status}`);
        }
    });

    it('本機命令/測試/聊天/工作區路由不透過 relayApp 公開（→ 404）', async () => {
        for (const p of ['/api/command/execute', '/api/test/run', '/api/chat', '/api/chat/stream', '/api/workspaces']) {
            const r = await req(p, { method: 'POST', body: {} });
            assert.equal(r.status, 404,
                `${p} 應由 relayApp 回 404（不進入完整 app），實際 ${r.status}`);
        }
    });

    it('本機認證路由不透過 relayApp 公開（→ 404）', async () => {
        const r = await req('/api/auth/login', { method: 'POST', body: {} });
        assert.equal(r.status, 404,
            `/api/auth/login 應由 relayApp 回 404（不進入完整 app），實際 ${r.status}`);
    });

    it('未知 /api/* 路徑回 404（不公開本機資源）', async () => {
        const r = await req('/api/nonexistent-path-xyz');
        assert.equal(r.status, 404, `未知路徑應回 404，實際 ${r.status}`);
    });

    it('URL 編碼的 LINE 路徑不應誤導路由分派', async () => {
        const encodedPaths = [
            '/api/%6cine/webhook',      // %6c = 'l' (小寫 l 的編碼)
            '/api/line%2fwebhook',      // %2f = '/'
        ];
        for (const p of encodedPaths) {
            const r = await req(p, { method: 'POST', body: JSON.stringify({ events: [] }) });
            // URL 編碼路徑不匹配 /api/line*，應回 404（不進入 relayApp，也不進入完整 app）
            assert.equal(r.status, 404,
                `URL 編碼路徑 ${p} 應回 404，實際 ${r.status}`);
        }
    });

    it('缺少原始路徑標頭時 /api 不公開本機資源（→ 404）', async () => {
        const r = await req('/api', { method: 'POST', body: JSON.stringify({ events: [] }) });
        // 沒有 x-matched-path 等標頭，req.url 保持 '/api'，不匹配 /api/line*
        assert.equal(r.status, 404,
            `缺少原始路徑標頭時 /api 應回 404，實際 ${r.status}`);
    });

    it('非 LINE 路徑（即使看似相關）不進入 relayApp', async () => {
        const r = await req('/api/linex/webhook', {
            method: 'POST',
            body: JSON.stringify({ events: [] })
        });
        assert.equal(r.status, 404,
            `/api/linex/webhook 應回 404，實際 ${r.status}`);
    });
});
