# Today AI — LINE Bridge v1：雙向文字中繼（本機優先）

> 狀態：已實作本機端與中繼模組，通過自動化測試；**未部署公開 HTTPS 中繼，未與真實 LINE Channel 端到端驗證**。真實 LINE 通訊需見「七、手動設定」完成後方可驗證。
> 長期通訊策略（保留 LINE Adapter、未來以 Discord 為主遠端入口）：[`docs/strategy/today-ai-long-term-plan.md`](strategy/today-ai-long-term-plan.md) §3。

## 一、架構概覽

```
LINE 使用者
   │ 傳送文字
   ▼
LINE Messaging API (webhook)
   │ HTTPS POST x-line-signature
   ▼
┌─────────────────────────────────────────┐
│  中繼服務 / LINE Gateway（本程式碼）      │
│  - /api/line/webhook：簽章驗證、去重、     │
│    快速持久化、回覆「已收到，正在處理」   │
│  - 訊息佇列：Neon Postgres（記憶體備援） │
│  - /api/line/messages/claim 等 Connector  │
│    傳輸端點（X-Connector-Secret 驗證）   │
└─────────────────────────────────────────┘
   │ HTTPS（本機 Connector 主動輪詢）        ▲
   │                                       │ LINE Push Message
   ▼                                       │ 最終結果
┌─────────────────────────────────────────┐
│  本機 Today AI Connector（Windows）        │
│  - 輪詢待處理訊息（指數退避、斷線重連）   │
│  - agentOrchestrator.createTask/runTask   │
│    （既有 Agent 協調，不新增 Agent 系統） │
└─────────────────────────────────────────┘
   │ 本機 Agent 執行（工作區沙盒、命令原則等）
   ▼
結果回傳中繼 → LINE Push Message → 使用者
```

### 模組劃分（未來 Cloudflare 相容性）

| 模組 | 檔案 | 責任 | 未來切換時 |
|------|------|------|----------|
| LINE Gateway / Messaging API 適配器 | `src/routes/line.js`、`src/services/lineRelay.js` | webhook 簽章、佇列寫入、LINE reply/push | 更換中繼服務時可能重寫 |
| Relay transport / 佇列 | `src/services/lineRelay.js` + `line_messages`/`line_connectors` 表 | 訊息持久化、原子領取、狀態機 | 可換成 Cloudflare Queue/KV 等 |
| 本機 Connector | `src/services/lineConnector.js` | 輪詢領取、Agent 呼叫、結果回報 | 傳輸實作可更換，邏輯不變 |
| Today AI Agent 執行適配器 | `src/services/agentOrchestrator.js`、`src/services/opencodeRuntime.js` | 現有 Agent 協調，完全不變 | 無需改動 |

第一版僅實作 HTTP polling transport；Agent 執行邏輯與傳輸完全分離。

## 二、資料流（LINE → 本機 AI → LINE）

1. 使用者在 LINE 傳送文字。
2. LINE 以 `POST /api/line/webhook` 將事件送中繼服務；以 `x-line-signature`（Channel Secret HMAC-SHA256，**原始 body 驗證**）驗證。
3. 只處理 `message.type = text`；檢查 `LINE_ALLOWED_USER_IDS` 白名單（預設拒絕未授權使用者）；以 `webhookEventId` 去重（`UNIQUE` + `ON CONFLICT DO NOTHING`）。
4. 快速持久化為 `line_messages`（status `pending`），儘快以 `replyToken` 回覆「已收到，正在處理」，**立即回 2xx**，不在 webhook 內等待 Agent。
5. 本機 Connector 以 `X-Connector-Secret` 主動 `POST /api/line/messages/claim` 領取；`FOR UPDATE SKIP LOCKED` / 單執行緒關鍵區保證兩個 Connector 不會領到同一項。
6. Connector 呼叫 `agentOrchestrator.createTask` + `runTask`（prompt = 使用者文字，預設工作區 `LINE_BRIDGE_SESSION_ID`，runtime `opencode`）。既有 command policy、檔案沙盒、工作區所有權、權限核准完全不繞過。
7. 完成後 Connector `POST .../complete` 回傳結果；中繼以 **LINE Push Message**（不依賴已過期的 replyToken）推送給 `line_user_id`。
8. Push 失敗時列為 `failed` 並 `retry_count + 1`，保留 `result_text`；Connector 再次領取時僅重試推送，不重執 Agent。
9. Connector 離線時訊息停留於佇列；恢復連線後繼續領取；心跳寫入 `line_connectors`。

