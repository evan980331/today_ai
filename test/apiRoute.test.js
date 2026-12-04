// API 入口路由分派測試（M3-A §2）
//
// 驗證 api/index.js（Vercel serverless 入口）的路由分派：
//   - /api/line/* → relayApp（公開，僅傳輸/佇列，不暴露本機資源）
//   - 其他 /api/* → 完整 IDE app（需 session 認證，不公開本機管理 API）
//   - 未知路徑 → 404
//
// 不測試 relayApp 內部細節（已由 test/relayApp.test.js 覆蓋），只測試
// api/index.js 的路由分派決策。

require('dotenv').config();
process.env.NODE_ENV = 'test';
process.env.LINE_CHANNEL_SECRET = 'test-channel-secret-0123456789abcdef';
process.env.LINE_CONNECTOR_SECRET = 'test-connector-secret-do-not-use-in-production';
process.env.LINE_ALLOWED_USER_IDS = 'Uallowed1';
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

// api/index.js 載入時會 require src/app（validateEnv 僅警告不退出）與
// src/relayApp（已修正：不再在載入時 process.exit）。兩者皆可安全載入。
const apiHandler = require('../api/index');

let server;
let base;

before(async () => {
    server = http.createServer(apiHandler);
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

describe('API 入口路由分派（api/index.js）', () => {
    it('LINE webhook 路徑由 relayApp 處理（無簽章 → 401，不回退完整 app 404）', async () => {
        const r = await req('/api/line/webhook', {
            method: 'POST',
            body: JSON.stringify({ events: [] })
        });
        // relayApp 處理：無簽章 → 401；若回退到完整 app，會是 404（無此路由）或需要登入
        assert.equal(r.status, 401, `LINE webhook 應由 relayApp 處理並回 401，實際 ${r.status}`);
    });

    it('LINE webhook 無效簽章 → 401（由 relayApp 驗證，不回退完整 app）', async () => {
        const r = await req('/api/line/webhook', {
            method: 'POST',
            headers: { 'x-line-signature': 'invalid==' },
            body: JSON.stringify({ events: [] })
        });
        assert.equal(r.status, 401);
    });

    it('LINE health 由 relayApp 處理（200，不暴露秘密）', async () => {
        const r = await req('/api/line/health');
        assert.equal(r.status, 200);
        assert.equal(r.data.ok, true);
        assert.ok(!r.text.includes('secret'), 'health 不得包含秘密');
        assert.ok(!r.text.includes('token'), 'health 不得包含 token');
    });

    it('本機檔案系統路由不透過 relayApp 公開（由完整 app 處理，需 auth；非公開）', async () => {
        for (const p of ['/api/filesystem/list', '/api/filesystem/read', '/api/filesystem/write']) {
            const r = await req(p, { method: 'POST', body: {} });
            // 完整 app 的 authMiddleware 會攔截未登入請求 → 401。
            // 重點：不會回 404（說明請求確實到達完整 app 的路由層），也不是公開的。
            assert.ok(r.status === 401 || r.status === 400,
                `${p} 應由完整 app 處理並回 401/400（需認證），實際 ${r.status}`);
        }
    });

    it('本機命令/測試/聊天/工作區路由不透過 relayApp 公開', async () => {
        for (const p of ['/api/command/execute', '/api/test/run', '/api/chat', '/api/chat/stream', '/api/workspaces']) {
            const r = await req(p, { method: 'POST', body: {} });
            assert.ok(r.status === 401 || r.status === 400,
                `${p} 應由完整 app 處理並回 401/400（需認證），實際 ${r.status}`);
        }
    });

    it('本機認證路由不透過 relayApp 公開（POST /api/auth/login 需要認證參數）', async () => {
        // 用 POST（該路由只接受 POST），無 body → 完整 app 回 401
        const r = await req('/api/auth/login', { method: 'POST', body: {} });
        assert.ok(r.status === 401 || r.status === 400,
            `/api/auth/login 應由完整 app 處理並回 401/400，實際 ${r.status}`);
    });

    it('未知 /api/* 路徑要求認證（401），不公開本機資源', async () => {
        // 未知路徑會先經過完整 app 的 authMiddleware，未認證請求被拒絕（401）
        // 而不會公開資源或回 200。這比 404 更安全，不洩露路徑存在與否。
        const r = await req('/api/nonexistent-path-xyz');
        assert.equal(r.status, 401, `未知路徑應要求認證（401），實際 ${r.status}`);
    });

    it('URL 編碼的 LINE 路徑不應誤導路由分派', async () => {
        // URL 編碼的路徑不應匹配 relayApp 的 /api/line/* 前綴
        // 這些應落入完整 app，由 authMiddleware 阻擋（401）
        const encodedPaths = [
            '/api/%6cine/webhook',      // %6c = 'l'
            '/api/line%2fwebhook',      // %2f = '/'
            '/api/LINE/webhook',        // 大寫 LINE
        ];
        for (const p of encodedPaths) {
            const r = await req(p, { method: 'POST', body: JSON.stringify({ events: [] }) });
            assert.ok(r.status === 401 || r.status === 400,
                `URL 編碼路徑 ${p} 應由完整 app 處理並回 401/400，實際 ${r.status}`);
        }
    });

    it('Vercel rewrite 還原依賴標頭：缺少原始路徑標頭時不公開本機資源', async () => {
        // 模擬 Vercel 將 /api/line/webhook 重寫為 /api，且缺少所有
        // 原始路徑標頭。此時 req.url = '/api'，不匹配 isLine，應落入
        // 完整 app 並由 authMiddleware 阻擋（401），不公開本機資源。
        const r = await req('/api', { method: 'POST', body: JSON.stringify({ events: [] }) });
        // 不應回 200（公開資源），應由完整 app 的 authMiddleware 阻擋
        assert.ok(r.status === 401 || r.status === 400,
            `缺少原始路徑標頭時 /api 不應公開資源，實際 ${r.status}`);
    });

    it('relayApp 不處理非 LINE 路徑（即使 URL 看似相關）', async () => {
        // /api/linex 不是以 /api/line/ 開頭，也不等於 /api/line
        const r = await req('/api/linex/webhook', {
            method: 'POST',
            body: JSON.stringify({ events: [] })
        });
        // 應由完整 app 處理（401），不應由 relayApp 處理（relayApp 不會匹配 linex）
        assert.ok(r.status === 401 || r.status === 400,
            `/api/linex/webhook 應由完整 app 處理，實際 ${r.status}`);
    });
});
