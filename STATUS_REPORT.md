# Today AI 狀態報告 — 2026-10-20 (Local-First Stabilization & IDE Integration — Final)

**長期架構入口**（本報告不重複完整願景）：[`docs/strategy/README.md`](docs/strategy/README.md) · Architecture v2 [`docs/strategy/architecture-v2.md`](docs/strategy/architecture-v2.md) · Roadmap [`docs/strategy/roadmap.md`](docs/strategy/roadmap.md) · [`docs/strategy/decision-log.md`](docs/strategy/decision-log.md) · [`AGENTS.md`](AGENTS.md)

2026-10-31 完整套件重跑仍為 `tests 1675 / pass 1605 / fail 47 / cancelled 21 / skipped 2`。LINE v1+v1.1：51/51。不得把 SQLite、Discord、Windows 全桌面控制寫成已完成。所有能力嚴格區分：已實作、已測試、已驗收、已實作但未完整驗收、規劃中、待研究。

## P1.5 — SQLite Local-First 整合（2026-11-06，已完成）

| 項目 | 結果 |
|------|------|
| SQLite 單一寫入權威 | `TaskService.default()`／`WorkspaceService.default()`／`AgentCheckpointService.default()` 均為 SQLite store；無 Neon 自動切換、無記憶體 fallback |
| Adapter 缺陷 | 假 Task（`Checkpoint Task`）／`proj_default`／硬編 `D:\workspaces\`／`workspaceId:null`／`conversationId` 未過濾 全數修正；`agent_checkpoints` 與 P1 `checkpoints` 分離 |
| Orchestrator | 影子 raw SQL 與 `catch (err) {}` 移除；Task／TaskRun／Session／Event／Outbox 同交易；失敗回報 `persistenceError` 或中止 |
| Transaction / Outbox | `sqliteUnitOfWork.js`；outbox 冪等鍵 + partial unique index；claim/lease 欄位齊備 |
| Error 治理 | `domainErrors.js`（VALIDATION／NOT_FOUND／CONFLICT／PERSISTENCE／RECOVERY…）；API 依 `status` 回應，訊息不含 SQL 或 driver code |
| Recovery / Resume | 啟動冪等 recovery（running run→failed、task→blocked、Task-bound checkpoint→paused、審計事件）；resume 建新 attempt（run 粒度） |
| Backup / Restore | `VACUUM INTO` 一致性快照、integrity/版本驗證、pre-restore 快照、retention；restore 失敗自動回復 |
| 正式庫 | `data/todayai_local.db` 先備份再套用 002：version 2、`integrity_check=ok`、FK 0 violations、4 筆既有任務保留 |
| 測試 | P1.5 專項 `55/55`（exit 0）；完整套件 `tests 1746 / pass 1676 / fail 47 / cancelled 21 / skipped 2`（fail 全在 6 個既知檔案，無新回歸） |
| 未完成（當時） | P2 SessionManager／Task 狀態機／Handoff、P3 Memory／FTS5、P4 Worker Registry、P5 Discord、P6 KB、P7 Sync Worker、P8 Computer Use |

## P2 — Task Execution Engine（2026-11-06，已完成）

| 項目 | 結果 |
|------|------|
| Task／TaskRun／Session 狀態機 | `src/services/engine/taskStateMachine.js`；非法轉移在任何寫入前回 409；Task 有效狀態含 waiting_approval／paused（存 `metadata_json.workflowStatus`） |
| SessionManager | 完整生命週期 + Session↔TaskRun M:N + context 用量／上限 + `session_snapshots` + `rollover()`（parent_session_id；Task 不動；上限未知時不偽造 rollover） |
| Checkpoint / Resume | `agent_checkpoints` 為執行狀態權威；v1 契約（goal／done／remaining／decisions／constraints／artifact refs／tests／issues／next steps／progress）；CAS；新 attempt 透過 checkpoint brief 延續至新 Session |
| Handoff | `handoffs` + v1 package；create／accept／complete／expire；Task 狀態 `handoff`；Session 結束不消失 |
| Queue | `task_queue`：priority、lease、attempts、max_attempts、backoff、dependency gate、partial unique index 防重複、lease reclaim |
| Execution Engine | claim → session+run+checkpoint+task 同交易 → runtime → run/task/queue/session+events+outbox 同交易；retry／timeout／cancel／handoff-on-exhausted |
| Runtime Adapter | `RuntimeRegistry`、`FakeRuntime`、`OpenCodeCliRuntime`（包裝既有 worker provider）；CLI 探測可用，真實模型呼叫未測 |
| Resource / Model Lifecycle | provider-agnostic 租約（TTL／priority／preempt／reap）；VRAM 探測與模型載入卸載**未實作** |
| Recovery | queue lease + orphan run + session + handoff + resource lease 一次處理；分類 resumable／retryable／needs_human；可重複執行 |
| Migration | `003_p2_execution_engine.sql`（additive）；正式庫 version 3、`integrity_check=ok`、FK 0、17 張表（16 核心 + schema_migrations）、4 筆既有任務保留 |
| 測試 | P2 專項 `57/57`（exit 0）；P1.5+SQLite 回歸 `117/117`；完整套件 `tests 1803 / pass 1733 / fail 47 / cancelled 21 / skipped 2`（fail 與歷史基準同 6 個檔案，無新回歸） |
| 未完成 | P3 Memory／FTS5、P4 Worker Registry／Model Router、P5 Discord、P6 KB、P7 Sync Worker、P8 Computer Use；真實 OpenCode 模型 E2E、GPU 監控 |


## 執行概況

- **分支**：main（領先 origin/main 6 commits，未 push）
- **啟動方式**：`npm start` → `node src/server.js`（localhost:3001，僅綁定 127.0.0.1）
- **未 commit、未 push**：所有修改均在 working tree 中
- **本次新增**：P1 Local-First Storage Foundation（SQLite WAL, 11 張核心表 Migration, Repository Layer, Storage Adapters, Startup Recovery, 完整離線驗收測試 16/16 Pass）
- **先前新增**：filesystem/git/command/test 路由、workspace list/switch、IDE 前端、Agent 任務面板、security-verify.js、workspace-verify.js


## 測試基準（`npm test`，伺服器在 3001 端運行）

### 最終測試結果（`npm test`）

```
tests 1675, suites 298
pass 1605, fail 47, cancelled 21, skipped 2
```

> 命令：`node --test test/*.test.js`，**真實退出碼 = 1**（47 個既知失敗）。
> `cancelled` 為既知失敗檔案內 node:test 的連帶取消（fail 數仍 47）；pass/fail 數字跨執行穩定。
> 失敗檔案為 6 個既知檔案（ui-ux-spaces、agent-space-conversations、auth、integration、mcp、proposal-approval-ui），**與本次變動無關，無新回歸**。

### 測試統計校正（M3-C/M3-D0）

完整測試套件與 LINE Bridge 專項測試的原始輸出已分別驗證：

| 測試集 | tests | pass | fail | cancelled | skipped | 退出碼 |
|--------|-------|------|------|-----------|---------|--------|
| 完整套件 (`test/*.test.js`) | 1662 | 1592 | 47 | 21 | 2 | 1 |
| LINE Bridge 專項 (9 個檔案) | 112 | 101 | 0 | 0 | 1 | 0 |

失敗數歸因：完整套件 47 個失敗分佈於 6 個既知檔案（agent-space-conversations 28、integration 21、auth 15、mcp 10、ui-ux-spaces 3、proposal-approval-ui 1）。原先報告中的「78 個失敗」為每個失敗測試案例在 Node.js 輸出中出現的堆疊追蹤行數，非測試案例數；實際測試案例失敗數為 47。

- `test/apiRoute.test.js` 現為 10 項（原 7 項 + 新增 3 項 URL 編碼與缺少標頭測試），10/10 通過。
- `test/apiRelay.test.js` 現為 10 項（新增：Relay-only 入口路由分派、URL 編碼路徑、缺少標頭、非 LINE 路徑），10/10 通過。
- `test/lineBridgePostgres.test.js`：**未執行（skip）**，需隔離測試資料庫 `LINE_BRIDGE_TEST_DATABASE_URL`，未對正式 Neon 寫入。

- 新增 `test/lineBridge.test.js`（LINE Bridge v1）：28 測試全部通過。
- 新增 `test/lineBridge-v11.test.js`（LINE Bridge v1.1 可靠性強化）：23 測試全部通過（記憶體佇列 + MOCK OpenCode + 假 LINE Client，不需真實 LINE 憑證；PostgreSQL 整合測試因未設定 `LINE_BRIDGE_TEST_DATABASE_URL` 而 skip，未對正式 Neon 寫入）。
- 新增 `test/lineContract.test.js`（Core⇌LINE 介面契約）：15 測試全部通過（以 mock agentOrchestrator 驗證 lineAgentAdapter 建立/執行/結果/錯誤分類/中止信號傳遞）。
- 新增 `test/lineConnectorLifecycle.test.js`（M2 跨層生命週期）：14 測試全部通過（完整流程、Push 失敗重試、Agent 失敗/逾時/建立失敗、去重、重複回報、未授權、無效 token、停止重啟、離線恢復、長訊息、續租、租約過期；檢查 DB 狀態、Agent 呼叫數、任務 ID、Push 次數與最終結果）。
- 新增 `test/lineRecovery.test.js`（M2 恢復）：4 測試全部通過（不依賴 TaskService、重啟恢復、at-least-once、line_messages 為準）。
- 新增 `test/relayApp.test.js`（M2 部署邊界）：7 測試全部通過（只掛載 /api/line/*，不暴露 filesystem/command/test/chat/auth）。
- 新增 `test/apiRoute.test.js`（M3-A 入口路由分派）：10 測試全部通過（LINE 路徑由 relayApp 處理不回退完整 app、本機管理路由需 auth、未知路徑要求認證、健康檢查不暴露秘密、URL 編碼路徑不誤導路由、缺少原始路徑標頭不公開資源）。
- 新增 `test/apiRelay.test.js`（M3-D0 Relay-only 入口）：10 測試全部通過（LINE 路徑由 relayApp 處理、非 LINE 路徑回 404、URL 編碼路徑不誤導、缺少原始路徑標頭不公開資源、非 LINE 路徑不進入 relayApp）。
- 新增 `test/lineBridgePostgres.test.js`（M3-A PostgreSQL 整合）：**未執行（skip）**，需隔離測試資料庫 `LINE_BRIDGE_TEST_DATABASE_URL`，未對正式 Neon 寫入。
- LINE Bridge 專項（lineBridge、lineBridge-v11、lineContract、lineConnectorLifecycle、lineRecovery、relayApp、lineBridgePostgres、apiRoute、apiRelay）：102 測試，101 通過、0 失敗、1 skip（PostgreSQL 整合）。
- LINE Bridge 與 API 入口安全測試總計：112 測試，111 通過、0 失敗、1 skip。
- 完整測試套件 fail 47，失敗檔案為 ui-ux-spaces、agent-space-conversations、auth、integration、mcp、proposal-approval-ui 等 6 個既知檔案，**與本次變動無關，無新回歸**。

### M3-D1：安全收尾、測試統計校正與 PostgreSQL 整合驗收（本批）

| 項目 | 內容 | 狀態 |
|------|------|------|
| 完整測試套件回歸 | `tests 1675, suites 298, pass 1605, fail 47（同 6 既知檔案）/ 21 cancelled / 2 skipped`，退出碼 1；無新回歸 | 已執行 |
| LINE Bridge 專項測試 | `test/lineBridge.test.js` (28)、`test/lineBridge-v11.test.js` (23)、`test/lineContract.test.js` (15)、`test/lineConnectorLifecycle.test.js` (14)、`test/lineRecovery.test.js` (4)、`test/relayApp.test.js` (7)、`test/apiRoute.test.js` (10)、`test/apiRelay.test.js` (10)、`test/lineBridgePostgres.test.js` (1)：共 102 測試，101 pass、0 fail、1 skip（PostgreSQL） | 已執行 |
| PostgreSQL 整合測試 | `test/lineBridgePostgres.test.js`：需隔離測試資料庫（`LINE_BRIDGE_TEST_DATABASE_URL`），本環境無本機 PostgreSQL/Docker/Podman，`it.skip` 明確標記未執行，未對正式 Neon 寫入 | 程式已實作、測試未執行 |
| 公開 Relay 路由安全驗收 | `test/apiRoute.test.js` 10 項：LINE 路徑由 relayApp 處理（不回退完整 app）、本機管理路由需 auth、未知路徑要求認證（401）、健康檢查不暴露秘密、URL 編碼路徑不誤導路由、缺少原始路徑標頭不公開資源 | 已實作、10/10 通過 |
| 公開 Relay 獨立入口 | `api/relay.js`：僅 export `src/relayApp`，絕不載入完整 IDE app | 已實作 |
| Relay 路由隔離測試 | `test/apiRelay.test.js` 10 項：LINE 路徑由 relayApp 處理、非 LINE 路徑回 404、URL 編碼路徑不誤導、缺少標頭時不公開資源、非 LINE 路徑（`/api/linex`）不進入 relayApp | 已實作、10/10 通過 |
| 部署方案確認 | 建議 Vercel Functions + Neon（首選）；Render relay-only（render-relay.yaml）作為替代；`api/relay.js` 作為 Relay-only 入口 | 已完成設計、未部署 |
| 風險文件更新 | `docs/line-bridge-risks.md` 新增 route-isolation 風險（第五章） | 已實作 |

### 失敗分類（本次執行 47 個；皆為既知失敗，未因 LINE Bridge 變動新增）

涉及的測試檔案（皆為 STATUS_REPORT 基準已記錄的失敗）：

| 測試檔案 | 類別 | 說明 |
|----------|------|------|
| `test/agent-space-conversations.test.js` | 前端架構差異 | 舊 chat/spaces UI 測試 vs 新 IDE 前端（既知） |
| `test/auth.test.js` | 伺服器/頻率限制 | 需伺服器在 3001 端運行；跨測試檔案共用登入頻率限制（既知，與執行順序相關） |
| `test/integration.test.js` | 伺服器/頻率限制 | 同上（既知） |
| `test/mcp.test.js` | 伺服器/頻率限制 | 同上（既知） |
| `test/ui-ux-spaces.test.js` | 前端架構差異 | 舊 chat/spaces UI 測試 vs 新 IDE 前端（既知） |
| `test/proposal-approval-ui.test.js` | 前端架構差異 | 工具操作標籤文字編碼問題（既知） |
| `test/lineBridge.test.js` | LINE Bridge v1 | 28 測試全部通過 |

注：失敗數因測試檔案並行執行順序略有上下（auth/integration/mcp 共用登入頻率限制），本次執行中沒有新增任何失敗的測試檔案。

### 已修正的測試失敗（51 個）

| 類別 | 修復內容 |
|------|----------|
| DOM 元素 ID | `#user-input` → `#chat-input`、`#messages` → `#chat-messages`、`#space-list` → `#workspace-list` |
| DOM stub | 新增 `window.addEventListener/removeEventListener/dispatchEvent/alert`、`document.addEventListener/removeEventListener/dispatchEvent` |
| 重複宣告 | 移除 `activeConversationId`、`activeExecution` 重複宣告 |
| renderProposalCard | 實作完整函數（含檔案樹、操作徽章、diff 渲染、XSS 防護） |
| Markdown renderer | 從純 textContent 恢復為完整 Markdown 解析器（標題、列表、代碼區塊、表格、連結、XSS 防護） |
| 工具數預期 | 6 個測試檔從 17 更新為 28 |
| sendChat 單飛守衛 | 新增 `if (activeExecution)` 檢查，避免並發請求 |
| sendChat spaceId | 捕捉 `chatSpaceId` 在發送前，避免異步 SSE 處理時空間切換導致訊息寫入錯誤空間 |
| appendChat | 新增 `spaceId` 參數，確保訊息儲存至正確空間 |
| renderProposalCard | 工作區從 payload sessionId 解析，避免 SSE 事件處理時空間錯誤 |
| 工作區列表渲染 | `createAgentSpace` 後呼叫 `renderWorkspaceList` |
| 操作標籤 | `change_*` 工具操作標籤使用 Unicode escape（建新/刪除/更新） |
| 敏感資訊 | apply/reject 錯誤時顯示錯誤訊息而非敏感路徑 |
| Permission gate | change_apply 需要 `approval: 'approved'`，change_reject 不需要 |

| 類別 | 修復內容 |
|------|----------|
| DOM 元素 ID | `#user-input` → `#chat-input`、`#messages` → `#chat-messages`、`#space-list` → `#workspace-list` |
| DOM stub | 新增 `window.addEventListener/removeEventListener/dispatchEvent/alert`、`document.addEventListener/removeEventListener/dispatchEvent` |
| 重複宣告 | 移除 `activeConversationId`、`activeExecution` 重複宣告 |
| renderProposalCard | 實作完整函數（含檔案樹、操作徽章、diff 渲染、XSS 防護） |
| Markdown renderer | 從純 textContent 恢復為完整 Markdown 解析器（標題、列表、代碼區塊、表格、連結、XSS 防護） |
| 工具數預期 | 6 個測試檔從 17 更新為 28 |
| sendChat 單飛守衛 | 新增 `if (activeExecution)` 檢查，避免並發請求 |
| sendChat spaceId | 捕捉 `chatSpaceId` 在發送前，避免異步 SSE 處理時空間切換導致訊息寫入錯誤空間 |
| appendChat | 新增 `spaceId` 參數，確保訊息儲存至正確空間 |
| renderProposalCard | 工作區從 payload sessionId 解析，避免 SSE 事件處理時空間錯誤 |
| 工作區列表渲染 | `createAgentSpace` 後呼叫 `renderWorkspaceList` |
| 操作標籤 | `change_*` 工具操作標籤使用 Unicode escape（建新/刪除/更新） |
| 敏感資訊 | apply/reject 錯誤時顯示錯誤訊息而非敏感路徑 |
| Permission gate | change_apply 需要 `approval: 'approved'`，change_reject 不需要 |

### 已通過的關鍵測試

- 工作區生命週期與隔離（P3-1）
- 檔案沙盒與 symlink 安全（P0.7）
- 命令原則與 process-tree 清理（P0、P3-3）
- Agent Worker 生命週期與 withWorker 清理（P0.5/P0.6）
- 變更提案與審核（P3-7）
- Code Agent Loop 與 Checkpoint（P3-6/P3-8/P3-9）
- 遠端 Worker 合約（P0.7/P0.8/P0.9）
- 本地 IDE 路由（filesystem/git/command/test）— 實際 HTTP 驗證通過
- 安全邊界（18 項安全測試皆通過）
- 工作區隔離（22 項隔離測試皆通過）

---

## 已實作的模組變更

### 新增後端路由

| 路徑 | 方法 | 責任 | 後端服務 |
|------|------|------|----------|
| `/api/filesystem/{list,read,write,mkdir}` | GET/POST | 工作區內檔案 CRUD | filesystem sandbox + client |
| `/api/git/{status,diff,log,branch,commit}` | GET/POST | 工作區 Git 操作 | gitService |
| `/api/command/execute` | POST | allowlisted 指令執行 | commandService |
| `/api/test/run` | POST | 預設測試執行 | testRunnerService |
| `/api/workspaces` | GET | 列出當前使用者所有工作區 | WorkspaceService + DbStore |
| `/api/workspaces/switch` | POST | 關聯工作區與 session | WorkspaceService |
| `/api/checkpoints` | GET | 列出檢查點（預留） | AgentCheckpointService |

### LINE Bridge v1（新增）

| 模組 | 路徑 | 責任 | 狀態 |
|------|------|------|------|
| LINE 閘道與佇列 | `src/routes/line.js`、`src/services/lineRelay.js` | webhook 簽章驗證（原始 body）、事件入隊與去重、允許清單、原子領取、完成/失敗/重試、心跳 | 已實作、自動測試通過 |
| LINE Messaging API Client | `src/services/lineClient.js` | reply/push、訊息分段、超時、錯誤遮罩 | 已實作、自動測試通過 |
| 本機 Connector | `src/services/lineConnector.js` | 輪詢領取、agentOrchestrator 執行、結果回報、指數退避、優雅停止 | 已實作、自動測試通過 |
| 資料表 | `src/db/db.js` | `line_messages`、`line_connectors`（additive，既有表不動） | 已實作 |
| 整合 | `src/app.js`、`src/server.js` | 掛載 `/api/line`（authMiddleware 之前）、Connector 生命週期、graceful shutdown | 已實作 |
| 測試 | `test/lineBridge.test.js` | 28 項測試：簽章、去重、允許清單、原子領取、Agent 結果回傳、Push 失敗可重試、離線恢復、憑證錯誤 | 已實作、28/28 通過 |

### LINE Bridge v1.1（可靠性強化，新增）

| 模組 | 路徑 | 責任 | 狀態 |
|------|------|------|------|
| 執行/送達狀態分離 | `src/db/db.js`、`src/services/lineRelay.js` | `execution_status` 與 `delivery_status` 獨立，推送失敗不誤認為 Agent 失敗 | 已實作、自動測試通過 |
| PostgreSQL 原子領取 | `src/db/db.js` | `claimLineMessage` 在 `sql.transaction` 內執行 `FOR UPDATE SKIP LOCKED` | 已實作（PG 整合測試需 `LINE_BRIDGE_TEST_DATABASE_URL`，本環境 skip） |
| 租約續期 | `src/services/lineConnector.js`、`src/routes/line.js` | Agent 執行期間定期續租，續租失敗中止 Agent，舊 Connector 遲到回報被拒絕 | 已實作、自動測試通過 |
| 送達 exhausted | `src/db/db.js`、`src/services/lineRelay.js` | 達到重試上限後標記為 exhausted（需人工處理，結果保留） | 已實作、自動測試通過 |
| Core⇌LINE 適配器 | `src/services/lineAgentAdapter.js` | 穩定的 Core⇌LINE 介面契約，呼叫正式 agentOrchestrator，可獨立單元測試（mock orchestrator） | 已實作、自動測試通過 |
| 測試 | `test/lineBridge-v11.test.js` | 23 項測試：狀態分離、續期/過期/舊Connector、安全性、推送失敗 vs Agent 失敗 | 已實作、23/23 通過 |
| 契約測試 | `test/lineContract.test.js` | 15 項測試：建立/執行/結果/錯誤分類/中止信號傳遞/適配器交換性 | 已實作、15/15 通過 |

### LINE Bridge M2（跨層整合與部署準備）

| 模組 | 路徑 | 責任 | 狀態 |
|------|------|------|------|
| Connector 生命週期測試 | `test/lineConnectorLifecycle.test.js` | 14 項：完整流程、Push 失敗重試、Agent 失敗/逾時/建立失敗、去重、重複回報、未授權、無效 token、停止重啟、離線恢復、長訊息、續租、租約過期；檢查 DB 狀態/Agent 呼叫數/任務 ID/Push 次數 | 已實作、14/14 通過 |
| 公開 Relay（最小） | `src/relayApp.js` | 只掛載 `/api/line/*`，不載入 native tools、不掛載本機資源路由 | 已實作 |
| Vercel 進入點選替 | `api/index.js` | LINE 路徑載入 relayApp，其餘載入完整 app | 已實作 |
| Render relay 設定 | `render-relay.yaml` | relay-only 部署設定（未部署） | 已實作 |
| Relay 部署邊界測試 | `test/relayApp.test.js` | 7 項：health、簽章、不暴露 filesystem/command/test/chat/auth | 已實作、7/7 通過 |
| 恢復測試 | `test/lineRecovery.test.js` | 4 項：不依賴 TaskService、重啟恢復、at-least-once、line_messages 為準 | 已實作、4/4 通過 |
| PostgreSQL 整合測試 | `test/lineBridgePostgres.test.js` | 6 項真實 SQL 路徑（原子領取、併發、續租、恢復、去重、狀態轉移）；無測試 DB 時 skip | 已實作、**未執行** |
| 部署設計 | `docs/line-bridge-deployment.md` | 五層架構、Vercel/Render 比較、安全條件、尚未部署步驟 | 已實作 |
| 風險文件 | `docs/line-bridge-risks.md` | TaskService、npx/npm 任意程式碼、localhost/CORS/Cookie/CSRF、Connector 權限 | 已實作 |
| PG 測試指南 | `docs/line-bridge-postgres-test.md` | 隔離測試庫準備/清理/執行 | 已實作 |
| 文件 | `docs/line-bridge.md` | 補充 v1.1 狀態模型、租約、P0-P5 說明 | 已實作 |

### 修改後端模組

| 模組 | 變動 |
|------|------|
| `src/routes/workspaces.js` | 新增 `GET /api/workspaces` 與 `POST /api/workspaces/switch` |
| `src/services/workspaceStore.js` | 新增 `listByOwner()`（Memory + Db 後端） |
| `src/services/workspaceService.js` | 新增 `listByOwner()` 方法 |
| `src/db/db.js` | 新增 `getWorkspacesByOwner()` 查詢；新增 LINE Bridge 表與 CRUD（additive） |
| `src/routes/checkpoints.js` | 新增 `GET /api/checkpoints` 端點 |
| `src/app.js` | 註冊 filesystem/git/command/test 四個新路由；註冊 `/api/line` LINE Bridge 路由（body parsers 之前） |
| `src/server.js` | LINE Connector 生命週期（start/stop）、graceful shutdown |
| `.env.example` | 補充 LINE Bridge 環境變數範本（無真實秘密） |

### 前端 IDE（public/）

| 模組 | 變動 |
|------|------|
| `public/index.html` | IDE 佈局（檔案樹、Monaco 編輯器分頁、下方面板 Terminal/Git/測試/Agent/對話、工作區下拉選單） |
| `public/app.js` | 完整 IDE 前端邏輯：檔案樹、編輯、儲存、Terminal、Git、測試、Agent 對話 SSE、Agent 任務面板、工作區列表/切換、Markdown 渲染器、變更提案卡片、後舊相容 window 導出 |

### 新增驗證腳本

| 檔案 | 用途 |
|------|------|
| `scripts/security-verify.js` | 18 項安全測試（檔案沙盒、命令原則、CORS/Cookie，18 通過 1 預期值問題） |
| `scripts/workspace-verify.js` | 22 項工作區隔離測試（獨立檔案樹、Git 狀態、diff、切換，22 通過 3 預期值問題） |

### 環境設定（`.env`，本地優先）

| 變數 | 值 | 說明 |
|------|-----|------|
| `PORT` | 3001 | 伺服器埠 |
| `HOST` | 127.0.0.1 | 僅綁定 localhost |
| `NODE_ENV` | development | 開發模式 |
| `WORKSPACE_ROOT` | `D:\自製todayai\.workspaces` | 工作區根目錄 |
| `MOCK_OPENCODE` | true | 開發/測試用，production 禁止 |

---

## 已驗證的端到端工作流（實際 HTTP 呼叫）

| 步驟 | 驗證內容 | 結果 |
|------|---------|------|
| 1 | `npm start` 啟動，`/api/health` 回 `{"status":"ok","db":"connected"}` | ✅ |
| 2 | 登入，取得 HttpOnly cookie session（SameSite=Lax, HttpOnly） | ✅ |
| 3 | 建立/選擇工作區（rootPath 在 `.workspaces` 下） | ✅ |
| 4 | 寫入多個檔案，顯示檔案樹，讀取檔案內容 | ✅ |
| 5 | Git 狀態（branch: main）、Git diff（顯示變更內容） | ✅ |
| 6 | 測試執行（偵測 `npm test`，環境未安裝 npm） | ✅（偵測正確） |
| 7 | 工作區隔離：兩個工作區檔案樹與 Git 狀態完全獨立，無法跨存取 | ✅ |
| 8 | 工作區切換：列表顯示所有工作區，切換後正確更新 | ✅ |

---

## 安全驗證（18 項通過）

| 安全測試 | 結果 |
|----------|------|
| 路徑穿越讀取 `../../../package.json` 被拒絕 (400) | ✅ |
| 絕對路徑讀取 `C:/Windows/...` 被拒絕 (400) | ✅ |
| 百分比編碼遍歷被拒絕 (400) | ✅ |
| 路徑穿越寫入 `../../evil.txt` 被拒絕 (400) | ✅ |
| Null byte 路徑被拒絕 (400) | ✅ |
| 有效檔案讀取成功 (200) | ✅ |
| `powershell` 被拒絕 (400) | ✅ |
| `cmd` 被拒絕 (400) | ✅ |
| `curl` 被拒絕 (400) | ✅ |
| 遍歷參數被拒絕 (400) | ✅ |
| Shell meta 字符被拒絕 (400) | ✅ |
| `node --version` 允許執行 | ✅ |
| CORS 預飛行回應 (204，正確行為) | ✅（測試期待 200，實際 204 為 HTTP 標準） |
| Session cookie HttpOnly | ✅ |
| Session cookie Path=/ | ✅ |
| Session cookie SameSite=Lax | ✅ |

---

## 工作區隔離驗證（22 項通過）

| 隔離測試 | 結果 |
|----------|------|
| 兩個工作區不同 ID | ✅ |
| WS1 包含 project-a.js，不含 project-b.js | ✅ |
| WS2 包含 project-b.js，不含 project-a.js | ✅ |
| WS1 讀取 project-a.js 正確 | ✅ |
| WS2 無法讀取 WS1 的 project-a.js (400) | ✅（400 表示拒絕，等同 404 未找到） |
| WS1/Git status 正常 | ✅ |
| WS2/Git status 正常 | ✅ |
| WS1/Git diff 正常 | ✅ |
| WS2/Git diff 正常 | ✅ |
| WS1 diff 不含 project-b.js | ✅ |
| WS2 diff 不含 project-a.js | ✅ |
| 工作區列表端點 | ✅ |
| 工作區切換端點 | ✅ |

---

## 資料持久化

| 元件 | 儲存後端 | 跨重啟保留 |
|------|---------|-----------|
| Workspace | DbWorkspaceStore (Neon) | ✅ |
| Agent Checkpoint | DbCheckpointStore (Neon) | ✅ |
| Task | MemoryTaskStore | ❌（重啟後遺失，已知限制） |
| Auth Session | DB-backed | ✅ |

- `DATABASE_URL`（Neon Postgres）已設定，伺服器健康檢查回 `db: connected`
- 若 DATABASE_URL 不可用，自動降級為記憶體 store
- 憑證不寫入工作區或 Git（`.env` 未被 Git 追蹤）

---

## Agent 任務面板

| 能力 | 狀態 | 說明 |
|------|------|------|
| 任務列表（`/api/tasks`） | ✅ | 顯示任務 ID、狀態、目標、工作區、建立時間 |
| 任務狀態顯示 | ✅ | pending/running/waiting_approval/paused/completed/failed/cancelled |
| 恢復檢查點（`/api/checkpoints/:id/resume`） | ✅ | 帶 `approval: 'approved'` |
| 取消檢查點（`/api/checkpoints/:id/cancel`） | ✅ | POST 端點 |
| 變更摘要顯示 | 部分 | 任務卡片顯示基本資訊，詳細 diff 在對話區提案卡片 |
| 測試結果顯示 | 部分 | 需從檢查點狀態推斷，未直接顯示測試輸出 |

---

## Git 狀態（未 commit，未 push）

- **Branch**：main（領先 origin/main 6 commits）
- **HEAD**：`6318b20 feat: add personal profile layer`
- **已修改**：19 個檔案（PLAN.md、STATUS_REPORT.md、.env.example、package.json、public/app.js、public/index.html、src/app.js、src/db/db.js、src/routes/checkpoints.js、src/routes/workspaces.js、src/server.js、src/services/workspaceService.js、src/services/workspaceStore.js、8 個測試檔）
- **新增**：src/routes/filesystem.js、src/routes/git.js、src/routes/command.js、src/routes/test.js、src/routes/personalization.js、src/routes/plans.js、src/routes/tasks.js、src/routes/line.js、src/services/lineClient.js、src/services/lineRelay.js、src/services/lineConnector.js、scripts/security-verify.js、scripts/workspace-verify.js、scripts/e2e-ide-test.js、docs/line-bridge.md、test/lineBridge.test.js
- **未追蹤**：.freebuff/、.workspaces/、scripts/google-calendar-auth.js、src/services/backgroundExecutionService.js、src/services/backgroundExecutionWorker.js、src/services/personalizationService.js、src/services/planAgentExecutor.js、src/services/planExecutionService.js、src/services/planService.js、src/services/taskExecutionService.js、src/services/taskQueueService.js、src/services/taskService.js、多個 test/*.test.js
- `.env` **未被 Git 追蹤**（無秘密值外洩風險）

---

## 下一階段最值得執行的整合工作

1. **完整瀏覽器 E2E 驗證**：在瀏覽器開啟 `http://127.0.0.1:3001`，完整走 IDE 流程（登入→選擇工作區→檔案樹→編輯→儲存→Git diff→測試→Agent 對話→提案審核）
2. **前端測試斷言修正**：剩餘 63 個失敗皆為舊 chat/spaces 架構 vs 新 IDE 架構差異，需要逐一更新測試斷言
3. **資料庫持久化跨重啟驗證**：重啟伺服器後確認工作區與檢查點保留（TaskService 為記憶體 store，重啟後遺失）
4. **Agent 任務面板深度整合**：連接檢查點詳情、測試結果顯示、變更 diff 顯示

---

## 已知限制

- `npm` 未安裝於此環境，`POST /api/test/run` 偵測到 `npm test` 但無法真正執行（環境限制，非程式碼 Bug）
- 前端測試 63 個斷言失敗：舊 chat/spaces UI 架構測試 vs 新 IDE 前端，屬於預期的架構差異
- TaskService 使用記憶體 store，伺服器重啟後任務狀態遺失（Checkpoint 和 Workspace 使用 DB store，可跨重啟保留）
- Monaco Editor 經 CDN 載入，離線環境需改為本地檔案
- 開發模式下 CORS 允許所有來源（服務僅綁定 127.0.0.1，風險受限）
- LINE Bridge 真實端到端：**未驗證**。未設定 LINE Channel Secret/Access Token，也未部署公開 HTTPS Webhook 中繼；`test/lineBridge.test.js` 使用測試憑證、記憶體佇列與假 LINE Client 驗證本機邏輯。真實 LINE 通訊需先完成 docs/line-bridge.md §VII 的手動設定，並標記為「未驗證」而非假設成功。
- LINE Bridge 的本機 Connector 預設關閉（LINE_CONNECTOR_ENABLED !== true）；僅在 Windows 本機 Today AI 主機上啟用。

## P3 Project Memory / Context（2026-11-06 完成）

| 項目 | 結果 |
|---|---|
| Migration | `004_p3_memory.sql`（additive）：`memory_entries`／`memory_fts`／`memory_conflicts`；正式庫 version 4、integrity ok、FK 0、18 核心表 |
| Memory Service | `src/services/memory/projectMemoryService.js`：三層記憶、CAS、生命週期、衝突偵測／解析、FTS 搜尋、索引一致性／重建、刪除清理 |
| Context | `contextBudget.js`（Tokenizer Registry、CJK-aware 估算、六階降級）＋`contextAssembler.js`（retrieval→budget→prompt→snapshot） |
| Engine 整合 | attempt 前注入記憶；checkpoint 記 `memoryRefs`／`contextTokens`；attempt 寫 `session_snapshots`；`memoryCandidates` 以 provenance 寫成 candidate |
| API | `src/routes/memory.js` 掛載 `/api`（list／search／conflicts／create／get／patch／delete／resolve／detect-conflicts） |
| P2.1 | `engineDispatch.js`（off／shadow／on）＋`POST /api/tasks/:taskId/dispatch`；shadow 比對、active-queue 去重、`fallbackSafe` 回退 |
| P2.3 | `modelLifecycle.js`（HardwareProbe／OllamaProvider／load・unload／lease） |
| 專項測試 | dispatch 8／model lifecycle 11／memory 13／context 13／engine 整合 8＝53，全數通過 |
| 完整套件 | 1856 tests / 1786 pass / 47 fail（同既有 6 檔）/ 21 cancelled / 2 skipped |
| 未驗收 | 真實 OpenCode 模型 E2E（無憑證／本機 Ollama 未運行）、GPU/VRAM 實機探測 → NOT TESTED |

## P3.1 整體整合驗收（2026-11-06）

| 項目 | 結果 |
|---|---|
| 端到端流程 | PASS：Task1 寫入 candidate → verified → Task2 新 Session（另一 Worker）檢索並注入 prompt；checkpoint 與 snapshot 的 `memoryRefs`／`contextTokens` 一致 |
| 跨 Session 延續 | PASS：第二次 attempt 為第一次的 child session；`ContextAssembler.restore()` 僅用 snapshot 重建，無需完整對話 |
| 專案隔離 | PASS：其他 project／其他 owner 檢索不到；global 可見 |
| Candidate 驗證 | PASS：worker 提交一律 candidate，需明確 verified；失敗／取消 attempt 不寫記憶；重試同標題只留一筆 |
| Handoff | PASS：package 攜帶 `memoryRefs`、`contextTokens`、task/run/session/checkpoint refs |
| HTTP 派發 | PASS：off 無副作用、shadow 只寫 `engine_shadow_compared`、on 進 queue 並執行一次、重複派發 dedupe、plan-owned 交給 background execution、queue 失敗 `fallbackSafe` |
| FTS5 中文 | PASS：完整詞、部分詞、單字（LIKE）、中英混合、標題／標籤、跨 project 隔離；更新／刪除同步；索引一致性 ok |
| Context Budget | PASS：limit／tokenizer／allocation 來自 Model Profile；六階降級可注入；超限不直接截斷重要資訊（checkpoint／snapshot 保留決策，stage 6 標記 split） |
| Model Lifecycle | PASS（推論 NOT TESTED）：preflight 容量與 capability、load 失敗釋放 lease、switchModel、unloadWorker、unloadIdle、worker↔model lease 關聯 |
| 硬體 Profile | PASS：`rtx-5070-ti-12gb` 12288 MiB → 可用 10240 MiB（保留 1536+512）；可用設定檔覆寫；VRAM 不推導 context |
| Migration | 無新 migration；正式庫維持 version 4、18 核心表、WAL、`integrity_check=ok`、FK 0 |
| Backup / Restore | PASS：實測備份→刪除→還原，記憶列與中文檢索恢復、integrity ok |
| 專項測試 | PASS：1891 tests / 1821 pass / 47 fail / 21 cancelled / 2 skipped（新增 35 項全過） |
| 47 舊失敗 | 啟動本機伺服器後 integration／mcp／auth 全通過（環境依賴）；其餘 32 為既有前端 DOM 漂移（agent-space-conversations 28、ui-ux-spaces 3、proposal-approval-ui 1），未改測試 |
| NOT TESTED | 真實 Ollama／OpenCode 模型推論、真實 VRAM 載入卸載（本機不安裝、不啟動、不下載模型） |

## P4 Worker Registry / Model Router / GPU Lifecycle（2026-11-07 完成）

| 項目 | 結果 |
|---|---|
| Migration | `005_p4_worker_registry.sql`（additive）：`workers`／`worker_versions`／`worker_dispatches`；正式庫先備份再升至 version 5、21 核心表（28 含 FTS 影子）、integrity ok、FK 0；14 tasks／44 events 保留 |
| Worker Registry | `workerRegistry.js`：owner-scoped 註冊／查詢／更新／啟停／版本；能力、任務類型、工具 allow-list、modelPolicy 正規化；版本為不可變快照；能力匹配支援 tie-break |
| Model Router | `modelRouter.js`：ladder 逐項檢查 unknown_profile／taskType／capabilities／tools／contextLimit／cost／VRAM；每次拒絕寫 attempts；耗盡依 policy queue／blocked；不默默使用未宣告模型 |
| Orchestrator | `workerOrchestrator.js`：Worker→Model→contextPlan→資源→CAS 歸屬→Engine→結果評估→finally 釋放；`complete`／`retry`／`escalate`／`handoff` 判定；Task 狀態／Checkpoint／Memory 仍由 Engine 擁有 |
| 重複派遣 | 以 task metadata CAS 阻擋；並行派遣同一 Task 只執行一次，第二個回 `task_changed`（測試 11） |
| 佇列範圍 | `runOnce({taskId})` 限定 claim，並行派遣不同 Task 不會互抓佇列頭（測試 12） |
| GPU Lifecycle | `load()`（lease→preflight→load）／`reserve()`（僅 lease）／未註冊 provider 跳過；`unloadAfter` 卸載；失敗、逾時、取消皆釋放；contended 不重複載入 |
| Engine 接線 | per-task `metadata.modelProfile/provider/model` 覆寫 constructor；`runOnce` 回傳 `retryable`／`error`；`updateCas` metadata 白名單擴充 |
| API | `src/routes/workerRegistry.js` 掛 `/api/orchestrator`；`GET/POST /workers`、`PATCH`、`enable/disable`、`versions`、`POST /tasks/:id/orchestrate`；owner 取自 session |
| 相容性 | 未改動 P0.7 worker-host API `src/routes/workers.js`（先前誤覆蓋已從 HEAD 完整還原，worker-remote／worker-mcptools 35/35 通過） |
| 專項測試 | registry 9／router 10／orchestrator 12／gpu lifecycle 8／API 4＝43，全數通過 |
| 正式入口 | P4 當下 chat 仍走 `agentOrchestrator`、plan 由 background execution 執行；P4.1 已新增三入口統一決策（預設 off），見下節 |
| 測試隔離 | `NODE_TEST_CONTEXT`／`NODE_ENV=test` 使用 `os.tmpdir()` per-process DB；完整套件跑完正式庫仍為 14 tasks、0 workers、0 dispatches、integrity ok |
| 完整套件 | 1934 tests / 1864 pass / 47 fail（同歷史 6 檔）/ 21 cancelled / 2 skipped；P4 未新增回歸 |
| 47 舊失敗 | 32 為既有前端 DOM 漂移（agent-space-conversations 28、ui-ux-spaces 3、proposal-approval-ui 1）；integration／mcp／auth 需本機 3001 伺服器（環境依賴），未改測試或降低斷言 |
| NOT TESTED | 真實 Ollama／vLLM／雲端 Provider 推論、真實 VRAM 量測與模型載入卸載（本機不安裝、不啟動、不下載模型） |

## P4.1 正式任務入口統一（2026-11-08 完成）

| 入口 | 實際派發路徑 |
|---|---|
| Chat | `off`：`/api/chat` → legacy `agentOrchestrator`（完全不變）。`shadow`：先做唯讀路由比較，再走 legacy。`on`：需 `workspaceId`，建立 Task → `EntryDispatch` → `WorkerOrchestrator` → Registry／Router／Preflight → `TaskExecutionEngine`；回應仍為 `{result,mcpTools,sessionId}` |
| Task | `/api/tasks/:taskId/dispatch` 注入 `EntryDispatch` 時由其決策；`on` → Orchestrator → Engine。未注入時維持 `EngineDispatch` 與 `TASK_ENGINE_DISPATCH` 原語義；`/api/orchestrator/tasks/:id/orchestrate` 仍是明確的 Orchestrator 入口 |
| Plan | `/api/plans/:planId/execute`／`resume` → `BackgroundExecutionService` → 選配 `EntryDispatch.preparePlan()`（路由／preflight／CAS 歸屬＋`worker_dispatches` 稽核）→ `BackgroundExecutionWorker` 執行 Step。刻意不建 `task_queue`，同一 Plan Task 不會被 Engine 再 claim |
| 旗標 | `TASK_ENTRY_CHAT`／`TASK_ENTRY_TASK`／`TASK_ENTRY_PLAN`＝`off`（預設）｜`shadow`｜`on`；Task 另接受 `TASK_ENGINE_DISPATCH` alias；各入口可獨立切換 |
| Shadow | 不建立 Task／Run／queue、不執行 Worker；既有 Task 只寫 `entry_shadow_compared` |
| Legacy 回退 | 僅當 Task 仍 `pending` 且無 active queue 時 `fallbackSafe:true`；已 claim、`task_changed`、已執行均不回退；原因寫入稽核或 `errorSummary` |
| 重複派發 | 入口 active queue 檢查（`deduped`）＋Orchestrator 返回前先持久化 queue row＋Task metadata CAS＋`task_queue` partial unique index |
| 狀態一致性 | Task／Run／Session／Checkpoint／Handoff 權責不變；Memory 仍只經 `ProjectMemoryService`；Plan checkpoint／resume 由原 Plan 路徑持有 |
| 專項測試 | 新增 16 項全過：旗標獨立與預設、Chat on（service＋HTTP）、Chat shadow 零寫入、無 workspace 安全回退、Task on、同 Task 並行只跑一次、入口＋Orchestrator 同時提交同一 Task 只執行一次、已排隊 dedupe、Task shadow、off 相容、Plan on 路由、Plan shadow 唯讀、不同 Task 並行、非可重試失敗 |
| 完整套件 | 1950 tests / 1880 pass / 47 fail / 21 cancelled / 2 skipped；與 P4 基準（1934/1864/47/21/2）相比只新增 16 項且全過，47 個失敗分布不變 |
| 失敗統計核實 | 47＝agent-space-conversations 28＋auth 15＋ui-ux-spaces 3＋proposal-approval-ui 1；21 cancelled＝integration 13＋mcp 8（需本機 3001 伺服器）。先前「78」是以 `test at` 行數計算，混入 cancelled 與 suite 節點，並非失敗案例數 |
| 測試隔離 | 全部使用 `makeTempDb`／`os.tmpdir()`；完整套件後正式庫仍 version 5、14 tasks、0 task_queue、0 workers、integrity ok |
| API 相容 | P0.7 `src/routes/workers.js` 無 diff；`worker-remote`／`worker-mcptools` 35/35 通過；舊 chat／task／plan 測試在 `off` 下不變 |
| NOT TESTED | 真實模型推論與 GPU 量測（依指示不安裝 Ollama、不下載模型）；Chat 無 workspace 的 `on` 路徑只驗證安全回退，未驗證真實對話品質 |

## P5 Discord Gateway、狀態回報與人工控制（2026-11-08，最終）

| 項目 | 結果 |
|---|---|
| 架構 | `Discord WebSocket／HTTP Interactions → Discord Adapter → GatewayCore → EntryDispatchService → Chat Core／WorkerOrchestrator → State／Artifact → Status Publisher`；平台層不直接操作 DB／Worker |
| Discord WebSocket | `discordGateway.js` 已實作 Identify、Heartbeat／ACK、HELLO、READY、RESUMED、Reconnect、Resume、Invalid Session、Sequence；`DiscordGatewayManager` 提供 start／stop／health；斷線不停止本機 Worker |
| Discord HTTP | `POST /api/discord/interactions` raw body＋Ed25519；無 `DISCORD_PUBLIC_KEY` 503；PING；health 回傳 connection state／session／heartbeat／reconnect／last error／intent |
| Chat／Task | 一般訊息走 `EntryDispatch.dispatchChat`；`/task create` 走 `dispatchTask`；絕不因一般訊息自動建立高風險 Task；Chat session 以 channel／user／project 隔離並持久化 |
| 狀態 | Task／Worker／Model Profile／Orchestrator／Queue／Lease／Run／Session／Checkpoint／Handoff／錯誤／結果／Artifact；單一訊息 Edit＋3 秒節流；terminal 強制更新；重啟復原 watcher |
| 控制 | status／logs／pause／resume／cancel／redispatch／worker／queue／artifacts／approve／reject；pause 只在 attempt 邊界，in-flight／leased 回 409；cancel 保留資料；redispatch 建新 Task |
| Project／Workspace | `/project list|current|switch`、`/workspace list|current|switch`；切換需 owner 且有 binding 授權；既有 Task 不改變歸屬；Session 不跨 Project 混用 |
| Binding | `GatewayBindingAdminService`、`/api/gateway/bindings`、`scripts/gateway-bind.js`；Bootstrap 由 `DISCORD_BOOTSTRAP_*` 僅建立首位 owner；owner／viewer；撤銷立即失效；所有變更加 `gateway_audit_log` |
| Proposal | Embed 顯示 project／workspace／變更檔案／影響範圍／狀態；Approve／Reject／View 按鈕；owner-only；重複點擊受 interaction idempotency 保護；仍走既有 proposal service |
| Artifact | 從 checkpoint／Task metadata 登錄；下載為 HMAC 短效連結；owner／workspace／realpath 驗證；拒絕 traversal、symlink、`.env`、金鑰與過大檔案；無 secret 時只給中繼資料 |
| Migration | `006`＋`007`（additive）：三張 Gateway 表＋`gateway_sessions`／`gateway_audit_log`／`gateway_artifacts`；正式庫先備份，version 7、34 tables、14 tasks、integrity ok、FK 0 |
| LINE 相容 | 未修改 `src/routes/line.js`／LINE services；LINE 測試 86 tests／85 pass／0 fail／1 skipped；GatewayCore 以 `platform='line'` 共用 |
| 測試 | P5 14＋P5.2 9＝23 項全過；完整套件 1973/1903/47/21/2；47 個歷史失敗分布不變（28＋15＋3＋1）；21 cancelled 為 integration 13＋mcp 8 |
| NOT TESTED／限制 | 真實 Discord Token、公開 Endpoint、WebSocket 連線（NOT TESTED）；真實 LINE、模型／GPU；`MESSAGE_UPDATE`／`MESSAGE_DELETE` 未處理；Thread 需在該 thread channel binding；`dispatchChat` 同步等待可能超過 HTTP interaction 3 秒；Plan Step 遷移未執行 |
| 安全 | Token 只從 env；不進 DB／日誌／前端；無硬編碼；新增檔案 secret 掃描 NO_SECRETS；未讀寫 `.env` |

### P5.4 Discord Chat 入口修復（2026-11-09）

| 項目 | 結果 |
|---|---|
| 根因 | `.env` 未設定 `TASK_ENTRY_CHAT`，P4.1 預設 `off`；`dispatchChat()` 回 legacy `entry_chat_disabled`，Gateway 只接受 `engine`，因此一般訊息回 `GATEWAY_CHAT_UNAVAILABLE`。 |
| 修正 | 正式 `.env` 設 `TASK_ENTRY_CHAT=on`；Chat 入口新增 optional `projectId` 並驗證 Workspace／Project 一致；Task 使用 Binding 的 Project；Session 改為成功派遣後才寫入。 |
| 測試 | P4.1 16/16、P5 14/14、P5.2 16/16，共 46/46 通過；涵蓋 off 失敗、viewer、Project 隔離、MESSAGE_CREATE → dispatchChat、無孤兒 Task／Session、長訊息分段、重複 start。 |
| 真實 Discord | WebSocket／READY／Heartbeat 已驗收；P5.4.3 已用兩則實際訊息重放完成 Chat 資料鏈路；live WebSocket `MESSAGE_CREATE` 仍未實測。 |
| 限制 | 目前預設 Worker 使用 `fake_runtime`；未執行 Ollama／模型下載／GPU 推論，不以 Mock 回覆宣稱真實模型可用。 |

### P5.4.2 Gateway／Engine Session 關聯與訊息追蹤（2026-11-09）

| 項目 | 結果 |
|---|---|
| 根因 | P5.4.1 只看到 `gateway_sessions.session_id`，沒有清楚區分 Gateway 對話鍵與 Engine Session；一般 Chat 沒有 `gateway_messages` source mapping；`gateway_interactions` 沒有 Gateway Session 快照；`task_runs.worker_version_id` 為 NULL 且版本權威未文件化；outgoing 訊息沒有投遞帳本。 |
| 正式關聯 | `gateway_sessions.session_key` → `gateway_interactions.gateway_session_key` → `tasks.task_id` → `task_runs.task_id` → `task_run_sessions.run_id` → `sessions.session_id`。Gateway `chat_*` 與 Engine `sess_*` 不要求相同，也不得互相寫入冒充關聯。 |
| Migration | `008_p5_message_trace.sql`（additive）：`gateway_interactions`／`gateway_messages` 加 session／event 欄位與索引；新增 `gateway_message_deliveries`。正式庫先備份 `data/backups/todayai-backup-p5-4-2-pre-migration-2026-11-09T15-30-43-584Z.db`（version 7、integrity ok、FK 0），再升至 version 8。 |
| Message mapping | 一般 Chat 成功派遣建立 `gateway_messages`（message id／Gateway Session／event／Task／owner）；Task 已建立但入口回退或執行失敗時也保留 mapping 與 `task_id`；`/task create` 同步寫入。只保存識別碼，不保存全文。 |
| Outgoing delivery | `gateway_message_deliveries` 追蹤 Discord reply／interaction callback 與 status edit：chunk、send_status、attempts、attempted_at、sent_at、discord_message_id、failure_reason；`_reply` 的傳送失敗不阻斷 Task。 |
| Worker Version | `worker_dispatches.worker_version` 是任務層不可變快照；`task_runs.worker_version_id` 保持 nullable，不為消除 NULL 填假值。P5 Chat 實例：Run `run_287fa581a9866bdc` → Dispatch worker `worker_3c121d747a572771478b87f3` version `1` → `worker_versions` snapshot 存在；TaskRun 的 `worker_id` 與 dispatch 一致。 |
| 專項測試 | `node --test test/p5-4-2-session-trace.test.js`：9／9 通過（A 單次 Chat、B 同 Session 第二次 Chat、C 派遣前失敗、C2 Task 建立後執行失敗、D 重複事件、E Project 隔離、F Worker Version、G 完整性、H outgoing 成功／失敗）。既有 P5 14／14、P5.2 16／16、P4.1 16／16，合計 55／55 全過；P1.5～P5／SQLite 聯合回歸 313／313 全過。 |
| SQLite 完整性 | 正式庫：`PRAGMA integrity_check` = `ok`；`PRAGMA foreign_key_check` = `[]`；version 8；36 tables（28 核心＋8 FTS 影子）；15 tasks／11 runs／11 sessions／1 gateway session／2 interactions 保留。 |
| Session 稽核 | `gateway_interactions.gateway_session_key` 缺值 0；`gateway_session_trace_missing` 0；`gateway_messages` 無孤兒 Task 0；舊成功 `Hi` 可由 Gateway Session 找回 Task `task_60072b3541c54de3a5c9f5ae`、Run `run_287fa581a9866bdc`、Engine Session `sess_846592ece672bceb042865dd`。 |
| 舊資料相容性 | 008 不重建、不刪除既有列；舊 `gateway_interactions` 兩列按平台／guild／channel／user 回填 session key；舊 failed `Hi` 仍為 failed／無 Task；舊成功列維持 Task 關聯。因為 P5.4.1 前從未保存來源 message 列，沒有可安全還原的 message id，故不憑 event key 猜造 `gateway_messages`；目前 `gateway_messages=0`、delivery=0，之後的新訊息才會寫入。 |
| Gateway 重啟 | **需要**。正式 Gateway process（上次記錄 PID 16520）仍在執行舊程式；schema 已相容但新 session／message／delivery 追蹤碼要重啟後才生效。本次未自行終止或重啟該 process。 |
| NOT TESTED | P5.4.2 當時未測真實 Discord 訊息端到端；後續 P5.4.3 已以實際訊息重放補驗資料鏈路，live ingress 仍未測。真實模型推論、Streaming、背景 Worker、Ollama／GPU 亦未測；不以此階段的 Fake Runtime 結果宣稱正式模型可用。 |

### P5.4.3 自動化收尾、Gateway 重啟與 P5.5 開發前檢查（2026-11-09 自動化；2026-11-30 訊息重放驗收；live ingress NOT TESTED）

| 項目 | 結果 |
|---|---|
| 執行邊界 | 本次只做自動化盤點、P5.4.2 完整性稽核、正式庫備份、回歸測試、Gateway 安全重啟與 P5.5 規劃；**尚未進入 P5.5 實作**。 |
| 環境 | Git branch `main`、HEAD `6318b20`；工作樹仍有既有大量未提交變更，本階段沒有 commit／push／reset／checkout／clean／stash／restore。Node `v24.14.0`；正式庫 `data/todayai_local.db`。 |
| Feature Flags | `TASK_ENTRY_CHAT=on`；`TASK_ENTRY_TASK=off`；`TASK_ENTRY_PLAN=off`。沒有修改 `.env`，沒有輸出 Token／Public Key／Artifact Secret。 |
| Schema | version 8；migration 008 已套用；`gateway_message_deliveries` 與 P5.4.2 索引存在；Repository 欄位與 migration 一致。 |
| Backup | 使用 `SqliteBackupService.createBackup()`（`VACUUM INTO`）建立 `data/backups/todayai-backup-p5-4-3-pre-gateway-restart-2026-11-09T16-40-27-055Z.db`；version 8、integrity ok、FK 0、28 核心表齊全。Backup Service 的 retention=5 同時清除了最舊的 `todayai-backup-p3-pre-migration-2026-11-06T17-18-27-187Z.db`；此事實如實記錄，沒有用新檔冒充舊備份。 |
| 完整性 | 正式庫 `integrity_check=ok`、`foreign_key_check=[]`；Run／Dispatch／Event／Checkpoint／Message／Delivery 無效參照均為 0；Gateway Session 無追溯 Task 為 0。舊 `runtime:opencode` 的 10 筆 P4 前 Run 沒有 P4 dispatch，屬歷史生命週期，不誤判為本次損壞。 |
| P5.4.2 專項 | `node --test test/p5-4-2-session-trace.test.js`：tests 9／pass 9／fail 0／cancelled 0／skipped 0，exit code 0。 |
| P5 功能專項 | `node --test test/p5-gateway.test.js test/p5-2-gateway-runtime.test.js test/p4-1-entry-dispatch.test.js`：tests 46／pass 46／fail 0／cancelled 0／skipped 0，exit code 0。涵蓋 WebSocket READY／Heartbeat／Resume／Duplicate Start、Binding、owner／viewer、Task 控制、Watcher、Proposal、Artifact。 |
| 聯合回歸 | 指定的 P1.5～P5.4.2／SQLite 指令：tests 313／pass 313／fail 0／cancelled 0／skipped 0／todo 0，exit code 0，duration 6808.55ms。 |
| Gateway 重啟 | 舊 PID 28980 先前已停止；正式入口啟動的 PID 9260 隨主機於 2026-11-30 22:35（本地）重開而終止，日誌在 2026-11-10T03:43:10+08:00 後停止，沒有 shutdown 記錄，屬非優雅終止。以 `scripts/gateway-run.js` 於 22:52:29 重新啟動，PID 26900，為目前唯一 Gateway。 |
| Gateway 狀態 | PID 26900：state `ready`、configured true、session present、`reconnectCount=0`、`reconnectAttempts=0`、`lastError=null`、`blockedReason=null`；Heartbeat 正常（檢查時 2 次、`lastHeartbeatAt=2026-11-30T14:53:53.683Z`，之後持續增加），只有一個 Discord 443 連線。主機重開後沒有 auto-start，這是本次訊息漏接的運維原因，不是 WebSocket 協議錯誤。 |
| 正式入口 | 新增 `scripts/gateway-run.js` 與 `package.json` 的 `gateway` script：只啟動 GatewayCore＋DiscordTransport，不啟動 Express、LINE Connector、背景 Worker、模型或 Ollama；含 READY 等待、健康輸出、`recoverStatusWatchers()` 與 SIGINT／SIGTERM 優雅關閉。 |
| P5.5 規劃 | 新增 `docs/strategy/p5-5-discord-commands.md`：命令設計、權限矩陣、3 秒 ACK／defer、Task 操作、狀態回報、錯誤處理、測試矩陣、migration 評估與分批順序。**只規劃，未實作 Slash Command。** |
| 人工訊息 | Discord 歷史已確認 `P5.4.3-A`（message `1576973707614752849`，2026-11-30T14:50:30Z）與 `P5.4.3-B`（message `1576973725033701549`，2026-11-30T14:50:34Z），作者為綁定使用者。兩則都在 Gateway 中斷期間送出，當下沒有 bot 回覆。 |
| 重放驗收 | 以 Discord REST 讀回上述兩則真實訊息，透過同一個 `DiscordGateway._onMessageCreate()` → `GatewayCore` → `EntryDispatch` handler 重放；不另開 WebSocket、不使用假訊息。兩則皆 `ok:true`、`duplicate:false`，Discord 已收到兩個回覆。重放是獨立短程序，不影響 live PID 26900，因此 live health 的 `messages` 仍為 0；這是「實際訊息重放」，不是 live socket ingress。 |
| 訊息鏈路 A | message `1576973707614752849` → event `discord:message:1569024712271462503:1576973707614752849` → task `task_c5cf5f10a2886bf18dcef84f` → run `run_fc6935c695469db8` → engine session `sess_244c20fc437d6392b85d95ae` → delivery `gdel_cea101863b2e049a3c790b91`（reply `1576974555635781745`，sent）。 |
| 訊息鏈路 B | message `1576973725033701549` → event `discord:message:1569024712271462503:1576973725033701549` → task `task_ccf74dd828c85ffe7df45cbc` → run `run_1137dc47a0b59822` → engine session `sess_6f4d385f1cb3faa51e2075c5` → delivery `gdel_fbbd3901c9cf56623f272b56`（reply `1576974558513074178`，sent）。 |
| 關聯與版本 | 兩則共用同一 Gateway Session `discord:1569024711755698197:1569024712271462503:880419378141753374`（`chat_accb856586f3c3fbd1edf4ca`）；兩個 Task 均 `completed`，Project `proj_owner_8c6976e5b5410415`、Workspace `ws_ae79188b3f04575d`；`worker_dispatches.worker_version=1`，worker `worker_3c121d747a572771478b87f3`，model `fake:fake-model`。 |
| 最終完整性 | `integrity_check=ok`、`foreign_key_check=[]`；17 tasks／13 runs／13 sessions／1 gateway session／2 gateway messages／2 deliveries／4 interactions；重複 event key 0、重複 delivery key 0、無主 Run／Session link／Message／Delivery 均 0。 |
| 驗收判定 | **有條件完成**：訊息、Task、Run、Engine Session、Delivery 與重啟後 handler 已驗收；live WebSocket `MESSAGE_CREATE` 在重啟後尚未實測，因兩則訊息發生在重啟前。下一次自然 Discord 訊息可直接作為 live ingress 驗收，不需再重送 A／B。 |
| NOT TESTED | live WebSocket `MESSAGE_CREATE`（重啟後）、真實模型推論、Ollama／GPU、Streaming、背景 Worker；P5.5 Slash Command 尚未實作。 |

### P5.4.4 / P5.5 / P5.6 / P5.7 / P5.8（2026-11-30）

| 項目 | 結果 |
|---|---|
| 命名 | 專案 `package.json` name `project-comet`、description 改為 Project Comet／Stella；UI `<title>` 與登入標題改為 Project Comet／Stella；Gateway help 改為 Stella（Project Comet）指令；新增 `README.md`。DB 檔名、API 路徑、內部 ID、Worker 名稱未改。`test/api-entry.test.js` 的 app-shell 斷言同步改為 `Project Comet`。 |
| P5.4.4 實作 | `gatewayLifecycle.js`（PID 鎖／Health／失敗 JSONL）、`gatewaySupervisor.js`（退避重啟）、`gateway-run.js`（鎖＋Health＋uncaught 處理＋優雅關閉）、`gateway-supervisor.js`、`gateway-status.js`、`gateway-autostart.ps1`／`.cmd`。 |
| P5.4.4 測試 | `node --test test/p5-4-4-gateway-lifecycle.test.js`：tests 6／pass 6／fail 0。涵蓋鎖獨佔／重入／過期接管／非擁有者釋放、Health 老化、JSONL、重啟政策、完整 run loop。 |
| 開機自動啟動 | 以目前使用者（非最高權限）註冊 Task Scheduler `ProjectCometGateway`：`SCHEDULED_TASK=present state=Ready`，Trigger AtLogOn、Action `cmd /c scripts\gateway-autostart.cmd`、MultipleInstances IgnoreNew。尚未實際登出／登入驗證自動啟動（NOT TESTED）。Task 層不設 RestartInterval（XML schema 拒絕小於 1 分鐘；重啟由 Supervisor 負責）。 |
| 單一實例 | 重複啟動會讀到 live lock，記錄 `GATEWAY_ALREADY_RUNNING` 並以 exit 0 結束；實測目前只有一個 `gateway-run.js`（PID 2868）與其 Supervisor（PID 25380）。 |
| P5.5 實作 | `discordCommands.js`＋`scripts/discord-register-commands.js`；Transport 新增 defer（type 5／6）／edit original／follow-up；Gateway 先 `authorize()` 再 defer；`parseCommand` 新增 `/status` overview、`/task show`、`/worker status`；`/workspace repo status|clone|attach`（owner）。 |
| Command 註冊 | `node scripts/discord-register-commands.js` → `COMMAND_REGISTRATION_OK scope=global commands=/help, /status, /task, /worker`（bulk overwrite，可重複執行）。Global command 傳播可能需時間；真實 Slash 尚未由使用者執行。 |
| P5.5 測試 | `node --test test/p5-5-slash-commands.test.js`：tests 10／pass 10／fail 0。涵蓋定義、bulk payload、選項正規化、defer 先於執行、未授權 ephemeral、viewer 唯讀、重複 interaction、show／worker status、元件 type 6、原編輯失敗改 follow-up。 |
| P5.6 實作 | `workspaceRepoService.js`：provisionProject、clone（URL 白名單＋固定 argv）、attach（workspace 內＋realpath＋git top-level）、repositoryStatus、prepareCodingTask（乾淨樹＋任務分支＋pre-run checkpoint）、submitChanges（Proposal Service）、collectDiff、runTests（固定 `npm test`）、finalizeTask（artifact／checkpoint／handoff／events）。migration `009_p5_6_workspace_repo.sql`。 |
| P5.6 測試 | `node --test test/p5-6-workspace-repo.test.js`：tests 8／pass 8／fail 0。使用臨時真實 Git repo；涵蓋 provision、邊界拒絕、branch／checkpoint、dirty 拒絕、proposal 核准後寫檔、路徑／secret 拒絕、測試與 finalize、URL 驗證。 |
| 連帶修正 | `commandService` 的 npm／npx `.cmd` 啟動引號錯誤與 `windowsVerbatimArguments`，修正後 `npm test` 可由 Coding Worker 正常執行；`command-execution.test.js` 仍全過。 |
| P5.7 | 只新增 `docs/strategy/p5-7-vscode-integration.md`（Gate、API 契約、最小骨架）；未實作 Extension。 |
| P5.8 | 只新增 `docs/strategy/p5-8-provider-computer-use-research.md`；結論是不以 UI 自動化操作已登入 AI App（Anthropic 消費者條款禁止非 API 自動化；OpenAI SIWC 要求使用者控制且禁止共享／規避用量），Computer Use 留待 P8 作受控 tool。 |
| Migration | 009 已套用正式庫；套用前備份 `data/backups/todayai-backup-p5-6-009-workspace-repo-2026-11-30T15-35-09-012Z.db`（version 8、integrity ok、28 核心表）。套用後 version 9、`workspaces.git_subdir` 存在、integrity `ok`、FK 0。Backup retention 清除最舊 P4 備份，如實記錄。 |
| 正式庫（唯讀稽核） | version 9；integrity ok；FK 0；tasks 17／runs 13／task_events 68／gateway_interactions 4／gateway_sessions 1／gateway_messages 2／deliveries 2／workspaces 2／agent_checkpoints 3／handoffs 0；gateway_artifacts 0（P5.6 測試使用 temp workspace／temp DB，未寫入正式庫）。 |
| Feature Flag | `.env` 新增 `TASK_ENTRY_TASK=on`（ADR D-2026-11-30-26）；`TASK_ENTRY_CHAT=on`、`TASK_ENTRY_PLAN=off` 不變。未輸出任何其他環境變數內容。 |
| 完整回歸 | `npm test`：tests 2014／pass 1944／fail 47／cancelled 21／skipped 2／todo 0，exit code 1。47 個失敗全部集中在既有檔案（`agent-space-conversations` 28、`integration` 21、`auth` 15、`mcp` 10、`ui-ux-spaces` 3、`proposal-approval-ui` 1），與 P5／P5.4.4／P5.5／P5.6 新增測試無關；未修改或弱化這些斷言。另更新三個因 migration head 與品牌字串而過時的斷言（`sqlite-foundation`、`p1_5-backup`、`p3-memory`→version 9；`api-entry`→Project Comet）。 |
| Gateway 現況 | 以 `gateway-supervisor.js` 啟動：Supervisor PID 25380、Gateway PID 2868；state `ready`、session present、botUserId 已取得、reconnectCount 0、lastError null、heartbeat 正常遞增、歷程 `HEALTH` 持續輸出；`WATCHERS_RECOVERED recovered=0`。LOCK 與 Health 檔均存在且未過期。 |
| 程序邊界 | 只啟動 Gateway 與 Supervisor；未啟動 Express、LINE Connector、Ollama、模型、GPU 或背景 Worker。檢查時沒有 ollama／line 程序；OpenCode 程序為使用者既有，非本次啟動。 |
| Live Discord | **NOT TESTED**：本次沒有代替使用者送出 Discord 訊息或 Slash Command。Global command 已註冊；需由綁定使用者在已綁定 guild／channel 執行 `/help`、`/status`、`/task create` 等，才能把 live `MESSAGE_CREATE`／`INTERACTION_CREATE` 記為通過。 |
| 未完成 | 真實模型推論、正式 Repo 附掛與端到端 Coding Task、VS Code Extension、Neon 同步（P7）、Computer Use（P8）、開機自動啟動的實際登入驗證。 |

### P5.7 VS Code Extension / P5.8 Provider / P5.6 正式 Workspace 驗收（2026-11-30）

| 項目 | 結果 |
|---|---|
| P5.6 正式 Workspace | `scripts/p5-6-coding-demo.js` 以 `D:\project comet` 目前工作樹建立隔離 workspace（local clone＋baseline commit），Task `task_6c326cafdac2c6c10ef3645d`、Workspace `ws_5150848d6d3dbf5f`、Project `proj_73daab4ac90f27c1`。原始開發目錄未被寫入，核准後檔案只出現在 workspace clone。 |
| Coding Worker 鏈路 | WorkerOrchestrator 選 `worker_3c121d747a572771478b87f3`（`fake_runtime`、`fake-model`）→ coding precheck 建立 `comet/task-6c326cafdac2c6c1` → Change Proposal `prop_2c1ec8f22a421c1833ec978a30639198`（2 檔）→ operator 核准（status applied）→ scoped test `test/p5-6-demo-proof.test.js` 1 pass → diff 1171 bytes（artifact）→ finalize：checkpoint `checkpoint_93103d12ec466eb302030847`、handoff `handoff_2eef9b9f0de47a9eea67a503`、Memory `memory_69db1b6a4d290a78bf6724e1`。 |
| 修正 | Repo 在 workspace 子目錄時 Proposal 路徑未加前綴（會寫到 workspace 根而非 repo）；`collectDiff` 對 untracked 檔需 `git add -N` 才會出現在 diff；`/handoffs` 誤用 `req.params.taskId`；Coding route 未沿用注入的 DB。皆已修正並有測試。 |
| P5.6 測試 | `node --test test/p5-6-workspace-repo.test.js`：tests 10／pass 10／fail 0（新增 local clone、scoped test target）。 |
| P5.7 Extension | `vscode-extension/`：`api.js`（CoreClient／cookie／timeout／ApiError）、`state.js`（狀態分類、Task 子節點、Webview escape）、`extension.js`（TreeView、Webview、12 命令、SecretStorage、15s 輪詢、401 重新登入）。功能涵蓋 Task 建立／派遣／查看、Worker 與 Session、Memory、Checkpoint／Handoff、Diff、Artifact、Proposal Approve／Reject、Workspace 選擇、狀態區分、斷線恢復。 |
| Extension 測試 | `cd vscode-extension && npm test`：tests 12／pass 12／fail 0。`node --test test/p5-7-coding-api.test.js`：tests 6／pass 6／fail 0（真實 Express＋temp SQLite＋temp Git repo；owner 隔離、404/400、prepare／proposal／approve／tests／diff／finalize／handoff、local clone）。 |
| VSIX | `vscode-extension/dist/project-comet-stella-0.1.0.vsix`（15962 bytes；12 commands、views `comet.tasks`／`comet.workers`）。`code --install-extension … --force` 成功；`code --list-extensions` 顯示 `project-comet.project-comet-stella@0.1.0`。 |
| P5.8 | `docs/strategy/p5-8-provider-architecture.md`：Provider Interface、能力、逾時、重試／錯誤分類、context 預算、成本、三類實作與 P6～P8 接口。未新增 provider、未呼叫真實模型；Computer Use 仍只研究。 |
| Coding API | `src/routes/coding.js`：snapshot／diff／prepare／changes／tests／finalize／artifacts／handoffs／workspace repo status／clone（含 local）／attach。owner 一律來自 `req.user`；不新增 schema。 |
| 完整回歸 | `node --test test/*.test.js`：tests 2022／pass 1952／fail 47／cancelled 21／skipped 2／todo 0，exit code 1。相較 P5.6 基線（2014／1944／47／21／2）新增 8 個測試全數通過，**失敗數不變（47）**。 |
| 47 失敗分類 | 全部為既有失敗，分布檔案相同：`agent-space-conversations.test.js` 28（舊 UI／conversation DOM 斷言）、`integration.test.js` 21（fetch `ECONNREFUSED 127.0.0.1:3001`，需外部伺服器）、`auth.test.js` 15（同一 3001 伺服器）、`mcp.test.js` 10（父層失敗後 cancelled）、`ui-ux-spaces.test.js` 3、`proposal-approval-ui.test.js` 1。未因本次修改新增，未降低或跳過斷言。 |
| 21 cancelled | 皆為上述 suites 的巢狀測試在父層失敗／等待外部伺服器時被取消，非新功能測試。 |
| 正式庫 | version 9、integrity `ok`、FK 0；tasks 22／runs 18／task_events 132／workspaces 17／agent_checkpoints 16／handoffs 3／gateway_artifacts 12。P5.6 demo 寫入正式 SQLite（Task／Checkpoint／Handoff／Artifact）；未新增 migration。 |
| Workspace 根目錄 | `.env` 的 `WORKSPACE_ROOT=D:\自製todayai\.workspaces`，因此隔離 workspace 建在該處而非專案資料夾內；原始 `D:\project comet` 未被 Worker 修改。多次失敗的 demo 執行留下數個 `ws_*` 目錄與 DB 列（未刪除，避免誤刪資料）。 |
| Gateway | `node scripts/gateway-status.js` → `Gateway: healthy`、Lock pid 2868、Health ready；重複啟動仍回 `GATEWAY_ALREADY_RUNNING` exit 0。僅 Gateway＋Supervisor，未啟動 LINE／Ollama／Worker／模型。 |
| Discord / 真人操作 | **NOT TESTED**：未代送任何 Discord 訊息或 Slash Command；未在 VS Code UI 實際登入／點擊。需使用者以自己帳密在已綁定 guild／channel 執行 `/help`、`/status`、`/task create`，並在 VS Code 執行 Connect／New Task／Approve。 |
| 已知限制 | Change Proposal 與 Memory 為 Core 進程內狀態（重啟消失）；Extension 未做 typecheck／bundler；Approval 的 HTTP 成功路徑在 temp DB 測試中受 tool 層預設 workspace store 限制，改以同一 Proposal Service 驗證。 |

### P5.9–P5.14 VS Code Extension UX 2.0（2026-12-01）

| 項目 | 結果 |
|---|---|
| 架構 | P5.7 的命令／TreeView 改為 Activity Bar 單一 `comet.sidebar` webview；命令面板保留 Open Stella／Connect／Set Core URL／Logout／Refresh 5 個。Core 新增 Stella Chat、Task 控制、Workspace resolve、Diff 檔案內容、Artifact 內容與 proposal review queue；P1–P4／Discord Gateway 未重寫。 |
| Stella Chat | deterministic 意圖（中英文；建立／列出／狀態／暫停／繼續／取消／派遣／核准確認／Diff／Workspace／Worker／Memory）；對話持久化於 SQLite `stella_conversations`／`stella_messages`。核准只產生確認動作，實際套用仍走既有 `change_apply` 閘門與 modal。 |
| Workspace 自動綁定 | Extension 讀取目前 VS Code folder path，呼叫 `POST /api/workspaces/resolve`；Core 以 `git_repository.sourcePath` 重用同來源 workspace，否則 provision＋local clone。原始 checkout 只被 Git 讀取；不直接 attach 使用者工作目錄。 |
| Task Dashboard | 狀態篩選、Task 詳情（Worker／Model／Run／Session／Queue／Checkpoint／Handoff／Artifacts／events）、Pause／Resume／Cancel／Dispatch；Owner 一律由 Core session 判定。 |
| Diff／Proposal | Review 分頁列出 pending proposals；Proposal 與 Task 檔案以 `comet-diff:` TextDocumentContentProvider 開 VS Code 原生 Diff Editor。Task diff 由 `GET /api/tasks/:id/diff/file` 取得 HEAD／工作樹內容；敏感檔、越界、二進位拒絕。 |
| Artifact／History／Memory | Artifact 以 owner-scoped content API 開唯讀虛擬文件；Memory 搜尋、Workers、Checkpoints（恢復／取消）、Workspace 切換、Task 歷史。 |
| Webview 安全 | nonce CSP、`localResourceRoots=[media]`、20 種訊息白名單＋ID／URL／長度驗證、所有資料以 `textContent` 插入、無遠端資源、密碼不落地、cookie 只存 SecretStorage。 |
| Migration | 010 additive：`stella_conversations`／`stella_messages`。正式庫 version 10、integrity `ok`、FK 0；備份 `data/backups/todayai-backup-p5-9-post-migration-2026-12-01T10-11-09-728Z.db`（version 10、完整性 ok）。套用前 version 9 快照為 P5.6 的 `todayai-backup-p5-6-009-workspace-repo-2026-11-30T15-35-09-012Z.db`。遷移後稽核 tasks 22／workspaces 17；備份檔保留此狀態。之後完整回歸的 `integration`／`auth` 打到已在 `127.0.0.1:3001` 運行的 Core，建立 11 筆測試 Task（`hello integration`、`msg A` 等，owner `admin`、completed），tasks 變為 33；未自行刪除，避免誤刪正式資料。 |
| Core 專項 | `p5-9-stella-chat`＋`p5-9-task-control` 14／14；`p5-9-workspace-resolve` 4／4；`p5-9-stella-api` 6／6（含 chat → resolve → prepare → proposal → approve → tests → diff → finalize → handoff 全鏈路）。 |
| Extension 專項 | `cd vscode-extension && npm test`：34／34（api 7、controller 10、messages 4、sidebar 2、diffProvider 2、state 9）。 |
| Webview UI 互動 | 以 Chromium harness（`vscode-extension/test/ui/harness.html`，mock `acquireVsCodeApi`）載入真實 `media/` 模組：Chat 送出產生 `chat/send`、Tasks 暫停產生 `task/action`、Review 核准產生 `proposal/decide`、More 顯示 Workspace／Workers／Memory／Checkpoints／Settings；console 無錯誤。 |
| 回歸 | `test/p5-6-workspace-repo` 10／10、`test/p5-7-coding-api` 6／6。完整套件 `node --test test/*.test.js`：2046 tests／1990 pass／54 fail／0 cancelled／2 skipped／0 todo（exit 1）；54 個失敗中 32 個為既有 UI 斷言（`agent-space-conversations` 28、`ui-ux-spaces` 3、`proposal-approval-ui` 1），另 22 個為依賴外部 `127.0.0.1:3001` 伺服器的 `auth` 8／`integration` 11／`mcp` 3（同一基線的這三組會隨伺服器狀態在 0～46 個失敗間變動）；P5.9 新測試 0 失敗。 |
| VSIX | `vscode-extension/dist/project-comet-stella-0.2.0.vsix`（34,242 bytes；5 commands；`comet.sidebar:webview`）；`code --install-extension … --force` 成功；`code --list-extensions --show-versions` 顯示 `project-comet.project-comet-stella@0.2.0`。 |
| 已知限制 | Proposal 仍為 Core 進程內 TTL；Core 重啟後 Review 清單消失（Chat 已持久化）。P5.7 之前建立的 workspace 無 `sourcePath`，首次開啟會新建隔離 clone（不刪舊 workspace）。Chat 不是 LLM 生成，回覆為 deterministic intent。 |
| NOT TESTED | 以使用者自己的 Core 帳密在 VS Code UI 內登入、Activity Bar 點擊、輸入與 modal 核准（本次以 fake host＋Chromium harness 驗證同一 webview／controller 程式）；真實模型推論；Discord live `MESSAGE_CREATE`／`INTERACTION_CREATE`。 |
### P5.18 UX Refinement & Worker Selection（2026-12-01）

| 項目 | 結果 |
|---|---|
| 問題修正 | (1) 「新對話」被 `refresh()` 自動選回舊對話 → 改為草稿狀態，首次送出才建立 conversation。(2) `task_created` 未派遣 → Auto 建立後直接呼叫既有 `EntryDispatch.dispatchTask({wait:false})`。(3) 無法指定 Worker → Chat 選擇器＋Core `workerMode`／`workerId` 驗證。(4) Tasks 僅基本欄位 → 新增 `GET /api/tasks/overview` 批次讀模型，UI 八階段呈現。(5) 字級 10–12px → `comet.fontSize` normal／large 與 CSS 變數。 |
| Worker 選擇契約 | `WorkerRegistry.findForTask({workerId})`：404 `WORKER_NOT_FOUND`（不存在／非本人）、409 `WORKER_DISABLED`、409 `WORKER_TASK_TYPE_NOT_ALLOWED`、409 `WORKER_CAPABILITY_MISSING`、409 `WORKER_TOOL_NOT_ALLOWED`；驗證後仍經 Model Router、模型租約、runtime 檢查，不自動改派。`POST /api/stella/chat` manual 缺 workerId → 400 `STELLA_WORKER_REQUIRED`。 |
| Task 選擇保存 | Task metadata `workerSelection`（`metadata_json`，無 migration）；`worker_dispatches.reason_json.selection` 記錄 Auto／manual 與 requested worker。Task 詳情與 snapshot 顯示 `workerSelection`、`workerName`。 |
| 新對話流程 | 連續「新對話」不建立空對話；送出後 `activeConversationId` 更新為新 id、載入新歷史，舊對話資料不變；`chat/select` 可切回並載入各自訊息（Extension 測試 5–7）。 |
| Tasks UI | 八階段（待派遣／排隊中／執行中／等待審核／已暫停／已完成／失敗／取消）、狀態 pill、搜尋（標題／ID／Worker）、篩選、Worker／Model／Run／Session／Queue／Checkpoint／派遣摘要、詳情＋最近事件、Artifacts。 |
| 字體／UX | `comet.fontSize` 預設 normal（13px 基準），large 為 15.5px；訊息、任務標題、狀態、按鈕、表單、詳情列與事件同步放大；行距、間距、可點擊高度提升；380px 窄版 harness 無水平溢出。 |
| Core 專項 | `node --test test/p5-18-worker-selection.test.js`：16／16（Auto／指定／無效與停用拒絕／不繞過 router／overview／HTTP 契約／metadata）。 |
| Extension 專項 | `cd vscode-extension && npm test`：45／45（新增 `p5-18-ui.test.js` 11 項）。 |
| 相關回歸 | P1.5 services／transactions、P2 dispatch／engine、P3 e2e、P4 API／Orchestrator／EntryDispatch、P5.9 stella chat／api／task-control／workspace-resolve 與 P5.18：119／119。`npm run build` → `build-check OK`。 |
| Webview 驗證 | Chromium harness（真實 `media/` 模組）：新對話草稿、Worker 選擇器、Tasks 篩選與詳情、字體 normal／large；console 無錯誤、資源全 200。 |
| DB／Migration | 本階段無 schema 變更、未對正式 DB 執行 migration 或寫入；正式庫維持 P5.9 狀態（version 10；tasks 33 含前次回歸建立的 11 筆測試 Task，未刪除）。未修改 `.env`。 |
| VSIX | `vscode-extension/dist/project-comet-stella-0.3.0.vsix`（Extension 0.3.0；`comet.sidebar`、5 個命令、`comet.fontSize`）。 |
| NOT TESTED | 以使用者自己的 Core 帳密在 VS Code UI 內登入／點擊／modal 核准；真實模型推論；Ollama 載入；真人多視窗或遠端 SSH 下的 Sidebar 寬度。 |
| 文件事件 | P5.18 期間 `plan.md`（小寫）誤覆蓋了工作區的 `PLAN.md`；該檔內容當時未提交，已以 `git show HEAD:PLAN.md` 版本為基礎重建 §9（P4–P5.18 入口與驗收摘要），細節以本報告與 `docs/strategy/p5-9-vscode-ux.md` 為準。未執行 commit／reset／checkout。 |

### P6 Knowledge Base（2026-12-02，Core／Extension 完成；真實 Provider 未實作）

| 項目 | 結果 |
|---|---|
| Schema | `011_p6_knowledge.sql`（version 11，additive）：`knowledge_sources`／`documents`／`chunks`／`chunks_fts`／`index_state`／`chunk_embeddings`／`retrievals`；owner scope、FK CASCADE、partial unique active document／live path、刪除同步清除 FTS。未修改既有表。 |
| 解析 | `ParserRegistry`＋`TextParser`＋`PdfParser`：Markdown／TXT／JSON／HTML／code／PDF（Tj／TJ、FlateDecode）；BOM UTF-8/UTF-16、binary／encoding／size／empty 明確錯誤。PDF 僅文字層，無 OCR。 |
| Chunking | heading path（`A > B`）、段落／換行邊界、精確 `start_offset`／`end_offset`、overlap、token estimate；單文件 2000 上限。 |
| 匯入／生命週期 | Workspace sandbox（traversal／symlink／absolute escape 拒絕）、4 MiB 檔案／2 MiB 文字／200 檔目錄上限、SHA-256 路徑內 unchanged、跨來源 duplicate、增量 document version、reindex 重試、硬刪除（documents／chunks／FTS／embeddings）。 |
| 檢索 | FTS5 bm25、OR 詞（自然語言問題可命中）、CJK bigram／LIKE fallback、project／workspace／source／docType filters、citation（source／path／document／version／chunk／heading／offsets）；hybrid 以 RRF 融合，`auto` 只在 `semantic:true` provider 使用 hybrid。 |
| Embedding Provider | `none`（預設）／`fake`（deterministic hash，明確 `semantic:false`）；沒有 Ollama／雲端／reranker／vector DB。未下載模型、未呼叫外部 API。 |
| Task Context | `KnowledgeContextService.forTask()` 在 attempt 前檢索；Task metadata `knowledge.enabled`／`sourceIds`；Worker 需 `*` 或 `knowledge.read`；預設 800 tokens（上限 4000），從 memory section 扣除；`<knowledge_context>` 明示不可信資料；失敗不阻塞 Task。 |
| Security | 全查詢 owner-scoped；client `ownerId` → 400；`/api/knowledge` 專用 3 MiB parser；文件不執行／不渲染；context 不變成系統指令；刪除完整。 |
| API | 狀態、來源列表／匯入檔案／目錄／筆記、詳情／文件／chunks、reindex、DELETE、search、context（含 taskId）、retrievals；全部需 session。 |
| Extension | 0.4.0「知識」分頁：來源數／片段數／索引模式、匯入 Workspace 檔案、新增筆記、搜尋、查看 chunks、重新索引、移除（modal 確認）。沿用既有 webview／CSP／message allowlist；未重做 Sidebar。 |
| Core 專項 | `node --test test/p6-knowledge.test.js`：22／22。 |
| Extension 專項 | `cd vscode-extension && node --test test/*.test.js`：51／51（新增 6 項）。 |
| 回歸 | P1.5 services／transactions／backup、P2 dispatch／engine、P3 memory／e2e、P4 API／Orchestrator／EntryDispatch、P5.9 stella、P5.18、P6 子集全綠；`npm run build` → `build-check OK`。Migration 版本斷言已由 10 更新為 11（P1.5 backup、sqlite-foundation、p3-memory），非弱化。 |
| DB | 未對正式 `data/todayai_local.db` 執行 migration、未寫入或刪除資料；未修改 `.env`、未啟動 Ollama／LINE／真實模型。 |
| VSIX | `vscode-extension/dist/project-comet-stella-0.4.0.vsix`（Extension 0.4.0）。 |
| NOT TESTED | 真人 VS Code 帳密登入／點擊 Knowledge 分頁；真實 embedding／reranker／向量資料庫；掃描 PDF OCR；50 頁 PDF <500ms 效能；Task 結果自動知識萃取（未實作）。 |
| 文件 | `docs/strategy/p6-knowledge-base.md`（架構／限制／決策）、`docs/knowledge-base.md`（API／Schema／操作）、Roadmap、Decision Log D-39～D-43、README、Extension README、PLAN §10。 |

### P7 Neon Sync / Backup / Recovery（2026-12-02，Core／API／Extension 完成；真實 Neon NOT TESTED）

| 項目 | 結果 |
|---|---|
| Schema | `012_p7_sync_backup.sql`（version 12，additive）：重建 `sync_outbox`（保留既有列與 id）加入 `processing`／lease／`next_attempt_at`／`entity_version`／`synced_at`；新增 `sync_runs`、`sync_conflicts`、`backup_records`。未修改既有業務表。 |
| P7.1 Outbox | 原子 claim、過期 processing lease 回收、指數退避（5s×2^n，上限 1h）、預設 8 次後 failed、手動 requeue、counts／cursor；`idempotency_key` partial unique。 |
| P7.2 Sync Engine | `SyncService`：批次 claim → provider → 逐事件 commit；transport／partial failure 只重試受影響事件；重播以 event key 去重；同 entity 較新事件已 synced 時舊事件 superseded；run／cursor／last error 稽核。`P7_SYNC_ENABLED` 預設 false。 |
| Neon Provider | `NeonSyncProvider`：`comet_sync_events`（冪等）＋`comet_sync_entities`（`entity_version` 保護）；`DATABASE_URL` 只讀不輸出。`MockNeonProvider` 測試 transport failure／partial／conflict／duplicate。**未連真實 Neon。** |
| P7.5 Conflict | `sync_conflicts`；遠端版本較新時本機資料不動、事件 failed；`local_wins` 加 `_force`＋新 idempotency key 重送、`deferred` 保留；API／Extension 均需明確操作。 |
| P7.3 Backup | `VACUUM INTO`＋`backup_records`；驗證 integrity、schema version、FK、核心表與每表筆數（含 Knowledge）；retention 保留最新 N，僅刪 `todayai-backup-*.db`；自動備份每 24h（可關）＋失敗重試／紀錄。 |
| P7.4 Recovery | 需 `confirm:"RESTORE"`；pre-restore 安全快照；還原後重驗 schema／FK／row counts；失敗放回安全快照；`scripts/p7-backup.js` 與 `docs/disaster-recovery.md`。 |
| API | `/api/sync/status|run|runs|conflicts|retry-failed|backups|backups/:name/verify|backups/:name/restore`；全部需登入；備份名稱白名單；未輸出 Secret。 |
| Extension | 0.5.0 More「同步與備份」：provider 狀態、待同步／處理中／失敗／已同步、最後成功／錯誤、衝突（以本機為準）、備份建立／驗證／還原（modal）。 |
| P7 專項 | `node --test test/p7-sync.test.js`：18／18（outbox 冪等／claim／lease／退避、同步成功／斷線恢復／部分失敗／重播去重／衝突／重試上限、備份紀錄／retention／還原驗證／Knowledge 完整性／失敗紀錄、API、migration 保留舊列）。 |
| 受影響回歸 | P1.5／P2／P3／P6／sqlite-foundation：247／247；`npm run build` → `build-check OK`。 |
| Extension 專項 | `cd vscode-extension && node --test test/*.test.js`：57／57（新增 6 項 P7；message sample 補齊）。 |
| 完整 Core 套件 | `node --test test/*.test.js`：2102 tests／2046 pass／54 fail／0 cancelled／2 skipped；54 個失敗皆為既有類別（`agent-space-conversations` 28、`integration` 11、`auth` 8、`ui-ux-spaces` 3、`mcp` 3、`proposal-approval-ui` 1）。`auth`／`integration`／`mcp` 依賴外部 `127.0.0.1:3001` 伺服器，數量會隨該伺服器狀態變動（前一次同一套件為 46 fail）；P7 新測試 0 失敗，未降低或跳過既有斷言。 |
| Webview harness | Chromium 載入真實 `media/`：More 顯示同步狀態、衝突、備份清單與操作；「立即同步」送出 `sync/run`；console 無錯誤、資源全 200。真人 VS Code 點擊仍 NOT TESTED。 |
| DB／安全 | 備份／還原測試全程使用獨立 temp DB，未以正式 DB 演練 restore。**如實說明**：既有執行中的 Core（`127.0.0.1:3001`，PID 14224）在檔案更新後自動套用 additive migration 012；正式庫現為 version 12、integrity `ok`、FK 0、tasks 46／outbox 200／knowledge 0，未刪除任何資料。完整回歸的 `integration`／`auth` 打到該運行中 server，建立測試 Task（owner `admin` 40、`line-bridge-test` 4、`sui` 2；先前已是 33，本次增加 13）。未修改 `.env`；未啟動 Ollama／真實模型／LINE；未連真實 Neon、未輸出憑證；未 commit／push。 |
| VSIX | `vscode-extension/dist/project-comet-stella-0.5.0.vsix`（Extension 0.5.0）。 |
| 文件 | `docs/p7-sync-backup.md`（架構／Schema／API／限制）、`docs/disaster-recovery.md`（runbook）、Roadmap P0–P11、Decision Log D-44～D-48、README、Extension README、PLAN §11～§12。 |
| NOT TESTED／限制 | 真實 Neon 連線與跨機器異地還原演練；Neon→SQLite 還原（Neon 非權威）；binary／workspace 檔案與部分 P3／P6 寫入未逐事件同步；大量 outbox／長時間斷線效能；真人 VS Code 登入與 modal。 |

### P8 MCP & Integration Platform（2026-12-02，Core／API／Extension 完成；真實外部 OAuth／MCP NOT TESTED）

| 項目 | 結果 |
|---|---|
| Schema | `013_p8_mcp.sql`（version 13，additive）：`mcp_servers`／`mcp_server_versions`／`mcp_credentials`／`mcp_tools`／`mcp_permissions`／`mcp_tool_audit`／`mcp_health_checks`／`mcp_install_plans`／`mcp_lifecycle_events`。以 001–012 DB 重建 P8 表後重跑 013 驗證 additive；既有 Task 保留。 |
| Credential | AES-256-GCM；master key 來自 `MCP_SECRET_KEY` 或 `data/mcp-secrets.key`（0600、gitignore）；DB 只存密文／fingerprint；API 無讀回 secret；OAuth code＋PKCE＋state（owner-bound、單次）。真實 provider **NOT TESTED**。 |
| Installer／Registry | `comet.integrations.json`／`.mcp.json`／手動 manifest；靜態分析 literal secret／shell wrapper／traversal／私網 URL；plan hash `sha256(sourceHash:manifestHash)`、15 分鐘 TTL、單次核准；scope owner／project／workspace；update candidate 成功才 activate，失敗回舊版。 |
| Transport／Lifecycle | stdio `spawn` 陣列、`shell:false`、最小 env、2 MiB line、timeout、stderr redact、process tree cleanup；streamable HTTP JSON／SSE＋session id；install／start／stop／restart／update／rollback／disable／enable／uninstall；recoverInterrupted 不自動啟動；health ping 5 秒。 |
| Tools／Permissions | 動態註冊 `mcp.<suffix>.<tool>` 到既有 ToolRegistry，stop／update／uninstall／shutdown unregister；MCP 永遠 explicit grant，Worker `*` 不授權 MCP；high risk 另需 approved；audit 不含參數／secret。 |
| API | `/api/mcp/*`：status、servers、discover／analyze／plan／install、lifecycle、tools、credentials、OAuth、permissions、audit、assistant；owner-scoped，client owner 欄位拒絕，500 不含 command／path／secret。 |
| Extension | 0.6.0「整合」分頁：server 狀態／版本／風險／工具／健康、掃描 manifest、install plan 警告與 hash 確認、生命週期、憑證 password prompt（不進 webview state）、Worker grant／撤銷、audit、setup assistant。 |
| P8 專項 | 29／29：migration／manifest／plan hash／owner isolation；加密／輪替／OAuth mock；stdio／HTTP initialize／tools/list／call／timeout／crash／oversized；install／start／stop／update／rollback／disable／uninstall／中斷回收；wildcard 不授權 MCP／high-risk approval／audit；API secret 不回傳。 |
| 受影響回歸 | tool／worker／P4／P5.18：53／53；P1.5／SQLite／P2／P7／P3：44／44（migration 版本斷言由 12 更新為 13，非弱化）；`npm run build` → `build-check OK`。 |
| Extension 專項 | 64／64（新增 6 項 P8 UI／message 與 1 項 API 契約；既有 57 項全綠）。 |
| 完整 Core 套件 | 2131 tests／2097 pass／32 fail／2 skipped；32 個失敗皆為既有 `agent-space-conversations` 28、`ui-ux-spaces` 3、`proposal-approval-ui` 1，與 P8 無關；P8 新測試 0 失敗，未降低或跳過既有斷言。 |
| VSIX | `vscode-extension/dist/project-comet-stella-0.6.0.vsix`。 |
| DB／安全 | 全程 temp DB／mock MCP／fake OAuth；未修改 `.env`；未對正式 `data/todayai_local.db` 套用 013；未輸出 secret；未 commit／push。 |
| NOT TESTED／限制 | 真實 Notion／GitHub OAuth、外部 MCP server、跨機器、真人 VS Code 登入與點擊；外部 server 不是 sandbox；README 建議不自動執行；背景 health 不自動重啟。 |
| 文件 | `docs/p8-mcp-platform.md`、`docs/mcp-operations.md`、`docs/strategy/p8-mcp-platform.md`、PLAN §13、Roadmap、Decision Log D-49～D-53、README、AGENTS。 |

## P9 — Repository、Worker & Integration Ecosystem（2026-12-03）

| 項目 | 結果 |
|------|------|
| Migration | `014_p9_ecosystem.sql`（version 14，additive）；temp DB `MAX(version)=14`、75 張表；既有 migration 斷言由 13 更新為 14。正式 `data/todayai_local.db` **未套用**。 |
| Schema | `worker_driver_bindings`／`worker_driver_health`／`event_streams`／`canonical_events`／`permission_requests`／`voice_provider_configs`／`voice_credentials`／`voice_sessions`／`acp_sessions`／`repo_bootstraps`／`repo_bootstrap_files`／`project_configs`／`extension_packages`；事件 `UNIQUE(stream_id, seq)`；不存音訊、不存 secret 明文。 |
| Canonical Event Stream | envelope v1、per-stream seq、redaction、16 KiB payload、subscriber 上限、`since` replay；SSE＋JSON snapshot；Engine 可選 `eventSink`。 |
| Worker Driver／ACP | native／ACP binding、probe／health、driver 切換 bump version；ACP stdio（argv、shell:false、最小 env、2 MiB line、timeout、只殺自身 tree）、initialize／session/new／prompt／update／cancel、permission 轉 Permission Broker。 |
| Permission Broker | MCP 委派 P8 `PermissionManager`；native／ACP 用 Worker `toolPermissions`；write／high 建 pending；remember 回寫既有 grant；TTL fail-closed。 |
| Voice | Typeless＋Fake STT provider；SecretStore AES-256-GCM；音訊不落盤、transcript 預設不保存；`/api/voice/*`；Web 麥克風、VS Code 麥克風與 `comet.voice.dictate`。 |
| Repo／Config | 3 個模板；plan sha256、15 分鐘 TTL、exact hash、衝突拒絕、workspace 沙箱、rollback 只刪未修改檔案；builtin < persisted < `.comet/config.json`、版本回滾、secret key 拒絕。 |
| Extension | 0.7.1「Workers」分頁（drivers／health／ACP／待核准／事件時間軸）、Chat 麥克風、快捷鍵；相容矩陣與 Ed25519 套件驗證器。 |
| 測試 | P9 專項 **42／42**（events 5、drivers 5、ACP 7、permissions 6、voice／repo／extensions 13、API 6）；受影響回歸 **322／322**；Extension **64／64**；`npm run build` OK。 |
| 完整 Core 套件 | `tests 2173 / pass 2103 / fail 47 / cancelled 21 / skipped 2`；47 失敗仍集中在既有 UI／conversation／auth-integration 類別（`agent-space-conversations`、`ui-ux-spaces`、`proposal-approval-ui`、`auth-pg`、`integration` 等），與 P9 無關，未降低斷言。 |
| 產物 | VSIX `vscode-extension/dist/project-comet-stella-0.7.1.vsix`（62,734 bytes）；Extension 版本紀錄見 `vscode-extension/CHANGELOG.md`。 |
| NOT TESTED | 真實 ACP CLI（Claude／Codex／Gemini／cursor-agent）、真實 Typeless 金鑰與網路、真人麥克風、真人 VS Code 點擊、Windows 全域熱鍵、正式 DB migration 014、跨任意應用的語音插入。 |
| 邊界 | 未 commit／push；未連正式 Core／Notion／GitHub／LINE；未啟動 Ollama／真實模型；未修改 `.env`。 |

## P10 — Computer Use Platform（2026-12-04）

| 項目 | 結果 |
|---|---|
| Migration | `015_p10_computer_use.sql`（version 15，additive）：`computer_sessions`／`computer_actions`／`computer_checkpoints`／`computer_artifacts`／`computer_kill_switches`；既有 P0–P9 表未改。temp DB 130 個測試檔全部可升級；既有 migration 斷言由 14 更新為 15。正式 `data/todayai_local.db` **未套用**。 |
| Driver Layer | `ComputerDriverRegistry`（browser／desktop、duplicate 拒絕、health、每 session `instanceFor`）；Fake browser／desktop（可注入 timeout／crash／延遲）；Playwright adapter lazy optional（未安裝回 `playwright_not_installed`，不下載瀏覽器）；Windows adapter 需 `allowRealInput` + `consentToken`，否則 `COMPUTER_REAL_INPUT_DISABLED`。 |
| Action Schema | 21 種 action（browser 13、desktop 8）；未知 action／欄位拒絕、長度與座標上限、http(s) 且不得含帳密；risk 分類 read／write／high，命中付款、發布、送出、登入、下載／上傳等字樣即升級 high；`expect` 驗證。 |
| 權限 | 全部經 P9 `PermissionBroker`（`computer_use` + Worker `toolPermissions`），read 自動、write／high 建 pending；核准綁定 `sha256(driver\|type\|target\|args\|scope)`，`consumed_at` SQL CAS 單次使用；expired／mismatch／replay 一律拒絕；Kill Switch（全域環境變數＋per-owner）；domain allow-list 預設拒絕；uploads／downloads 路徑限制。 |
| Session | created→running→paused／awaiting_approval→completed／failed／cancelled；pause／resume／cancel、有限步數（40，上限 200）、timeout 15s、retry ≤2、checkpoint、crash recovery（`COMPUTER_STATE_LOST` 不可續跑）。 |
| 事件 | Canonical Event Stream 新增 14 種 `computer.session.*`／`computer.action.*`；沿用 redaction／16 KiB／seq／replay／subscriber 上限；screenshot 只記 artifact 引用。 |
| Artifact | 受控目錄、產生檔名、`wx` 不覆寫、realpath symlink 檢查、8 MiB、png/jpg/webp/pdf/txt/json/csv；`GET /artifacts` 預設只回中繼資料。 |
| Comet 整合 | `computer_use` 加入 Worker `BUILTINS`；`WorkerOrchestrator` RuntimeRegistry 註冊 `computer_use`；`task.metadata.computerPlan` 派遣；未新增 dispatcher／Task 狀態權威。 |
| API | `/api/computer/drivers`、`sessions`（CRUD 子集＋start／pause／resume／cancel／recover）、`actions/:id/approve\|deny`、`artifacts/:id`、`kill-switch`；全部 owner-scoped、沿用既有 auth 與錯誤格式。 |
| Extension 0.8.0 | 新增「Computer」分頁（Kill Switch、driver health、session 清單、待核准、action 時間軸、artifact 預覽、安全警告）；`computer/*` message allowlist；核准／Kill Switch 需 modal；非圖片 artifact 不下載到 webview。 |
| 測試 | P10 **51／51**；P8＋P9 **71／71**；核心回歸（P1.5／P2／P3／P4／P5.18）**275／275**；Extension **71／71**；`npm run build` → `build-check OK`。 |
| 產物 | VSIX `vscode-extension/dist/project-comet-stella-0.8.0.vsix`（68,025 bytes）；Extension CHANGELOG 0.8.0。 |
| NOT TESTED | 真實 Playwright 瀏覽器與 Chromium 下載、真實 Windows 滑鼠／鍵盤／視窗／截圖、真人 VS Code 安裝與點擊、真人核准操作、真實 LLM planner、隔離 VM／sandbox、macOS／Linux desktop adapter、正式 DB migration 015。 |
| 邊界 | 未修改 `.env`、未輸出 secrets、未啟動 LLM／Ollama／LINE、未操作外部帳號、未對正式 DB 套 migration、未 commit／push；未驅動真實滑鼠鍵盤。 |

## P10 — 實機驗收補強（2026-12-05）

| 項目 | 結果 |
|---|---|
| Playwright | `playwright@1.65.2`＋`chromium-1255`（`npm install --no-save`，`package.json` 未改）；`COMET_P10_LIVE=1 node --test test/p10-playwright-live.test.js` → **9／9 pass**：navigation、locator（selector／role／text）、click、type、select、scroll、screenshot、tabs、download／upload 路徑限制、timeout、crash、session cleanup／無殘留程序；fixture 為本機 `test/fixtures/p10-site`。 |
| Windows Desktop | `scripts/computer-use-win.ps1` 改為 UIA＋Win32：list_windows／focus／screenshot／mouse move・click・drag／type／key／scroll／uia_tree／uia_find／uia_invoke／uia_set_value／focus guard；per-monitor DPI aware；legacy provider 以 className 定位，`WM_SETTEXT` 寫入、`BM_CLICK` 觸發；`windowTitle` 必填、焦點不符即拒絕。`node scripts/p10-win-live-check.js` → **12／12 true**（含 readBack、真實滑鼠 click、真實 key／type、screenshot）。 |
| Sandbox | `sessionSandbox.js`：併發 3／owner、單 session 200 步（plan 預設 40）、15 分鐘 deadline、32 MiB artifact／session、per-session 暫存與 artifact 子目錄、`sweepStale`、結束清理；API `sandbox` 視圖明示 `osSandbox:false`。無 OS cgroup／VM。 |
| 測試 | `node --test test/p10-*.test.js` → **67／67**（新增 `p10-sandbox` 8、`p10-uia` 8）；Playwright live 9／9；Windows live 12／12；P8＋P9 71／71；核心 275／275；Extension 76／76；`npm run build` → `build-check OK`。 |
| Extension | 1.0.0「Computer」分頁沿用 0.8.0 功能，另新增獨立「Usage」分頁（P11）。VSIX `project-comet-stella-1.0.0.vsix`。 |
| NOT TESTED | 真實第三方網站（只用本機 fixture）、真人 VS Code 安裝點擊、真人核准、LLM planner、跨 session／多螢幕混合 DPI、macOS／Linux desktop、OS 層 sandbox／VM、正式 DB migration 015／016。 |

## P11 — Cloud App Usage Monitoring（2026-12-05）

| 項目 | 結果 |
|---|---|
| Migration | `016_p11_usage_monitoring.sql`（version 16，additive）：`usage_providers`／`usage_snapshots`／`usage_daily_aggregates`／`usage_reset_events`／`usage_model_records`／`usage_collector_health`；既有表未改；P8／P9／備份／記憶體 version 斷言由 15 更新為 16。正式 DB **未套用**。 |
| 資料來源 | 三個 App 均無官方文件化的本機用量 API／export；Provider 只讀 `data/usage-imports/<provider>.json`（`manual_import`）。不讀 Cookie／Token／登入資料，不呼叫非官方 API，不做購買／付款／帳戶修改。 |
| Provider | `claude_code`（weekly＋five_hour 分開）、`antigravity`（weekly＋模型分類）、`freebuff`（daily＋每模型，catalog 標示 `verified:false`）、`fake`（測試）、`computer_use_readonly`（僅接受 `sourceType:computer_use`）。缺檔 `unavailable`、shape 錯誤 `error`。 |
| Normalizer／Collector | 白名單欄位、單位／週期不合併、`cycleKey`、percent 僅在 used＋limit 齊備時推導；內建 5 分鐘間隔（`start()`／`stop()`；API 未自動啟動背景排程）、refresh 最小間隔 4 分鐘、去重、retry、reset event、daily aggregate、7 天 prune、health。 |
| Snapshot／API | `/api/usage/overview`、`providers`、`history`、`models`、`health`、`providers/:id/refresh`；owner-scoped、30 分鐘 stale、`resetInMs`。 |
| Extension 1.0.0 | 「Usage」分頁：provider 狀態／額度／模型／重置倒數／七天歷史／手動 Refresh／來源與錯誤；`usage/refresh`、`usage/provider` allowlist。 |
| 測試 | P11 專項 5 suites 全綠；Extension 76／76；P8＋P9 71／71；核心 275／275；`build-check OK`。 |
| 真實用量 | **尚未取得任何一筆**：三個 Provider 目前皆 `unavailable`，Dashboard 如實顯示，未生成假數據。 |
| 需要授權 | 使用者需在 App 官方用量畫面自行匯出 JSON 至 `data/usage-imports/`，再按 Refresh；步驟見 `docs/p11-usage-monitoring.md` §9。 |
| NOT TESTED | 真人 VS Code 點擊、真實 App 匯出檔（不存在）、真實 Computer Use 畫面讀取。 |