## 三、新增資料表（additive，既有表不動）

### line_messages

| 欄位 | 類型 | 說明 |
|------|------|------|
| id | TEXT PK | 訊息 ID (`lm_<hex>`) |
| webhook_event_id | TEXT UNIQUE NOT NULL | LINE webhook 事件 ID，去重用 |
| direction | TEXT CHECK ('in'\|'out') | 預設 'in' |
| message_type | TEXT | 'text' |
| line_user_id | TEXT NOT NULL | LINE 使用者 ID（白名單核驗後才寫入） |
| content | TEXT NOT NULL | 使用者原始文字 |
| reply_token | TEXT | 短效 replyToken，僅用於即時 ack |
| reply_text | TEXT | 已發出的 ack 內容 |
| status | TEXT CHECK (...) | 向下相容，與 execution_status 同步 |
| execution_status | TEXT CHECK ('pending','processing','completed','failed') | P0: Agent 執行狀態（pending=尚未執行, processing=執行中, completed=已產出結果, failed=Agent 執行失敗） |
| delivery_status | TEXT CHECK ('pending','sent','failed','exhausted') | P0: LINE 送達狀態（pending=待傳送, sent=已送達, failed=傳送失敗可重試, exhausted=達到重試上限需人工處理） |
| result_text | TEXT | Agent 最終結果（推送成功後保留，推送失敗時不遺失） |
| error_summary | TEXT | 安全錯誤摘要（無堆疊、無秘密） |
| created_at | TIMESTAMPTZ | 建立時間 |
| started_at | TIMESTAMPTZ | 開始處理時間 |
| finished_at | TIMESTAMPTZ | 完成/失敗時間 |
| retry_count | INT DEFAULT 0 | 重試次數（上限 3，僅計算送達重試） |
| connector_id | TEXT | 領取/負責送達的 Connector ID（送達 terminal 前保留） |
| claimed_at | TIMESTAMPTZ | 領取時間 |
| lease_expires_at | TIMESTAMPTZ | 領取租約到期，逾期可被其他 Connector 領取 |

索引：`status`、`execution_status`、`delivery_status`、`webhook_event_id`、`line_user_id`。

#### 狀態轉換圖（執行 vs 送達）

```
Webhook 入隊
  execution_status=pending, delivery_status=pending
        │ 領取 (claim)
        ▼
  execution_status=processing, delivery_status=pending  (lease 設定)
        │ Agent 執行成功
        ▼
  execution_status=completed, delivery_status=pending  (result_text 已產出)
        │ LINE Push 成功
        ▼
  execution_status=completed, delivery_status=sent     (任務結束)
        │ LINE Push 失敗 (retry_count < 3)
        ▼
  execution_status=completed, delivery_status=failed   (可重新領取，僅重試推送)
        │ 達到重試上限 (retry_count >= 3)
        ▼
  execution_status=completed, delivery_status=exhausted (需人工處理)
        │ Agent 執行失敗
        ▼
  execution_status=failed,  delivery_status=failed     (錯誤摘要，與送達失敗分類不同)
```

> `exhausted` 表示 LINE 推送已達重試上限，結果仍保留於 `result_text`，需人工介入（例如檢查 LINE API 狀態或手動觸發重送）。

### P0: 為什麼拆分執行與送達狀態

舊版單一 `status` 欄位會讓 LINE Push 失敗被誤認為 Agent 執行失敗。拆分後：
- **Push 失敗不誤認為 Agent 失敗**：`execution_status` 保持 `completed`，僅 `delivery_status` 變 `failed`。
- **結果不遺失**：`result_text` 在推送失敗後仍保留，重試時不重跑 Agent。
- **Agent 失敗與送達失敗分類不同**：`execution_status=failed` vs `delivery_status=failed`，錯誤摘要也不同。

### line_connectors

| 欄位 | 說明 |
|------|------|
| id | TEXT PK（Connector ID） |
| status | 'online'\|'offline' |
| last_seen_at | 最後心跳 |
| updated_at | 更新時間 |

## 四、API 契約

