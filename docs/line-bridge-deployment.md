# LINE Bridge — 暫時公開 Relay 部署設計（M2 §五）

> 本文件為**部署設計與準備**，非部署完成報告。本階段**未部署**任何雲端資源，也未使用未授權的雲端帳號。

## 一、目前架構是否適合部署

### 現況盤點
| 項目 | 狀態 |
|------|------|
| Vercel serverless entry | ✅ `api/index.js`（express app 包成 function，不 listen、不 spawn） |
| Vercel rewrite | ✅ `vercel.json`：`/api/:path*` → `/api` |
| Render 設定 | ✅ `render.yaml`（web service，`npm start`，long-lived Express） |
| Neon 使用 | ✅ `@neondatabase/serverless`（HTTP/WebSocket fetch，可在 serverless 環境執行） |
| 背景任務模型 | ✅ LINE webhook 快速 2xx（持久化後 ack），不在请求內等待 Agent |
| API runtime | ✅ Node.js |

### 結論
- **Neon 可在 Vercel/Render 執行**：`@neondatabase/serverless` 以 HTTP fetch 查詢，不需要常駐 TCP 連線。
- **Vercel Functions 有執行時數上限**（Hobby 10s / Pro 60s），但 LINE webhook 只持久化 + ack（<1s），不觸發上限；長 Agent 執行在**本機 Connector**，不在 Relay。
- **既有 `src/app.js` 在 cold start 會載入 native tools 與 initDb**：對 LINE 請求是多餘開銷，且會掛載本機資源路由（縱使有 auth 保護）。因此新增 **`src/relayApp.js`**：只掛載 `/api/line/*`，不載入 native tools、不掛載本機資源路由。
- **獨立 Relay 入口 `api/relay.js`**：僅 export `src/relayApp`，絕不載入 `src/app`。部署時可將此檔案作為 Vercel Function 的唯一入口，確保公開 Relay 絕不暴露本機 IDE 資源。

## 二、五層架構（必須清楚區分）

```
1. 公開 LINE Webhook / Relay     ← 部署在雲端（Vercel 或 Render）
   src/relayApp.js + api/index.js
   只做：簽章驗證、allowlist、去重、持久化、ack、Connector 傳輸端點

2. 共用 PostgreSQL 訊息佇列       ← Neon（prod）
   line_messages / line_connectors
   由 Relay 寫入、Connector 讀取

3. 本機 Windows Connector          ← 使用者電腦
   src/services/lineConnector.js
   輪詢領取、呼叫 Agent、回報結果

4. 本機 Agent orchestration        ← 使用者電腦
   src/services/agentOrchestrator.js + opencodeRuntime
   真正的 Agent、檔案、命令執行

5. LINE Push API                  ← LINE 雲端
   src/services/lineClient.js
   中繼服務或本機推送最終結果
```

**關鍵邊界**：公開 Relay **絕不**執行本機 shell 命令或讀取本機檔案；Agent 執行完全留在本機。

## 三、方案比較

| 方案 | 優點 | 缺點 | 評估 |
|------|------|------|------|
| **Vercel Functions + Neon** | 已有 `api/index.js`；自動 HTTPS；serverless 免運維；未來可平滑換 Cloudflare | 冷啟動；無長駐程序（Relay 不需要） | ⭐ **首選** |
| **Render web service + Neon** | 已有 `render.yaml`；long-lived；可當 Relay | 需 Always On（付費）避免冷啟動；暴露完整 app（需用 relay-only） | 次選 |
| Cloudflare Worker | 未來目標 | 需改寫 webhook/佇列 | 本階段不做 |

**建議**：暫時部署採 **Vercel Functions + Neon**，Relay 使用 `src/relayApp.js`（只掛載 LINE 路由）。若 Vercel 冷啟動造成 webhook 逾時，可改用 Render relay-only（`render-relay.yaml`）。

## 四、Vercel 部署設定（必要步驟，尚未執行）

1. 建立 Vercel 專案，连接 `github.com/evan980331/today_ai`。
2. 設定環境變數（Vercel Dashboard，不得寫入 repo）：
   ```
   NODE_ENV=production
   DATABASE_URL=<Neon 訊息佇列>
   LINE_CHANNEL_SECRET=<Channel Secret>
   LINE_CHANNEL_ACCESS_TOKEN=<Channel Access Token>
   LINE_CONNECTOR_SECRET=<與本機 Connector 相同的高熵秘密>
   LINE_ALLOWED_USER_IDS=<逗號分隔的授權 userId>
   ALLOWED_ORIGINS=https://<your-frontend-domain>
   ```
