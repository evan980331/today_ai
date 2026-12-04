# LINE Bridge — 持久化與其他安全風險（M2 §六）

## 一、TaskService MemoryTaskStore 對 LINE 的影響

### 分析
| 元件 | 儲存後端 | 重啟後 | 對 LINE 的影響 |
|------|---------|--------|---------------|
| LINE 訊息佇列 | `line_messages`（Neon / 隔離測試庫） | ✅ 保留 | **無影響**：LINE Bridge 以 `line_messages` 為權威狀態 |
| Agent 執行狀態 | `agentOrchestrator`（process-local Map） | ❌ 清空 | 重啟後 task 遺失，但 `line_messages` 仍保留 |
| TaskService（Web UI 任務面板） | `MemoryTaskStore` | ❌ 清空 | **不影響 LINE**：LINE Bridge 不使用 TaskService |

### 結論
- **LINE Bridge 不依賴 TaskService**。`lineConnector` 使用 `lineAgentAdapter → agentOrchestrator`（見 `test/lineRecovery.test.js` 第 1 項）。
- 伺服器重啟時，`line_messages` 中 `processing` 且 lease 過期的訊息可被新 Connector 重新領取（`claimLineMessage` 的 reclaim 條件）。
- Agent 執行狀態（`agentOrchestrator` 的 in-memory Map）會遺失，因此恢復時 **Agent 會重新執行一次**（at-least-once）。
- 結果保留於 `result_text`，不因重啟遺失。

### 失敗情境（明確記錄，非「已知限制」）
1. **Agent 執行中伺服器重啟**：`agentOrchestrator` task 清空 → 該次執行結果遺失 → `line_messages` 停留 `processing`（lease 過期後）→ 新 Connector 重新領取並重跑 Agent。
2. **重复執行風險**：若 Agent 已完成但 Connector 在回報前崩潰，`line_messages` 仍為 `processing`；恢復後會重跑 Agent（外部副作用可能重複）。
3. **at-least-once 而非 exactly-once**：本設計明確採用 at-least-once + 結果保留；不宣稱 exactly-once。

### 後續方案
- 若要降低重複執行：可為 Agent 任務引入 idempotency key（以 `line_messages.id` 為鍵），由 runtime 端去重（需 OpenCode 支援）。
- TaskService 持久化（Web UI）為獨立議題，不阻塞 LINE。

## 二、子程序執行安全（npm/npx）

### 現有防護
`commandPolicy.js` + `commandService.js`：
- 明確 allowlist（npm/npx/node/git/python/pytest）+ denied list。
- 無 shell 字串：argv 陣列，`META_RE` 拒絕 shell meta 字元、env 語法、globbing、`..`、UNC。
- cwd 與 path-like argv 必須位於 workspace root 內（realpath 驗證）。
- 子程序環境變數已去除 secret-shaped 鍵（`DATABASE_URL`、`LINE_CHANNEL_SECRET`、`LINE_CONNECTOR_SECRET` 等）。
- timeout（上限 120s）、process-tree kill、輸出上限 64KB。

### 残余風險（明確記錄）
**`npx` 與 `npm` 本質上可執行任意程式碼**：
- `npx <package>` 會從 npm registry 下載並執行任意套件。
- `npm run <script>` 可執行 `package.json` 中定義的任意 script。
- 命令名稱 allowlist **無法**阻止這類任意程式碼執行。

### 緩解
- 環境變數已去除 secrets（惡意套件無法讀取 `LINE_CHANNEL_SECRET` 等）。
- 工作區隔離（cwd 限制），但 npx 快取為全域。
- timeout 與輸出上限降低災害範圍。
- **未緩解**：惡意套件仍可對外連線（可能外洩工作區檔案內容）。

### 建議
- 對 LINE 入口的 Agent，限制可用工具集（`tools: []` 已停用 native tools，但 opencode runtime 本身仍可執行命令）。
- 考慮在 sandbox/容器內執行 Agent，或對 `npx`/`npm` 加上套件白名單。
- 此風險不限於 LINE，為 Today AI 全域風險。

## 三、localhost 綁定、CORS、Cookie、CSRF

| 項目 | 狀態 | 說明 |
|------|------|------|
| localhost 綁定 | ✅ | `src/server.js` 綁定 `127.0.0.1`，不暴露區網 |
| CORS（dev） | ⚠️ | 開發模式允許所有來源；僅綁定 127.0.0.1，風險受限 |
| CORS（prod） | ✅ | 需要 `ALLOWED_ORIGINS`，禁止 wildcard |
| Cookie | ✅ | HttpOnly、SameSite=Lax、prod 時 Secure、Path=/ |
| CSRF | ✅ | SameSite=Lax 阻擋跨站 POST；LINE 路由不使用 cookie |
| LINE 路由 | ✅ | 不使用 cookie session，改用簽章/X-Connector-Secret |

## 四、Connector 權限

| 端點 | 驗證 | 所有權檢查 |
|------|------|-----------|
| `/api/line/messages/claim` | X-Connector-Secret | connector_id 記錄 |
| `/api/line/messages/:id/complete` | X-Connector-Secret | connector_id 必須相符 |
| `/api/line/messages/:id/fail` | X-Connector-Secret | connector_id 必須相符 |
| `/api/line/messages/:id/renew` | X-Connector-Secret | connector_id 必須相符且 lease 未過期 |
| `/api/line/heartbeat` | X-Connector-Secret | — |
| `/api/line/webhook` | x-line-signature（原始 body） | — |

- Connector 端點**不提供**任意檔案或命令執行 API。
- 公開 Relay（`src/relayApp.js`）只掛載 `/api/line/*`，不暴露本機資源路由。

