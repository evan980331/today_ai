// Vercel serverless entrypoint for LINE Bridge Relay only.
//
// 此入口僅用於公開 LINE Bridge Relay，絕不載入完整 IDE app。
// 所有非 LINE 路徑均回 404，確保本機檔案系統、命令執行、聊天等
// 本機資源絕不透過此入口暴露。
//
// 部署方式：Vercel Functions 將 /api/line/* 導向本入口，或直接以本
// 檔案作為 Relay-only 服務的入口。
//
// 安全邊界：
//   - 只掛載 src/relayApp（僅 /api/line/* 路由）
//   - 不載入 src/app（完整 IDE app，包含 filesystem/command/test/chat 等）
//   - 缺少 DATABASE_URL 時回 503，不假裝可用
//   - 缺少 LINE_CHANNEL_SECRET 時 webhook 回 503（fail closed）

module.exports = require('../src/relayApp');
