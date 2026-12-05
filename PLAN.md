# 產品命名決策 (2026-09-23)

- **Today AI**：系統／平台正式名稱（維持不變，不更動 UI／Repo／Domain／package）
- **Stella**：未來語音互動時使用者對 Agent 的稱呼（非產品更名，靈感：星街彗星《Stellar Stellar》）
- 定位：`Today AI (平台) └─ Stella (Agent) ─┬─ Orchestrator／Memory／Scheduler／Coding Agent／Gmail／Calendar／未來 Tools`
- 現階段僅作決策備忘，不實作語音；未來架構須保留此區分。

---

# Today AI P0.9 報告 (2026-09-12, Remote stream 打通)

> `/api/chat/stream` 經同一 `useRemoteWorker()` 切遠端分支：
> Worker 端新增 `POST /workers/:id/execute/stream`（`upstream`／`done`／`error`
> SSE），`RemoteWorkerClient.executeStream()`（超時／Abort／畸形跳過／狀態映射），
> Today AI 以既有 `normalizeServerEvent` 轉換——瀏覽器事件與本機逐字相同，
> workerId／URL／secret 零外洩。修了一個真缺陷：`req.on('close')` 會在
> request body 收完即觸發，不能當 disconnect 訊號，兩條 SSE route 一律改用
> `res.on('close') ＋ !writableEnded`。另加 `WORKER_REQUEST_TIMEOUT_MS`。
> Docker／Linux 真機／Cloud／手機 E2E 在本機皆不可用，一律 SKIPPED。
> 測試：166/166（fresh server 連跑兩次穩定）。未 commit，未 push。

# 以下為上一輪報告（P0.8）

# Today AI P0.8 報告 (2026-09-12, Deployment Readiness 稽核)

> 半配置遠端 Worker（僅 `WORKER_URL` 或僅 `WORKER_SHARED_SECRET`）在
> production 直接啟動失敗（dev 警告＋本機 fallback）；`.env.example`
> `WORKSPACE_ROOT` 重複定義已合併；環境變數稽核表見
> `docs/cloud-architecture.md`（REQUIRED／OPTIONAL／DEVELOPMENT ONLY）。
> Docker／Linux 真機／雲端部署在本機皆不可用：build、smoke、Linux 整合、
> Cloud E2E、手機 E2E 全部誠實 SKIPPED，無 fake pass。
> 測試：154/154（fresh server 連跑兩次穩定）。未 push。

# 以下為上一輪報告（P0.7）

# Today AI P0.7 報告 (2026-09-12, Remote Worker 合約＋部署基礎)

> `/api/chat` 已經 `executePrompt()` 改走 Worker provider（本機 `withWorker`；
> `WORKER_URL`＋`WORKER_SHARED_SECRET` 同時存在才改走遠端；stream 維持本機）。
> 新增：`workerProvider.js`、`remoteWorker.js`、`routes/workers.js`、
> `workerServer.js` 獨立 entry、`validateWorkerEnv.js`、`scripts/`（CI 修補
> live-server 啟動）、`test/worker-remote.test.js`（13）、
> `test/integration-cloud-worker.test.js`（opt-in E2E 合約）。
> `MAX_WORKERS` 已強制執行；`MAX_WORKSPACE_SIZE_MB` 誠實標示未強制。
> Docker／Linux 真機在本機不可用：build／smoke／CI 執行皆為 SKIPPED（已明示，
> 無 fake pass）；`worker-smoke.sh` 僅通過 `bash -n` 語法檢查。
> 測試：150/150（fresh server 連跑兩次穩定）。未 push。

# 以下為上一輪報告（P0-1 ~ P0-9）

# Today AI 雲端平台化報告 (2026-09-12, P0-1 ~ P0-9)

> 上一輪「Render/Linux production ready」的說法**已撤回**：經查 `render.yaml`
> 的 `startCommand` 只有 `npm start`，production 根本沒有 OpenCode Server
> process，`OPENCODE_SERVER_URL=http://localhost:4096` 是錯誤假設。本輪把
> 架構改成「Today AI API → 外部 Agent Worker / OpenCode Server」，並讓所有
> 缺 runtime 的情況明確失敗（503），不再假裝成功。詳見 `docs/cloud-architecture.md`。

## 本輪完成

- **P0-1 Runtime 三態**：`getRuntimeMode()` → `mock/local-cli/remote-server/
  unavailable`；production `MOCK_OPENCODE=true` 直接啟動失敗；
  production 無 runtime 時 `run()`/`runStream()` 丟 `RUNTIME_UNAVAILABLE`
 （chat/stream 明確回 503）。未把 binary 硬塞進 package.json。
- **P0-2 Workspace**：`src/services/workspace.js`（`WORKSPACE_ROOT` 驅動，
  ID 驗證＋traversal 保護，零硬編碼路徑）。
- **P0-3 Session**：`agent_sessions` migration（`created/running/completed/
  failed/cancelled`，owner 暫用登入 username）；`chat_logs` 零更動。
- **P0-4 OpenCodeClient**：`health/createSession/sendPrompt/subscribeEvents/
  abortSession`；CLI transport 完整（含 `--format json` 真實事件）；
  server transport 僅 `health()`，其餘明確 `NOT_IMPLEMENTED`（官方 endpoint
  未確認，不假造）。
- **P0-5 Streaming**：`POST /api/chat/stream`（SSE，Cookie Auth，
  `POST /api/chat` 保留）；adapter 正規化（raw 不暴露）；完成才寫一次
  history；disconnect 觸發 Abort 清理。前端增量顯示＋legacy fallback。
  注意：`--format json` 的 text 是 per-step 整塊，非 token 級。
- **P0-6 Git**：`src/services/git.js`（execFile＋參數陣列，URL／ref 驗證，
  workspace-scoped，traversal 保護）。未接 OAuth。