## 五、公開 Relay 路由隔離（M3-B）

### 驗證結果（`test/apiRelay.test.js`：10/10 通過；`test/apiRoute.test.js`：7/7 通過）

| 檢查項目 | 結果 | 證據 |
|----------|------|------|
| LINE Webhook 路徑由 relayApp 處理 | ✅ | `/api/line/webhook` 無簽章 → 401（非 404） |
| LINE Webhook 無效簽章 → 401 | ✅ | 由 relayApp 驗證，不回退完整 app |
| LINE health 由 relayApp 處理 | ✅ | `GET /api/line/health` → 200，不暴露秘密 |
| 本機檔案系統路由不透過 Relay | ✅ | `/api/filesystem/*` → 404（由 relayApp，非完整 app） |
| 本機命令/測試/聊天/工作區路由不透過 Relay | ✅ | `/api/command/*`、`/api/test/*`、`/api/chat*`、`/api/workspaces` → 404 |
| 本機認證路由不透過 Relay | ✅ | `/api/auth/login` → 404 |
| 未知 `/api/*` 路徑不公開資源 | ✅ | → 404（由 relayApp，非完整 app） |
| URL 編碼的 LINE 路徑不誤導路由 | ✅ | `/api/%6cine/webhook`、`/api/line%2fwebhook` → 404 |
| 缺少原始路徑標頭時 `/api` 不公開資源 | ✅ | → 404（非完整 app） |
| 非 LINE 路徑（即使看似相關）不進入 relayApp | ✅ | `/api/linex/webhook` → 404 |

### 路由分派設計（`api/index.js`）

```
req.url === '/api/line*'  →  require('../src/relayApp')  （公開，僅傳輸/佇列）
req.url === '/api/*' other →  require('../src/app')      （完整 IDE，需 cookie session）
req.url === unknown        →  complete app authMiddleware → 401 未認證

### 路由分派設計（`api/relay.js`，Relay 專用）

```
req.url starts with '/api/line'  →  require('../src/relayApp')  （公開，僅傳輸/佇列）
other '/api/*'                    →  404（不進入完整 IDE app）
```

### 剩餘風險

- Vercel 的 `/api/:path*` rewrite 可能將 `req.url` 改寫為 `/api`；`api/index.js` 會從轉發標頭（`x-matched-path` 等）還原原始路徑。若標頭缺失，`/api` 無路徑後綴會落入完整 app（需 auth，仍安全，但非預期行為）。
- 未來若增加新的非 LINE 路由需公開，需明確在 `api/index.js` 的 `isLine` 檢查中加入，避免意外暴露於完整 app。

### 公開 Relay 獨立入口（M3-D0）

### 驗證結果（`test/apiRelay.test.js`：10/10 通過）

| 檢查項目 | 結果 | 證據 |
|----------|------|------|
| LINE webhook 路徑由 relayApp 處理 | ✅ | `/api/line/webhook` 無簽章 → 401（非 404） |
| LINE webhook 無效簽章 → 401 | ✅ | 由 relayApp 驗證，不回退完整 app |
| LINE health 由 relayApp 處理 | ✅ | `GET /api/line/health` → 200，不暴露秘密 |
| 本機檔案系統路由不透過 Relay | ✅ | `/api/filesystem/*` → 404（由 relayApp，非完整 app） |
| 本機命令/測試/聊天/工作區路由不透過 Relay | ✅ | `/api/command/*`、`/api/test/*`、`/api/chat*`、`/api/workspaces` → 404 |
| 本機認證路由不透過 Relay | ✅ | `/api/auth/login` → 404 |
| 未知 `/api/*` 路徑不公開資源 | ✅ | → 404（由 relayApp，非完整 app） |
| URL 編碼的 LINE 路徑不誤導路由 | ✅ | `/api/%6cine/webhook`、`/api/line%2fwebhook` → 404 |
| 缺少原始路徑標頭時 `/api` 不公開資源 | ✅ | → 404（非完整 app） |
| 非 LINE 路徑（即使看似相關）不進入 relayApp | ✅ | `/api/linex/webhook` → 404 |

### 獨立 Relay 入口（`api/relay.js`）

`api/relay.js` 僅 export `src/relayApp`，絕不載入 `src/app`（完整 IDE app）。部署時可將此檔案作為 Vercel Function 的唯一入口，確保公開 Relay 絕不暴露本機 IDE 資源。

### 路由分派設計（`api/index.js`）

```
req.url === '/api/line*'  →  require('../src/relayApp')  （公開，僅傳輸/佇列）
req.url === '/api/*' other →  require('../src/app')      （完整 IDE，需 cookie session）
req.url === unknown        →  complete app authMiddleware → 401 未認證
```

### 路由分派設計（`api/relay.js`，Relay 專用）

```
req.url starts with '/api/line'  →  require('../src/relayApp')  （公開，僅傳輸/佇列）
other '/api/*'                    →  404（不進入完整 IDE app）
```

### 剩餘風險

- Vercel 的 `/api/:path*` rewrite 可能將 `req.url` 改寫為 `/api`；`api/index.js` 會從轉發標頭（`x-matched-path` 等）還原原始路徑。若標頭缺失，`/api` 無路徑後綴會落入完整 app（需 auth，仍安全，但非預期行為）。
- 未來若增加新的非 LINE 路由需公開，需明確在 `api/index.js` 的 `isLine` 檢查中加入，避免意外暴露於完整 app。
- 若使用獨立 Relay 入口（`api/relay.js`），則完全避免載入完整 IDE app，風險進一步降低。