全部以 JSON 回應。基路徑 `/api/line`（與本機 Express 同進程；公開部署時為 HTTPS 中繼）。

### POST /api/line/webhook
- Body：**raw JSON**（勿預先解析），驗證 `x-line-signature`。
- 權限：LINE Channel Secret；不使用 cookie session。
- 行程：解析事件 → 只處理 `message/text` → 允許清單 → 去重 → 寫入 `pending` → 以 `replyToken` 回覆 ack → `200 {ok:true}`。
- 錯誤：簽章錯誤 `401`；無效 body `400`；未設定 Channel Secret `500`（fail closed）。

### GET /api/line/webhook
- LINE Webhook URL 註冊/連線檢查用正常回應：`200 {ok:true,...}`。

### POST /api/line/messages/claim
- 權限：`X-Connector-Secret: ${LINE_CONNECTOR_SECRET}`；否則 `401`。
- Body `{connectorId}` → 傳回待處理訊息或 `204`（無待處理）。

### POST /api/line/messages/:id/complete
- 權限同上。Body `{connectorId, resultText?}`。
- 結果推送 LINE Push；推送失敗則回退 `failed` + 可重試，結果不遺失。

### POST /api/line/messages/:id/fail
- 權限同上。Body `{connectorId, errorSummary}`。

### POST /api/line/heartbeat
- 權限同上。更新 Connector 線上狀態（best-effort）。

### GET /api/line/status、GET /api/line/health
- 中繼與 Connector 線上／離線狀態，公開讀取。

## 五、設定（`.env.example`）

金鑰僅放環境變數，絕不寫入 repo / `.env` 不受 Git 追蹤：

| 變數 | 必填 | 說明 |
|------|------|------|
| `LINE_CHANNEL_SECRET` | 是（中繼） | LINE Messaging API Channel Secret |
| `LINE_CHANNEL_ACCESS_TOKEN` | 是（中繼） | LINE Messaging API Channel Access Token |
| `LINE_CONNECTOR_SECRET` | 是（本機 Connector） | 高熵共享秘密，建議 `crypto.randomBytes(32).toString('hex')` |
| `LINE_ALLOWED_USER_IDS` | 是 | 允許的 LINE 使用者 ID，逗號分隔；空白＝拒絕全部 |
| `LINE_CONNECTOR_ENABLED` | 否 | `true` 啟用本機 Connector（僅本機主機） |
| `LINE_CONNECTOR_ID` | 否 | Connector 識別，預設自動產生 |
| `LINE_BRIDGE_SESSION_ID` | 否 | 預設工作區 session（預設 `line-bridge`） |
| `LINE_BRIDGE_OWNER` | 否 | 預設工作區 owner（預設 `line-bridge`） |
| `LINE_CONNECTOR_POLL_MS` | 否 | 輪詢間隔，預設 5000 |
| `LINE_LEASE_MS` | 否 | 領取租約，預設 60000 |
| `LINE_RELAY_URL` | 否 | 中繼服務 base URL，預設 `http://127.0.0.1:3001` |
| `LINE_REQUEST_TIMEOUT_MS` | 否 | LINE API 超時，預設 15000 |

## 六、安全與權限

- LINE `userId` 必須在 `LINE_ALLOWED_USER_IDS` 白名單；預設拒絕，不只依賴 LINE 好友關係。
- Channel Secret / Access Token / Connector Secret 僅存在環境變數或部署密鑰；日誌與錯誤訊息不包含 secrets（`lineClient.maskError`）。
- Webhook 驗證使用原始 request body；Connector 端點僅限 claim/complete/fail/heartbeat，不提供任意檔案或命令執行 API。
- LINE 不直接存取本機 `127.0.0.1:3001`；本機 Connector 以 HTTPS（公開部署時）主動輪詢中繼。
- 訊息長度上限 2000 字元/則，單次推送最多 5 則，超長自動分段並標示截斷；內部堆疊、環境變數不傳送到 LINE。
- 速率限制：建議於中繼前端（WAF/Reverse Proxy）對 webhook 做速率限制；本程式碼僅做本文長度與 body 大小上限（1 MB）。

## 七、手動設定（使用者需完成）