- **P0-7 Deploy**：`render.yaml` 移除 `localhost:4096` 假設，新增
  `WORKSPACE_ROOT`／`OPENCODE_SERVER_*`／`AUTH_*`／`ALLOWED_ORIGINS`
  （secret 類 `sync:false`）；`.env.example` 重寫 runtime 說明；
  `validateEnv` production 必填加 `WORKSPACE_ROOT`，MOCK 在 production
  直接 exit(1)。
- **P0-8 Tests**：`test/cloud.test.js` 新增 46 測試（workspace 隔離／traversal、
  session schema、runtime unavailable、MOCK 禁令、server health 失敗、
  event 正規化、git 參數安全、SSE headers／done／error／abort）。
- **P0-9 Docs**：本節＋`docs/cloud-architecture.md`（完成／未完成／下一個 P0/P1）。

## 本輪測試

```bash
npm test
# tests 106, pass 106, fail 0（fresh server 連跑兩次皆穩定）
# 既有 60 個測試零修改通過（僅 auth.test.js 的 validateEnv baseProd 補
# WORKSPACE_ROOT／清 MOCK 以符合新 production 要求；rate-limit 測試改為
# 不耗盡共享 budget＋隔離式 429 驗證，見下）
```

測試穩定性修正：全 test 檔共用一個 server（login limiter 10/15min），
`cloud.test.js` 的 stream 測試改為 in-process 自起 app（獨立 limiter 實例），
不再與 `auth.test.js` 搶登入 budget。

## 已知限制／下一個 P0

見 `docs/cloud-architecture.md`「目前未完成／下一個 P0」。

---

# 以下為上一輪報告（2026-09-11，production-ready 聲明已撤回）

> 核心目標：將 Windows PowerShell → opencode CLI 依賴重構成可部署、可抽換、可維護的 OpenCode Service 架構，零功能退化，Linux/Render 可直接部署。

## 1. 架構變化 (Before → After)

| 層 | Before | After |
|----|--------|-------|
| Runtime | `src/server.js:44` 直接 `spawn('powershell.exe', ...)` + 硬編碼 `D:\自製todayai` + mock 掩蓋錯誤 | `src/services/opencode.js` 抽離，`PROJECT_ROOT=path.resolve(__dirname,'../..')`，平台分流：`win32 → powershell.exe -Command opencode run` / `linux → opencode` + `shell:true`，支援 `OPENCODE_SERVER_URL` attach 模式，`MOCK_OPENCODE=true` 僅用於本地測試，timeout 明確回 504，不用假回應 |
| Backend | `src/server.js` 170 行集中所有路由/DB/限流 | `src/app.js` (Express 初始化+CORS+body limit+靜態+路由掛載+錯誤處理) + `src/server.js` 僅 `app.listen` + `src/routes/chat|health|sessions` + `src/services/session|opencode` + `src/db/db.js` (singleton + retry) |
| DB | `src/db.js` 單檔，無 validation，per-request 新 client 風險 | `src/db/db.js` singleton `sql=neon(DATABASE_URL)`，`withRetry` 指數退避，`getHistory` 分頁+ISO 驗證，`deleteSession` 長度/格式驗證，`initDb` 失敗不 crash，`ping` 健康檢查，`mcp_tools`/`latency_ms` 正確保存 |
| Frontend | `public/index.html` 288 行 inline JS，`innerHTML` 注入 `session_id`，XSS 風險 | `public/index.html` 僅結構 + `<script src="/app.js" defer>`，`public/app.js` 模組化：`textContent` 替代 `innerHTML`，`dataset` + `addEventListener` 替代 `onclick="switchSession('${id}')"`，`escapeHtml` 補 `"'`，`fetch` 錯誤處理 `res.ok` 判斷，`localStorage` UUID 驗證 |
| Security | `cors()` 無條件開放，無 body limit，`sessionId` 無驗證 | `ALLOWED_ORIGINS` 環境變數驅動 CORS，`express.json({limit:'100kb'})`，`validateSessionId` 正則 + UUID 驗證，`validateLimit/Before`，`chatLimiter 8/min` / `historyLimiter 60/min`，一致 JSON `{error, details, sessionId}` |
| Deployment | `render.yaml` 固定 `PORT=10000`，`DATABASE_URL` 必填但無 `OPENCODE_SERVER_URL` 說明 | `render.yaml` 保留 `healthCheckPath: /api/health`，`PORT` 由 Render 注入 (`process.env.PORT||3001`)，`HOST=0.0.0.0`，`.env.example` 標註必填/選填，`validateEnv` 不印 secret |

## 2. 最終 File Manifest

```
src/
├── app.js                  # Express 初始化、middleware、路由掛載、錯誤處理 (NEW)
├── server.js               # 僅 listen + graceful shutdown (REFACTORED, 20行)
├── db/
│   └── db.js               # Neon singleton + retry + validation (MOVED from src/db.js)
├── db.js                   # 相容 shim → require('./db/db')
├── services/
│   ├── opencode.js         # 跨平台 Runtime，支援 OPENCODE_SERVER_URL / MOCK_OPENCODE (NEW)
│   └── session.js          # Session 驗證與商業邏輯 (NEW)
├── routes/
│   ├── chat.js             # POST /api/chat (NEW)
│   ├── sessions.js         # GET/DELETE /api/sessions + /api/history (NEW)
│   └── health.js           # GET /api/health (NEW)
└── middleware/
    ├── validateEnv.js      # 必填/選填分明，不印 secret (REFACTORED)
    └── rateLimit.js        # chat 8/min, history 60/min (REFACTORED)

public/
├── index.html              # 移除 170 行 inline JS，改引用 /app.js (REFACTORED)
└── app.js                  # 前端邏輯 + XSS 修復 (NEW)

render.yaml                 # 檢查通過，Linux 可啟動 (REFACTORED)
.env.example                # 必填 DATABASE_URL, 選填 GITHUB/GOOGLE/OPENCODE_SERVER_URL (REFACTORED)
package.json                # 新增 test: node --test test/*.test.js
test/basic.test.js          # 架構檢查測試 (NEW)
```

