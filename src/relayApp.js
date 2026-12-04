// Today AI — LINE Bridge 公開 Relay（最小化、只負責傳輸與佇列）。
//
// 部署邊界（重要）：
//   公開 Relay 只接收、驗證、排隊與傳遞 LINE 訊息。
//   真正的 Agent、檔案操作與命令執行留在使用者自己的電腦（本機 Connector）。
//
// 本 app 只掛載 /api/line/* 路由，**不掛載** filesystem/git/command/test/chat
// 等需要本機資源的路由，也不啟動本機 LINE Connector。
//
// 與 src/app.js 的差異：
//   - 不做靜態前端服務
//   - 不掛載认证中介層保護的本機 API
//   - 不做 native tools 註冊（Agent 在本機執行）
//   - 只做 DATABASE_URL 檢查（Neon 訊息佇列）

require('dotenv').config();
const express = require('express');
const { getSql, initDb } = require('./db/db');
const lineRouter = require('./routes/line');

const app = express();

// Relay 需要資料庫（Neon 佇列）才能運作。缺失時在請求階段回 503，
// 而非在 module 載入時崩潰整個 Vercel 應用。
function requireDatabase(req, res, next) {
    if (!getSql()) {
        return res.status(503).type('application/json').send(JSON.stringify({
            error: 'relay database not configured'
        }));
    }
    next();
}

// LINE webhook 為 server-to-server，不需 CORS；不開放跨來源瀏覽器存取。
// 只接受 JSON body（webhook 使用 raw body 做簽章驗證）。
app.use('/api/line', requireDatabase, lineRouter);

// 健康檢查（公開，但不暴露使用者訊息或秘密；不需要資料庫）
app.get('/api/line/health', (_req, res) => {
    res.type('application/json').send(JSON.stringify({ ok: true, service: 'today-ai-line-relay' }));
});

// 初始化資料庫（Neon 佇列；缺少 DATABASE_URL 時僅警告，不退出）
initDb();

// 一致錯誤處理
app.use((err, req, res, _next) => {
    console.error('[RELAY] unhandled error:', err && err.message ? err.message : err);
    if (res.headersSent) return;
    res.status(500).type('application/json').send(JSON.stringify({ error: 'relay error' }));
});

app.use('/api', (_req, res) => {
    res.status(404).type('application/json').send(JSON.stringify({ error: 'Not Found' }));
});

module.exports = app;