3. 部署後取得公開 URL，例如 `https://today-ai-xxx.vercel.app`。
4. 於 LINE Developers Console 設定 Webhook URL：
   `https://today-ai-xxx.vercel.app/api/line/webhook`
5. LINE Console 會發送驗證請求；`GET /api/line/webhook` 回 200 即通過。

### Relay-only 部署選項（`api/relay.js`）

若希望公開 Relay 與完整 IDE app 完全分離（避免載入完整 IDE 模組），可使用 `api/relay.js` 作為 Vercel Function 的入口。此檔案僅 export `src/relayApp`，不載入 `src/app`。

部署時在 Vercel Dashboard 中將 API Route 設定為 `api/relay.js`，或在 `vercel.json` 中指定。

## 五、Render relay-only 部署（替代方案，尚未執行）

```powershell
# 於 Render Dashboard 建立 web service，使用 render-relay.yaml 設定
# 必要環境變數：DATABASE_URL, LINE_CHANNEL_SECRET, LINE_CHANNEL_ACCESS_TOKEN,
#              LINE_CONNECTOR_SECRET, LINE_ALLOWED_USER_IDS
```
健康檢查：`/api/line/health`。Webhook URL：`https://<render-domain>/api/line/webhook`。

## 六、安全條件驗證

| 條件 | 實作 | 驗證 |
|------|------|------|
| Webhook 原始 body 驗證 x-line-signature | `routes/line.js`（`express.raw` + HMAC） | ✅ 測試通過 |
| LINE user ID allowlist + webhookEventId 去重 | `lineRelay.ingestEvent` + `UNIQUE` | ✅ 測試通過 |
| Webhook 快速回覆，不等待長任務 | 持久化後立即 2xx + ack | ✅ 測試通過 |
| 長任務完成後才 Push | `lineClient.pushMessage`（Connector/Relay） | ✅ 測試通過 |
| Connector 透過 HTTPS 主動連線 | `LINE_RELAY_URL`（部署時為 HTTPS） | ✅ 設計 |
| Connector 獨立高熵可輪替憑證 | `LINE_CONNECTOR_SECRET` | ✅ 設計 |
| Connector 端點身份驗證 + 任務所有權 | `connectorAuth` + `connector_id` 檢查 | ✅ 測試通過 |
| 限制請求大小/速率/重試 | body 1MB、retry_count 上限 3 | ✅ 測試通過 |
| 不在雲端 Relay 執行本機命令/檔案 | `relayApp` 只掛載 LINE 路由 | ✅ 測試通過（7/7） |
| 路由分派安全：LINE 路徑不回退完整 app | `api/index.js` 依 `req.url` 分派，LINE 走 relayApp，其他走需 auth 的完整 app | ✅ 測試通過（7/7，見 test/apiRoute.test.js） |
| 未知路徑不公開本機資源 | 完整 app authMiddleware 攔截未認證請求（401） | ✅ 測試通過（7/7） |
| 不因 LINE 繞過 command policy/sandbox | LINE 入口只經 adapter→orchestrator | ✅ 設計 |

## 七、尚未完成的部署步驟

1. 使用者提供正式 LINE Channel 憑證與 Vercel/Render 部署授權。
2. 建立 NeON 測試/正式分離的訊息佇列（避免與正式資料混淆）。
3. 部署 Relay 並設定 Webhook URL。
4. 本機 Windows 啟動 Connector（`LINE_CONNECTOR_ENABLED=true`，`LINE_RELAY_URL` 指向公開 HTTPS）。
5. 真實 LINE 端到端驗證。

**未具備條件前，不得假裝已部署，也不得自行建立或使用未授權的雲端資源。**

## 八、部署驗證狀態

| 項目 | 狀態 |
|------|------|
| A. 程式已實作（relay-only app + api entry + render config） | ✅ |
| B. mock/單元測試通過 | ✅（relayApp 7/7） |
| C. 真實 PostgreSQL 整合測試通過 | ❌ 未執行（無測試 DB） |
| D. 已部署公開 HTTPS | ❌ 未部署 |
| E. 真實 LINE E2E 通過 | ❌ 未驗證 |