## 3. 關鍵設計決策

- **OpenCode Runtime**：`MCP_TIMEOUT_MS=60000` 預設，`run()` 內 `spawn` 平台分流 + debounce 800ms + 雙重 kill (SIGTERM→SIGKILL)，`MOCK_OPENCODE=true` 僅本地 Windows 用，Render 上 `MOCK` 不設即走真實 `opencode` (Linux 直接 `spawn('opencode')` 可通)
- **DB**：保留 `chat_logs` + `(session_id, created_at)` index，`saveLog` 吞掉異常避免 crash，每個 request 共用 singleton `sql`，`mcp_tools` 以 `::jsonb` 保存，`latency_ms` 記錄 `Date.now()-start`
- **Chat**：`responded` flag 防止重複 `res.json`，`saveLog` 僅一次 ai 寫入 (timeout 與 success 互斥)，`prompt`  trim + 8000 限制 + 100kb body limit
- **Security**：`ALLOWED_ORIGINS` 未設時開發環境放行、production 警告；`validateSessionId` 同時支援 UUID 與 `default`，防止 `'; DROP` 注入

## 4. 測試結果 (2026-09-11)

```bash
npm test
# ✔ should not contain hardcoded Windows path (1.9ms)
# ✔ validateSessionId should accept UUID and reject injection (35ms)
# ✔ opencode service should be importable and have run function
# ✔ app should be importable
# 4 pass, 0 fail

curl http://localhost:3001/api/health
# {"status":"ok","mcp":"active (http://localhost:4096)","db":"connected","uptime":6.3}

curl -X POST /api/chat -d '{"prompt":"hello","sessionId":"mock-test-1"}'
# {"result":"Hello (mock for: hello)","sessionId":"mock-test-1"} (MOCK_OPENCODE=true, 0.5s)
# GET /api/history?sessionId=mock-test-1 → 2 rows (user+ai) ✓
# GET /api/sessions → 23 rows, preview + msg_count 正確 ✓
# DELETE /api/sessions/mock-test-1 → {"ok":true}, history 0 rows ✓
# POST /api/chat {"prompt":""} → 400 Prompt is required ✓
# GET /api/history?sessionId='; DROP → 400 Invalid sessionId format ✓
# GET /api/sessions 61 次 → 429 Too many requests ✓
# 無 D:\ 硬編碼 ✓, 無 powershell 依賴 (Linux 路徑) ✓, Render 用 PORT 注入 ✓
```

## 5. Production Readiness 驗證 (2026-09-11 晚)

**真實 OpenCode Runtime**
- `OPENCODE_SERVER_URL` 已可控制：`src/services/opencode.js:14` `isServerUrlConfigured()` + `isServerReachable()` 實際 `fetch` 探測，`run()` 內 `useAttach` 依 env 決定 `opencode run --attach URL --auto`，已用 `opencode serve --port 4096` 實測 `opencode run --attach http://localhost:4096` 可通
- `MOCK_OPENCODE` 僅 dev/test：`src/services/opencode.js:31` 判斷 `MOCK===true && NODE_ENV!==production` 才 mock，`src/middleware/validateEnv.js` 在 production 警告
- Timeout 清理：`timer` + `debounce` 雙清，`SIGTERM`→2s 後 `SIGKILL`，`settled` flag 防止重複 `resolve/reject`，併發測試 2 同時 `/api/chat` 無污染，timeout 後 `child.kill` 確保不殘留

**MCP**
- `opencode.json:14` env 名稱與 `.env` 完全一致 (`GITHUB_PERSONAL_ACCESS_TOKEN`, `CLIENT_ID` 等)，缺 credentials 時 `opencode` 僅該 MCP 啟動失敗，`src/db/db.js` `saveLog` 吞異常不 crash server
- `mcp_tools` 已完善：`src/services/opencode.js:parseMcpTools()` 同時解析 JSON `tool_use` 與 default 正則 `github_\w+|gmail_\w+|google-calendar`，實測 `opencode run --auto` 輸出含 `github_search_repositories` 等可正確提取，去重後存 `jsonb`，無工具時存 `[]`，`src/routes/chat.js` 回傳 `{result,mcpTools}` 並一次性寫入

**Render/Linux**
- 全 repo `grep -r "D:\\\\" → 0`, `grep powershell` 僅在 `process.platform==='win32'` 分支內，Linux 路徑 `spawn('opencode', ... , shell:false)` 無 Windows 依賴
- `render.yaml:8` `healthCheckPath: /api/health`，`src/server.js:4` `HOST=0.0.0.0` + `PORT=process.env.PORT`，`package.json` `start: node src/server.js` 可直接 `npm install && npm start`，無需手動 `opencode serve`

**API 併發**
- 2 併發 `POST /api/chat` 不同 `sessionId` → 各自歷史隔離 ✓
- `responded` flag + `res.headersSent` 保證 timeout/error 只回一次，`user` 先寫 `ai` 後寫，`ai` 僅一次寫入

## 6. 最終測試 (25 tests, 0 fail)

```
npm test
✔ Architecture checks (4)
✔ Integration: health, session validation (4), chat (4), isolation, pagination, delete, DB, rate limit
✔ MCP parsing (5) + MCP DB persistence (3) - 無 MCP→[], 有 MCP→github_get_file_contents, 去重, 不重複寫入
25 pass, 0 fail, duration 5.0s
```

## 7. 尚未解決 P0/P1

- **P1 Windows 真實 opencode**：`spawn('powershell.exe')` 雖平台分流，但在 Node 內 `opencode run --attach` 仍偶發 30s timeout (直接 `opencode` via bash 則 2s 通)，生產 Linux 無此問題，Windows 建議保持 `MOCK_OPENCODE=true` 開發 (已在 README 註明，Linux/Render 為 production target)
- **P0 無**：`mcp_tools` 已完善並測試，`mcp` 缺 credentials 不 crash 已驗證

## 8. 執行紀錄

