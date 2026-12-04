# P5.18 — UX Refinement & Worker Selection（驗收文件）

日期：2026-12-01
範圍：Project Comet VS Code Extension 0.3.0＋Core 派遣路徑（向後相容的最小修改）
Runtime：Fake Runtime（未啟動 Ollama／真實模型／LINE）

---

## 1. 實際測試發現的問題

| # | 現象 | 根因 |
|---|---|---|
| 1 | 按「新對話」後仍顯示舊對話 | `CometController.newChat()` 只清 `activeConversationId`；下一次 `refresh()`（15 秒定時器或送出）執行 `if (!activeConversationId && conversations.length) → conversations[0]`，立即搶回舊對話。Webview 也沒有「草稿」概念。 |
| 2 | `task_created` 但沒有 Worker | `StellaChatService` 只呼叫 `TaskService.createTask()`，回傳 `dispatch_task` 按鈕；Auto 模式沒有完成既有 `EntryDispatch` 流程。 |
| 3 | 無法指定 Worker | `WorkerRegistry.findForTask()` 只接受 taskType／capability，`WorkerOrchestrator.dispatch()` 沒有 `workerId`，Chat API 也沒有欄位。 |
| 4 | Tasks 資訊混亂 | `/api/tasks` 只有 Task 基本欄位；Worker／Model／Run／Session／Checkpoint 只在單筆 snapshot，列表無法區分待派遣／排隊中／執行中。 |
| 5 | 字級偏小 | CSS 固定 10–12px，沒有字體設定。 |

---

## 2. 修正內容

### 2.1 對話草稿與切換

- `CometController.newChatDraft`：按「新對話」只進入草稿（`activeConversationId=null`、畫面清空），不呼叫 Core、不建立空對話。
- `refresh()` 僅在**非草稿**狀態自動選取最新對話；草稿不會被搶回。
- 首次送出時才建立 conversation；成功後 `newChatDraft=false`、`activeConversationId=新 id`，並以 `/api/stella/conversations/:id/messages` 載入新歷史。
- 舊對話資料完全保留；`chat/select` 可隨時切回並載入各自內容。
- 連續按「新對話」不會產生重複 conversation（測試 5／6）。

### 2.2 Auto 派遣

`StellaChatService.create_task` 流程：

1. 解析意圖 → 驗證 Worker 選擇（見 2.3）。
2. `TaskService.createTask({ metadata: { entry:'stella_chat', workerSelection } })`。
3. 立即 `EntryDispatch.dispatchTask({ taskId, ownerId, wait:false, workerId })`。
4. 回覆實際結果：
   - `scheduled`／`queued`／`running`／`completed` → 「派遣模式：… 已排入派遣佇列／排隊中／已開始執行」。
   - `no_worker`／`blocked`／`runtime_unavailable`／`TASK_ENTRY_TASK=off` → 「派遣未完成：<原因>（<code>）」，並提供重試按鈕。
5. Auto 不再需要使用者按第二次「派遣」即可完成既有派遣流程；使用者仍不需管理 TaskRun／Session。

`EntryDispatch.dispatchTask()` 若沒有收到 `workerId`，會讀取 Task metadata 的 `workerSelection`；Auto 模式才建立預設 Worker。

### 2.3 Worker 選擇

UI：Chat 輸入區上方 `Worker` 選擇器。

- `Auto · Stella Orchestrator 選擇`（預設）：Core 依 Task、Worker 能力與 Model Router 選擇。
- 指定 Worker：列出 owner 的 Worker Registry，顯示名稱、狀態、runtime、taskTypes／capabilities。

Core：

- `POST /api/stella/chat { message, workerMode: 'auto'|'manual', workerId? }`；`manual` 缺 `workerId` → 400 `STELLA_WORKER_REQUIRED`。
- `WorkerRegistry.findForTask({ workerId })`：
  - 不存在／非本人 → 404 `WORKER_NOT_FOUND`
  - 已停用 → 409 `WORKER_DISABLED`
  - 不接受該 taskType → 409 `WORKER_TASK_TYPE_NOT_ALLOWED`
  - 缺少 capability → 409 `WORKER_CAPABILITY_MISSING`
  - 未授權 tool → 409 `WORKER_TOOL_NOT_ALLOWED`
- 驗證通過後仍走 `ModelRouter.route()`、模型／資源租約、runtime 可用性檢查；指定 Worker **不會**繞過 Worker Policy、權限或資源檢查，也不會被靜默改派。
- 選擇以 Task metadata `workerSelection`（`{mode, workerId, workerName, workerVersion, runtime}`）保存；派遣列另記錄 `reason.selection`。
- Task 詳情同時顯示「原始選擇」與「實際 Worker」。

### 2.4 Tasks UI

- 八種階段（由 Task 狀態＋dispatch＋queue 推導）：
  `待派遣`（pending 且無派遣）、`排隊中`、`執行中`、`等待審核`、`已暫停`、`已完成`、`失敗`、`取消`。