1. LINE Developers Console 建立 **LINE Official Account** 與 **Messaging API Channel**。
2. 取得 `Channel Secret` 與 `Channel Access Token`（長期 token），填入環境變數。
3. 設定 Webhook URL：公開可達的 HTTPS 端點，路徑 `/api/line/webhook`（未來可換 Cloudflare Worker/Tunnel，Today AI 核心不變）。
4. 產生 `LINE_CONNECTOR_SECRET` 高熵秘密；本機 Connector 與中繼服務皆需設定相同值。
5. 確認欲授權的 LINE `userId`，填入 `LINE_ALLOWED_USER_IDS`（逗號分隔）。
6. 本機 Windows 主機設定 `LINE_CONNECTOR_ENABLED=true`，`WORKSPACE_ROOT` 等既有變數。
7. 執行 `npm start`（或以 service 方式常駐）；Connector 會在伺服器啟動後自動輪詢。
8. 於 LINE 將使用者加為好友後傳送文字，即可收到「已收到，正在處理」與最終結果。

## 八、測試與驗證等級

| 項目 | 狀態 |
|------|------|
| 簽章驗證（合法／無效） | ✅ 自動化測試通過 |
| Webhook 快速 2xx + 去重 | ✅ 自動化測試通過 |
| 允許清單 / 未授權使用者 | ✅ 自動化測試通過 |
| Connector 原子領取（兩 Connector 不重複） | ✅ 自動化測試通過 |
| Agent 執行 → 結果回傳 | ✅ 自動化測試通過（MOCK_OPENCODE） |
| LINE Push 失敗 → 可重試不遺失 | ✅ 自動化 測試通過（mock LINE client） |
| 離線恢復後繼續處理佇列 | ✅ 自動化測試通過 |
| Connector 憑證錯誤 / 逾時 / 網路中斷 | ✅ 自動化測試通過 |
| 既有 workspace / command policy 不繞過 | ✅ 使用既有 agentOrchestrator（未修改） |
| 真實 LINE 端到端 | ❌ 未驗證（無 Channel 憑證、無公開 HTTPS 部署） |

## 九、LINE Bridge v1.1：可靠性強化

### P0: 執行與送達狀態分離

`line_messages` 新增 `execution_status` 與 `delivery_status` 兩欄，分別追蹤 Agent 執行與 LINE 送達。推送失敗不誤認為 Agent 失敗，結果保留，重送不重跑 Agent。

### P1: PostgreSQL 原子領取

`claimLineMessage` 在 `sql.transaction` 內執行 `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED)`，確保併發領取不會取得同一列。完成/失敗回報會驗證 `connector_id` 與租約所有權，舊 Connector 不得覆蓋新結果。

> PostgreSQL 整合測試需設定 `LINE_BRIDGE_TEST_DATABASE_URL` 才會執行；本環境未設定，故標記為 skip，未對正式 Neon 寫入。

### P2: 租約續期與過期防護

Connector 在 Agent 執行期間定期續租（預設每 20 秒，租約期限的一半）。續租失敗表示租約已過期或被其他 Connector 接管，Connector 會中止 Agent 並不再回報結果。舊 Connector 遲到回報會因 `connector_id` 不符而被拒絕（404）。

### P3: 安全稽查

- Webhook 簽章驗證使用 **原始 request body**，`crypto.timingSafeEqual` 比對。
- `LINE_ALLOWED_USER_IDS` 空白時預設拒絕所有人。
- 所有 Connector 端點（claim/complete/fail/renew/heartbeat）皆需 `X-Connector-Secret`。
- 錯誤日誌透過 `lineClient.maskError` 截斷，不洩漏秘密或完整錯誤內容。
- `/api/line/health` 與 `/api/line/status` 不暴露使用者訊息、秘密或內部堆疊。

## 十、未來切換 Cloudflare 的預期改動

僅更換「中繼服務 / 傳輸」層：

1. 將 `src/routes/line.js` 的 webhook 遷移至 Cloudflare Worker（或保留現有 HTTP 中繼）。
2. 將佇列寫入改為 Cloudflare Queue / KV / Neon（皆可透過相同 `lineRelay` 存取介面）。
3. 本機 Connector 的 `LINE_RELAY_URL` 指向新中繼 HTTPS 端點，`X-Connector-Secret` 不變。
4. `src/services/agentOrchestrator.js`、`src/agent/*`、`src/services/workspace*`、`src/services/commandPolicy*` **完全不改動**。