- 2026-09-11 上午: Multi-Session/Neon/RateLimit 完成 (Phase 1-3)
- 2026-09-11 下午: 完整架構重構 + 推送 6d86219
- 2026-09-11 晚: Production readiness 驗證 (17 tests 全綠) + 重構推送 e0c7912 → 本次
---

## 9. Architecture v2 與 P4–P5 實作紀錄（2026-11-06 起）

> 本節是 P4～P5.18 的入口索引。逐階段驗收與測試統計以 `STATUS_REPORT.md` 與
> `docs/strategy/` 的專題文件為單一事實來源，本節只保留決策與範圍摘要。

### 9.1 P4 — Worker Registry / Model Router / GPU Lifecycle（2026-11-07 完成）

- Worker 是宣告（capabilities／taskTypes／toolPermissions／provider-neutral model ladder），不是常駐程序。
- `WorkerOrchestrator`：Task → Worker Registry → Model Router → 資源租約 → TaskExecutionEngine → 結果評估／retry／handoff。
- 每筆派遣寫入 `worker_dispatches`（含 worker 版本、model profile、provider、model、原因）。
- 詳見 `STATUS_REPORT.md` §P4 與 `docs/strategy/worker-execution-architecture.md`。

### 9.2 P4.1 — 統一任務入口（2026-11-08 完成）

- `EntryDispatch` 是 chat／task／plan 的唯一派遣決策點，`TASK_ENTRY_*` 可設 off／shadow／on。
- `on` 時由 Orchestrator 決定 Worker／Model／資源，Engine 執行；`off` 保留舊路徑。
- 本階段 `POST /api/tasks/:id/dispatch` 已走 `EntryDispatch.dispatchTask()`。

### 9.3 P5 — Discord Gateway 與 IDE Experience

- P5.1–P5.8：Gateway、Workspace Repo、Coding API、Provider 架構（見 `p5-7-vscode-integration.md`、`p5-8-*`）。
- P5.9–P5.14：Stella IDE Experience（Activity Bar／Sidebar、Stella Chat、Task Dashboard、Diff／Proposal、Memory／Artifact、Settings），
  驗收文件 [`docs/strategy/p5-9-vscode-ux.md`](docs/strategy/p5-9-vscode-ux.md)，VSIX 0.2.0。

### 9.4 P5.18 — UX Refinement & Worker Selection（2026-12-01）

**問題（來自 VS Code 0.2.0 實測）**

1. 按「新對話」後 `refresh()` 會把 `activeConversationId` 搶回第一個舊對話。
2. Chat 只建立 Task，派遣需使用者再按一次；Auto 模式沒有完成既有派遣流程。
3. Tasks 列表只有基本欄位，無法區分「待派遣／排隊中／執行中」，也看不到 Worker／Model／Run／Session／Checkpoint。
4. 沒有 Worker 選擇器；Core 也沒有接受 `workerId` 的路徑。
5. 字級偏小（10–12px），且無字體設定。

**實作**

- Chat 草稿對話：`newChatDraft` 讓「新對話」在首次送出前不建立任何 conversation；送出後才建立、切換並載入新歷史，舊對話資料不動。
- Auto 派遣：`create_task` 建立後直接呼叫既有 `EntryDispatch.dispatchTask({wait:false})`；回覆明確顯示派遣模式與結果（已排入／排隊中／沒有可用 Worker／被政策擋下），失敗時才提供重試按鈕。
- Worker 選擇：Chat 輸入區提供 Auto（預設）與 Registry 中的指定 Worker。Core `POST /api/stella/chat` 接受 `workerMode`／`workerId`，
  `WorkerRegistry.findForTask({workerId})` 驗證存在（404）、啟用（409 `WORKER_DISABLED`）、taskType／capability／tool（409），
  之後仍由 Model Router、Worker Policy、資源租約與 runtime 檢查決定成敗；不自動改派。
- Task 選擇以 Task metadata `workerSelection` 保存（`metadata_json`，無 migration），派遣原因另記 `selection`。
- `GET /api/tasks/overview` 批次回傳 Task＋最新 dispatch／queue／run／checkpoint＋worker 名稱，供列表呈現階段。
- Tasks UI：八種階段（待派遣／排隊中／執行中／等待審核／已暫停／已完成／失敗／取消）、狀態 pill、搜尋與篩選、
  Worker／Model／Run／Session／Checkpoint 卡片資訊、完整詳情與最近事件。
- 字體：`comet.fontSize`（normal／large）以 CSS 變數套用到訊息、任務標題、狀態、按鈕與表單；More 分頁可快速切換。
- Extension 0.3.0；VSIX `vscode-extension/dist/project-comet-stella-0.3.0.vsix`。

**測試**

- Core：`test/p5-18-worker-selection.test.js` 16／16（Auto／指定 Worker／無效與停用拒絕／不繞過 router／overview／HTTP 契約／metadata）。
- Extension：45／45（含新增 draft 對話、Worker 傳遞、Tasks 階段、字體設定、訊息白名單）。
- 相關回歸 119／119（P1.5 services/transactions、P2 dispatch/engine、P3 e2e、P4 API/Orchestrator/EntryDispatch、P5.9 全套、P5.18）。
- Webview harness（Chromium，真實 `media/` 模組）：新對話草稿、Worker 選擇器、Tasks 篩選／詳情、字體切換，console 無錯誤。
- 未驗收：真人 VS Code 帳密登入與點擊、真實模型推論（本階段只使用 Fake Runtime）。

### 9.5 文件維護備註（2026-12-01）

- 本檔在 P5.18 期間曾被誤以同名小寫檔覆蓋，已以最後提交版本（`git show HEAD:PLAN.md`）為基礎重建，
  並補回 P4–P5.18 的入口與驗收摘要；較細的 P5.9–P5.14 敘述以 `docs/strategy/p5-9-vscode-ux.md`
  與 `STATUS_REPORT.md` 為準。未執行任何 commit／reset／checkout。

---