- 任務卡片：狀態 pill、標題、Worker＋Model（未派遣時顯示「尚未派遣 Worker」）、原始選擇、Queue／Run／Checkpoint／派遣摘要、Task ID、相對時間。
- 搜尋（標題／Task ID／Worker）＋狀態篩選 chips，顯示「符合／總數」。
- 點擊卡片載入 Task 詳情：狀態、原始選擇、實際 Worker、Model、派遣、Run、Session、Queue、Checkpoint、Handoff、Artifacts、最近 10 筆事件；暫停／繼續／取消／派遣／Diff 仍走既有端點。
- Core 新增 `GET /api/tasks/overview?limit=`：批次（Task＋dispatch／queue／run／checkpoint＋worker 名稱）查詢，避免列表 N+1 snapshot；owner-scoped、limit 1–100。
- Extension 對沒有 overview 的舊 Core 會退回 `/api/tasks`（無派遣細節）。

### 2.5 字體與操作體驗

- 設定 `comet.fontSize`：`normal`（13px 基準）／`large`（15.5px 基準）。More 分頁可一鍵切換。
- CSS 變數套用到：訊息、任務標題、狀態 pill、按鈕、輸入框、詳情列、事件；同時放大行距（1.55／1.65）、區塊間距與可點擊高度（按鈕 30／36px）。
- 窄 Sidebar：卡片與資訊列使用 flex-wrap／grid 自適應，長 ID 以 `word-break` 換行，不靠水平捲動。

---

## 3. 測試結果

### Core（Fake Runtime／temp DB）

```bash
node --test test/p5-18-worker-selection.test.js
```

16／16 通過：

| # | 驗證 |
|---|---|
| 1–2 | 指定 Worker 存在／owner／啟用／taskType／capability 驗證；Auto 選擇不變 |
| 3 | Orchestrator 使用指定 Worker，仍經 Model Router（dispatch 記錄 model／selection） |
| 4 | 無效 Worker 在建立 dispatch 列與修改 Task 前就被拒絕 |
| 5 | EntryDispatch 沿用 Task 的指定選擇，且不建立預設 Worker |
| 6 | Auto 仍會 provision 內建 Worker |
| 7–8 | Chat Auto 一步派遣；指定 Worker 被驗證、儲存、傳入派遣 |
| 9–10 | 不存在／停用 Worker 與缺少 workerId 都明確回報且不建立 Task |
| 11 | 派遣失敗保留 Task 並回報可理解的 reason |
| 12–13 | overview 區分 pending／dispatched／running；owner 隔離；snapshot 有 workerName／workerSelection |
| 14 | Task metadata 驗證（非物件拒絕、物件可讀回） |
| 15 | `GET /api/tasks/overview` HTTP 契約與 limit 驗證 |
| 16 | `POST /api/stella/chat` workerMode／workerId 契約與 400 `STELLA_WORKER_REQUIRED` |

相關回歸（P1.5 services／transactions、P2 dispatch／engine、P3 e2e、P4 API／Orchestrator／EntryDispatch、P5.9 全套、P5.18）：

```
ℹ tests 119
ℹ pass 119
ℹ fail 0
```

### Extension

```bash
cd vscode-extension && npm test
```

45／45 通過（既有 34＋新增 11）：

- `p5-18-ui.test.js`：階段推導、篩選／搜尋、選擇標籤、訊息白名單、草稿對話連續建立／切換／重新開啟、送出後切換與舊歷史保留、Worker Auto／指定傳遞、未知 Worker 本地拒絕、overview 卡片資料、字體 normal／large。

### Webview harness（Chromium，真實 media 模組）

`npm run ui:harness` → `http://127.0.0.1:4173/test/ui/harness.html`

- 新對話：顯示「新對話（尚未送出）」、訊息清空、送出提示改為新對話文案。
- Worker 選擇器：Auto 與兩個 Worker 選項、能力提示。
- Tasks：八個篩選 chips、搜尋框、狀態 pill、未派遣卡片顯示「尚未派遣 Worker」、詳情含原始選擇／實際 Worker／Run／Session／Queue／Checkpoint。
- 字體 `large`：版面等比放大仍可讀、無水平溢出。
- console 無錯誤；所有 media 資源 200。

---

## 4. VSIX

```
vscode-extension/dist/project-comet-stella-0.3.0.vsix
```

內容：`comet.sidebar` webview、5 個命令、`comet.fontSize` 設定、模組化 `media/js/views/*`。

## 5. NOT TESTED

- 以使用者自己的 Core 帳密在 VS Code UI 內登入、Activity Bar 點擊與 modal 核准。
- 真實模型推論與 Ollama 載入（本階段僅 Fake Runtime）。
- 真人多視窗／遠端 SSH 下的 Sidebar 寬度行為（已以 380px harness 檢查）。

## 6. 已知限制

- Change Proposal 仍為 Core 進程內 TTL。
- 指定 Worker 若在建立後才被停用，派遣會以該 Worker 的 409 原因失敗，不會自動改派（設計如此）。
- overview 只回最新一次 dispatch；重試歷史仍以 Task 詳情 snapshot 與 `worker_dispatches` 為準。