## 10. P6 — Knowledge Base（2026-12-02）

### 10.1 目標與範圍

建立可匯入、解析、索引、檢索並供 Task 使用的長期知識庫；與 P3 Memory（偏好／經驗）及 P2 Execution State（Task／Run／Session／Checkpoint）嚴格分離。
不重寫 P1–P5，所有 schema 變更為 additive。

### 10.2 子階段與實作

| 子階段 | 內容 | 狀態 |
|---|---|---|
| P6.1 Schema | migration 011：sources／documents／chunks／FTS5／index state／embeddings／retrievals；owner scope、FK、partial unique、CASCADE | 完成 |
| P6.2 解析 | `ParserRegistry`；Markdown／TXT／JSON／HTML／code；內建 PDF 文字層抽取（Tj／TJ、Flate）；binary／encoding／size／empty 失敗語意 | 完成（PDF 無 OCR） |
| P6.3 Chunking | heading path、段落邊界、精確 offset、overlap、token estimate；單文件 2000 chunk 上限 | 完成 |
| P6.4 Ingestion | Workspace 路徑沙箱、大小限制、hash 去重、增量版本、刪除同步、失敗重試、目錄匯入（200 檔） | 完成 |
| P6.5 Retrieval | FTS5 bm25（OR 詞、CJK bigram）、metadata filters、citation、hybrid RRF、可替換 Embedding Provider（none／fake） | 完成（真實語意 provider 未實作） |
| P6.6 Task Context | `KnowledgeContextService` 在 attempt 前檢索；Task metadata 指定來源／停用；Worker `knowledge.read` 政策；800 token 預設預算；`<knowledge_context>` 不可信資料邊界 | 完成（Fake Runtime） |
| P6.7 API | `/api/knowledge` 狀態／來源 CRUD／目錄／重新索引／搜尋／context／稽核；owner 只取自 session | 完成 |
| P6.8 Extension | 0.4.0 Sidebar「知識」分頁：來源、匯入檔案、筆記、搜尋、查看、重新索引、移除；沿用既有 webview 架構 | 完成（fake host 測試；真人 VS Code 未驗收） |
| P6.9 文件 | `docs/strategy/p6-knowledge-base.md`、`docs/knowledge-base.md`、Roadmap／Decision Log／README／本檔 | 完成 |

### 10.3 關鍵決策

- D-39：Knowledge 是獨立資料域，不寫入 Memory、不改 Execution State。
- D-40：全文搜尋永遠可用；embedding 是 optional provider，Fake 不宣稱語意。
- D-41：Task context 使用 lexical／auto，Worker 必須有 `knowledge.read`；預算從 memory section 扣除。
- D-42：檔案匯入只經 Workspace sandbox（traversal／symlink 檢查），文件內容一律不可信。
- D-43：刪除來源為硬刪除並 cascade；retrieval 稽核保留。

### 10.4 測試

- Core `node --test test/p6-knowledge.test.js`：22／22（migration、六種格式含 PDF、chunking、去重、增量、刪除、全文／CJK、filters、hybrid、owner／scope 隔離、traversal、惡意內容、parser retry、Task context、worker policy、token budget、HTTP API／401）。
- Extension `cd vscode-extension && node --test test/*.test.js`：51／51（新增 6 個 P6 項目）。
- 回歸：P1.5／P2／P3／P4／P5.9／P5.18／P6 子集全綠；`npm run build` → `build-check OK`。

### 10.5 未完成／限制

- 沒有真實 embedding／reranker／vector DB；hybrid 只有 Fake provider。
- PDF 僅文字層；掃描／加密 PDF 不支援（無 OCR）。
- 沒有自動知識萃取；Task 結果不會自動寫入 KB。
- 未量測「50 頁 PDF 500ms」；原 Roadmap DoD 未達成，不在本階段宣稱。
- 真人 VS Code 登入／點擊與真實模型推論 NOT TESTED。

---

## 11. P7 — Neon Sync / Backup / Recovery（2026-12-02）

### 11.1 目標與範圍

在 SQLite 仍為唯一寫入權威的前提下，補上可靠的 outbox 同步、Neon 非同步鏡像、衝突治理、可驗證備份與還原。Neon 不得成為本機寫入依賴；同步失敗不得阻塞 Task／Chat／Worker。

### 11.2 子階段與實作

| 子階段 | 內容 | 狀態 |
|---|---|---|
| P7.1 Outbox | migration 012 重建 outbox（保留所有列）：`pending`／`processing`／`synced`／`failed`、lease、`next_attempt_at`、`entity_version`；原子 claim、過期 lease 回收、指數退避、手動 requeue、冪等鍵 | 完成 |
| P7.2 Sync Engine | `SyncService`：批次 claim → provider → 逐事件 commit；transport／partial failure 只重試受影響事件；重播冪等；舊事件 superseded；cursor 與 run 稽核 | 完成（Mock Neon） |
| P7.2 Provider | `NeonSyncProvider`：`comet_sync_events`＋`comet_sync_entities` 版本保護；`DATABASE_URL` 不記錄／不回傳；`MockNeonProvider` 測試 | 程式完成；**真實 Neon NOT TESTED** |
| P7.3 Backup | BackupManager：`VACUUM INTO`、retention、`backup_records`、完整性＋FK＋schema＋每表筆數（含 Knowledge）、自動備份重試與失敗紀錄 | 完成 |
| P7.4 Recovery | `RESTORE` 確認、pre-restore 安全快照、還原後 schema／FK／row counts 驗證、失敗回放安全快照；`scripts/p7-backup.js` 與 runbook | 完成（僅 temp DB 驗證） |
| P7.5 Conflict | `sync_conflicts`；provider 版本衝突不覆蓋本機；`local_wins` 以新冪等鍵＋force 重送、`deferred` 保留人工處理 | 完成 |
| P7.6 Monitoring／UI | `/api/sync/*`；Extension 0.5.0 More「同步與備份」：狀態、待同步／失敗、衝突、備份建立／驗證／還原 | 完成（fake host 測試；真人 VS Code 未驗收） |
| P7.7 文件 | `docs/p7-sync-backup.md`、`docs/disaster-recovery.md`、Roadmap P0–P11、Decision Log D-44～D-48、README、本檔 | 完成 |

### 11.3 關鍵決策

- D-44：SQLite 唯一權威，Neon 只收 event／entity 快照，不提供 pull／write-back。
- D-45：outbox 以 `processing`＋lease＋`next_attempt_at` 執行可靠重試；事件以冪等鍵去重。
- D-46：衝突一律先記錄，本機資料不變；`local_wins` 需明確操作並使用新冪等鍵。
- D-47：備份需同時驗證 integrity、schema version、FK 與每表筆數；還原必先建安全快照。
- D-48：Roadmap 重整為 P8 MCP 平台、P9 Repo／Extension 生態、P10 Computer Use、P11 Autonomous Agent。

### 11.4 測試

- Core `node --test test/p7-sync.test.js`：18／18（outbox 冪等／claim／lease／退避、同步成功／斷線恢復／部分失敗／重播去重／衝突／重試上限、備份紀錄／retention／還原驗證／Knowledge 完整性／失敗紀錄、API、migration 012 保留舊列）。
- 受影響回歸：P1.5、P2、P3、P6、sqlite-foundation 共 247／247。
- Extension：新增 6 項 P7 UI 測試；全體測試與 `npm run build` 結果見 `STATUS_REPORT.md`。

### 11.5 未完成／限制

- 未連真實 Neon、未做跨機器異地還原演練；provider SQL 只有 Mock 契約驗證。
- 同步為 entity snapshot 鏡像，不是完整正規化 schema 複本；binary／workspace 檔案與部分 P3／P6 寫入尚未逐事件接入。
- 未量測大量 outbox 或長時間斷線的吞吐；未實作 Neon → SQLite 還原（Neon 非權威）。
- 真人 VS Code 登入／點擊、Extension 還原 modal 未驗收。

---

## 12. 後續 Roadmap（P8–P11）

| 階段 | 主題 | 核心範圍 |
|---|---|---|
| P8 | MCP & Integration Platform | 統一 MCP Registry、OAuth／API Key 設定精靈、Connector 自動安裝與 rollback、工具 capability／risk 權限與審計；新 Repo 不再手動補大量設定。 |
| P9 | Repository & Extension Ecosystem | Repo 模板／bootstrap、Extension 發佈與版本相容矩陣、設定繼承與遷移、簽章與最小權限。 |
| P10 | Computer Use | Playwright MCP／隔離 VM／Windows Host Control，全部 opt-in、白名單、Kill Switch、逐步授權。 |
| P11 | Autonomous Agent | 長期目標、排程、自我評估、成本／Token／時間預算、停滯偵測與人工檢查點；不得繞過核准與權限閘門。 |

> 原 Roadmap 的 P8 Computer Use 已順延為 P10；最新順序以 `docs/strategy/roadmap.md` 為準。

---

## 13. P8 — MCP & Integration Platform（2026-12-02）

| 子階段 | 內容 | 狀態 |
|---|---|---|
| P8.1 Schema | `013_p8_mcp.sql`（version 13，additive）：`mcp_servers`／`mcp_server_versions`／`mcp_credentials`／`mcp_tools`／`mcp_permissions`／`mcp_tool_audit`／`mcp_health_checks`／`mcp_install_plans`／`mcp_lifecycle_events`；未修改既有表。 | 完成（temp DB；正式 DB 未套用） |
| P8.2 Secret／Credential | AES-256-GCM；`MCP_SECRET_KEY` 或 `data/mcp-secrets.key`（0600、gitignore）；DB 只存密文／fingerprint；OAuth code＋PKCE＋state；API 無讀回 secret。 | 完成（mock token server；真實 OAuth NOT TESTED） |
| P8.3 Registry／Installer | owner／project／workspace scope；manifest 靜態分析；install plan hash／TTL／單次核准；version snapshot；update candidate／rollback。 | 完成 |
| P8.4 Transport／Lifecycle／Health | stdio（shell:false、最小 env、bounded output、process tree cleanup）與 streamable HTTP；install→start→stop→update→rollback→disable→uninstall；中斷回收；ping 健康。 | 完成 |
| P8.5 Tools／Permissions／Audit | `mcp.<suffix>.<tool>` 動態註冊／unregister；MCP 永遠 explicit grant、Worker `*` 不授權 MCP；高風險另需 approval；audit 不含參數／secret。 | 完成 |
| P8.6 API | `/api/mcp/*`：status、servers、discover／analyze／plan／install、lifecycle、credentials、OAuth、permissions、tool call、audit、assistant；全部 owner-scoped。 | 完成 |
| P8.7 Extension | 0.6.0「整合」分頁：清單、掃描、install plan 警告／hash 確認、生命週期、憑證（password prompt）、Worker grant、audit、setup assistant。 | 完成（fake host；真人 VS Code NOT TESTED） |
| P8.8 文件 | 本節、`STATUS_REPORT.md`、`docs/p8-mcp-platform.md`、`docs/mcp-operations.md`、`docs/strategy/p8-mcp-platform.md`、Roadmap、Decision Log D-49～D-53、README、AGENTS。 | 完成 |

### 測試

- P8 專項：`node --test test/p8-mcp.test.js test/p8-credentials.test.js test/p8-transport.test.js test/p8-lifecycle.test.js test/p8-api.test.js` → **29／29**。
- 受影響回歸：tool／worker／P4／P5.18 **53／53**；P1.5／SQLite／P2／P7／P3 **44／44**；Extension **64／64**。
- 完整 Core 套件：**2131 tests／2097 pass／32 fail／2 skipped**；32 個失敗皆為既有 UI／conversation 類別（`agent-space-conversations` 28、`ui-ux-spaces` 3、`proposal-approval-ui` 1），與 P8 無關，未降低斷言。
- `npm run build` → `build-check OK`；VSIX `vscode-extension/dist/project-comet-stella-0.6.0.vsix`。

### 限制

- 未連真實 Notion／GitHub OAuth、外部 MCP、Neon；未在真人 VS Code 點擊驗收。
- Stdio／HTTP MCP server 以目前使用者權限執行，**不是 sandbox**；first-run 下載仍需人工核准。
- 正式 `data/todayai_local.db` 未由本階段執行 migration 013；未 commit／push。

---

## 14. P9 — Repository、Worker & Integration Ecosystem（2026-12-03）

| 子階段 | 內容 | 狀態 |
|---|---|---|
| P9.1 Schema | `014_p9_ecosystem.sql`（version 14，additive）：driver bindings／health、event streams／canonical events、permission requests、voice configs／credentials／sessions、ACP sessions、repo bootstraps／files、project configs、extension packages；既有表未改。 | 完成（temp DB；正式 DB 未套用） |
| P9.2 Event Stream | `canonicalEventStream.js`：envelope v1、per-stream `seq`、redaction／16 KiB payload 上限、subscriber 上限、`since` replay；`GET /api/orchestrator/events`（SSE＋`Last-Event-ID`）與 `GET /tasks/:id/events` JSON；Engine 可選 `eventSink`。 | 完成 |
| P9.3 Driver／ACP | `WorkerDriverRegistry`、native／ACP binding、`probe`／health、PATCH 切換 driver；`AcpClient`（argv、`shell:false`、最小 env、2 MiB line、timeout、只殺自身 tree）與 `AcpRuntime`（initialize→session/new→prompt→update→cancel）。 | 完成（Node mock ACP；真實 CLI NOT TESTED） |
| P9.4 Permission Broker | 單一政策組合層：MCP 委派 P8 `PermissionManager`；native／ACP 使用 Worker `toolPermissions`；write／high 建 pending；核准可 remember 回寫既有 grant；逾時 fail-closed。 | 完成 |
| P9.5 Voice | `VoiceService`＋provider registry；Typeless（Core 端 HTTPS）與 Fake STT；SecretStore 加密金鑰；音訊不落盤、transcript 預設不保存；`/api/voice/*`；Web／VS Code 麥克風與 `comet.voice.dictate`。 | 完成（真實 Typeless 金鑰、真人麥克風 NOT TESTED） |
| P9.6 Repo／Extension | 3 個內建模板；plan sha256／15 分鐘 TTL、exact hash 單次核准、衝突拒絕、workspace 沙箱、rollback 只刪未修改的自建檔；分層設定（builtin < persisted < `.comet/config.json`）與版本回滾；相容矩陣與 Ed25519 detached signature 驗證器。 | 完成（不做市集／發佈 PKI） |
| P9.7 Extension 0.7.1 | 新增「Workers」分頁（Drivers、健康、ACP、待核准、事件時間軸）、Chat 麥克風、`comet.voice.dictate`；messages allowlist／bounded；憑證只走 password prompt。 | 完成（fake host／未在真人 VS Code 點擊） |
| P9.8 分析 Worker／文件 | heuristic 寫作風險分析（明示「訊號非證明」）；`docs/p9-worker-platform.md`、`docs/p9-voice.md`、`docs/p9-repo-ecosystem.md`、`docs/strategy/p9-ecosystem.md`、本節、STATUS_REPORT、Roadmap、Decision Log D-54～D-61、README、AGENTS。 | 完成 |

### 測試

- P9 專項：`node --test test/p9-events.test.js test/p9-worker-drivers.test.js test/p9-acp.test.js test/p9-permissions.test.js test/p9-voice-repo.test.js test/p9-api.test.js` → **42／42**。
- 受影響回歸：P8／P4／P5.18／P1.5／P2／P3／P7 → **322／322**；Extension → **64／64**。
- `npm run build` → `build-check OK`；VSIX `vscode-extension/dist/project-comet-stella-0.7.1.vsix`（62,734 bytes）。

### 限制

- ACP 僅以 Node mock 驗證；真實 Claude／Codex／Gemini／cursor-agent CLI、真人 VS Code 點擊、真實麥克風、Windows 全域熱鍵、Typeless 真實金鑰皆 **NOT TESTED**。
- 語音只覆蓋 Comet Web、Task 指令、VS Code 面板與 Core API；跨任意應用的插入仍屬 Typeless 桌面能力，未實作原生 helper。
- Repo bootstrap 不 clone、不執行 npm install、不改既有檔案；rollback 不刪使用者修改過的檔案。
- 正式 `data/todayai_local.db` 未由本階段套用 migration 014；未 commit／push。

## 15. P10 — Computer Use Platform（2026-12-04）

| 子階段 | 內容 | 狀態 |
|---|---|---|
| P10.1 Schema | `015_p10_computer_use.sql`（version 15，additive）：`computer_sessions`、`computer_actions`（`approval_fingerprint`／`consumed_at`／`seq`）、`computer_checkpoints`、`computer_artifacts`、`computer_kill_switches`；既有表未改。 | 完成（temp DB；正式 DB 未套用） |
| P10.2 Action Schema／Planner | 嚴格 action 白名單（browser 13、desktop 8）、欄位上限、http/https 且不得含帳密、risk 分類與關鍵字升級、domain allow-list、`sha256(driver\|type\|target\|args\|scope)` fingerprint；plan 步數 40（硬上限 200）。 | 完成 |
| P10.3 Driver Layer | `ComputerDriverRegistry`（名稱／kind／duplicate／health／每 session 獨立實例）；fake browser／desktop（可注入失敗、延遲、crash）；Playwright adapter 為 lazy optional（未安裝回 `playwright_not_installed`，不下載瀏覽器）；Windows adapter 需 `allowRealInput`＋`consentToken`，否則 fail-closed。 | 完成（Fake＋實機：Playwright 9／9、Windows 12／12） |
| P10.4 權限與安全 | `ComputerPermissionGuard` → P9 `PermissionBroker`（toolName `computer_use`、Worker allow-list）；read 自動、write／high 建 pending；核准單次消費、fingerprint 綁定、TTL fail-closed；Kill Switch（全域＋per-owner）；上傳／下載路徑限制；prompt injection 視為資料。 | 完成 |
| P10.5 Session／Recovery | created→running→paused／awaiting_approval→completed／failed／cancelled；pause／resume／cancel；driver timeout（預設 15s）＋retry ≤2；checkpoint 與 crash recovery（`resumable` 區分 state lost）；artifact 只存引用。 | 完成 |
| P10.6 Artifact | 受控目錄（預設 `data/computer-artifacts`）、產生檔名、`wx` 不覆寫、realpath symlink 檢查、8 MiB 上限、類型白名單、DB 只存 relPath／sha256／bytes。 | 完成 |
| P10.7 事件整合 | Canonical Event Stream 新增 `computer.session.*`／`computer.action.*`（14 種）；沿用 redaction／16 KiB／seq／replay／subscriber 上限；screenshot 不進 payload。 | 完成 |
| P10.8 Comet 整合 | `computer_use` 加入 Worker `BUILTINS`；`WorkerOrchestrator` 註冊 `computer_use` runtime；`task.metadata.computerPlan` → session；未新增 dispatcher／Task 狀態權威。 | 完成 |
| P10.9 API | `/api/computer/drivers`、`sessions`（建立／查詢／start／pause／resume／cancel／recover）、`actions/:id/approve\|deny`、`artifacts/:id`、`kill-switch`；owner-scoped。 | 完成 |
| P10.10 Extension 0.8.0 | 「Computer」分頁：Kill Switch、driver health、session 清單、待核准、action 時間軸、artifact 預覽、安全警告；`computer/*` message allowlist；核准／Kill Switch 需 modal。 | 完成（fake host；真人 VS Code NOT TESTED） |
| P10.11 文件 | `docs/p10-computer-use.md`、`docs/strategy/p10-computer-use.md`、本節、STATUS_REPORT、Roadmap、Decision Log D-62～D-67、README、Extension CHANGELOG。 | 完成 |

### 測試

- P10 專項：`node --test test/p10-*.test.js` → **67／67**（含新增 sandbox／UIA）。
- 實機：Playwright live **9／9**、Windows live **12／12**（2026-12-05）。
- P8／P9 回歸：**71／71**（migration 版本斷言由 14→15→16，非弱化）。
- 核心回歸（P1.5／P2／P3／P4／P5.18）：**275／275**（備份／記憶體的 migrationVersion 斷言同步更新為 16）。
- Extension：**76／76**；`npm run build` → `build-check OK`；VSIX `vscode-extension/dist/project-comet-stella-1.0.0.vsix`。

### 限制

- Playwright 驗收只用本機 fixture 網站，未對真實第三方網站操作；Windows 只在目前 session 的測試視窗操作。
- 沒有 LLM planner：plan 必須由 Worker／Orchestrator 提供結構化步驟。
- 無 OS 層 driver sandbox／隔離 VM：`sessionSandbox` 只提供併發、deadline、步數與 artifact 配額邊界（`osSandbox:false`）。
- 真人 VS Code 安裝與核准 **NOT TESTED**。
- 正式 `data/todayai_local.db` 未套用 migration 015／016；未 commit／push。

## 16. P11 — Cloud App Usage Monitoring（2026-12-05）

| 子階段 | 內容 | 狀態 |
|---|---|---|
| P11.1 Schema | `016_p11_usage_monitoring.sql`（version 16，additive）：`usage_providers`／`usage_snapshots`／`usage_daily_aggregates`／`usage_reset_events`／`usage_model_records`／`usage_collector_health`；既有表未改；既有 version 斷言由 15 更新為 16。 | 完成（temp DB；正式 DB 未套用） |
| P11.2 Provider Registry | `claude_code`／`antigravity`／`freebuff` 各自獨立 enable／disable／health／catalog；`fake` 與 `computer_use_readonly` 僅供測試與唯讀畫面匯入；缺檔回 `unavailable`，shape 錯誤回 `error`。 | 完成（**無真實用量**） |
| P11.3 Normalizer | 欄位白名單、單位／quotaType／status／confidence 驗證、`cycleKey`、`accountLabel` 敏感字樣過濾；percent 只在 used＋limit 齊備時推導。 | 完成 |
| P11.4 Collector | 內建 5 分鐘間隔（`start()`／`stop()`，timer unref；API 不自動啟動背景排程）、手動 refresh 最小間隔 4 分鐘、去重、retry、reset event、daily aggregate、7 天 prune、collector health；全程唯讀、不呼叫 App。 | 完成 |
| P11.5 Snapshot／API | `/api/usage/overview`、`providers`、`history`、`models`、`health`、`providers/:id/refresh`；owner-scoped；30 分鐘 stale 標記；不跨單位相加。 | 完成 |
| P11.6 Extension 1.0.0 | 新增獨立「Usage」分頁：provider 狀態、額度、模型、重置倒數、七天歷史、手動 Refresh、來源與錯誤。 | 完成（fake host；真人 VS Code NOT TESTED） |
| P11.7 文件 | `docs/p11-usage-monitoring.md`、本節、STATUS_REPORT、Roadmap、Decision Log D-68～D-71、README。 | 完成 |

### 測試

- P11 專項：`node --test test/p11-*.test.js` → **5 suites 全綠**。
- Extension：**76／76**（含 Usage UI／messages 樣本）。
- P8／P9 回歸：**71／71**（version 斷言 16）。

### 限制

- 三個 App 都沒有官方本機用量 API；Provider 只讀使用者手動匯出的 JSON，因此目前全部 `unavailable`。
- 未取得任何真實用量；Fake provider 僅存在於 temp DB 測試。
- 正式 `data/todayai_local.db` 未套用 migration 016；未 commit／push。
