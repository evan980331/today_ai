# P5.9–P5.14 Project Comet IDE Experience（VS Code Extension UX 2.0）

狀態：**已實作、已測試、VSIX 0.2.0 已安裝**（2026-12-01）
目錄：`vscode-extension/`　VSIX：`vscode-extension/dist/project-comet-stella-0.2.0.vsix`
驗收邊界：Fake Runtime／temp SQLite／temp Git repo；未呼叫真實模型。真人以自己帳密登入 VS Code 的重複點擊仍列 NOT TESTED。

---

## 1. 目標與界線

P5.7 的 Extension 以命令面板與 TreeView 為主；P5.9 起改為 **Stella 對話優先** 的 IDE 體驗：

```
VS Code Activity Bar ──► Stella Sidebar（Chat / Tasks / Review / More）
                              │  webview message（白名單＋欄位驗證）
                              ▼
                        CometController（Extension 進程）
                              │  fetch + session cookie
                              ▼
                        Project Comet Core (Express)
                              │
                  SQLite（唯一寫入權威）＋ Worker／Proposal／Checkpoint
```

不可跨越的界線：

- Extension 不讀寫 SQLite、不執行 git／npm、不啟動 Worker 或模型。
- Core 不需要 VS Code 也能運作；Discord Gateway 未被修改。
- 所有 owner 判定在 Core（`req.user`）；webview 不能指定 owner。
- Proposal 核准仍走既有 `change_apply` 工具層（權限、過期、指紋、審計）；Chat 只回傳「確認」動作，**不會自行套用**。
- 密碼只存在登入請求中；Extension 只保存 Core 發出的 session cookie（SecretStorage）。

## 2. 功能對照

| Roadmap | 功能 | 實作 |
|---|---|---|
| P5.9 | Activity Bar／Sidebar | `viewsContainers.activitybar` ＋ `comet.sidebar`（`type: webview`）；`SidebarProvider` 以 nonce CSP、`localResourceRoots=[media]` 載入本地 CSS／ES modules。命令面板只保留 5 個命令：Open Stella、Connect、Set Core URL、Logout、Refresh。 |
| P5.10 | Stella Chat／Workspace | Chat 分頁：對話列表、歷史、訊息、動作按鈕、Enter 送出。Core `POST /api/stella/chat` 以 deterministic intent parser 操作既有 TaskService；對話持久化於 migration 010 的 `stella_conversations`／`stella_messages`。Extension 開啟資料夾後呼叫 `POST /api/workspaces/resolve`，重用同來源 workspace 或 local clone 一個隔離 workspace。 |
| P5.11 | Task Dashboard／Worker | Tasks 分頁：狀態篩選、Task 卡片、Worker／Model／Run／Session／Queue／Checkpoint／Handoff、Artifacts、事件；暫停／繼續／取消／派遣呼叫 `POST /api/tasks/:id/{pause,resume,cancel}` 與既有 dispatch。Worker 由 Orchestrator 選擇。 |
| P5.12 | Diff／Proposal | Review 分頁列出 owner 的 pending proposals（`GET /api/change-proposals`）；Proposal Diff 以 `oldContent`／`newContent` 經 `comet-diff:` TextDocumentContentProvider 開 VS Code 原生 Diff Editor。Task Diff 以 `GET /api/tasks/:id/diff/file` 取得 HEAD 與工作樹內容。核准／拒絕需 VS Code modal 確認。 |
| P5.13 | Memory／Artifact／History | More 分頁：Memory 搜尋、Workers、Checkpoints（恢復／取消）、Workspace 切換。Artifact 以 `GET /api/tasks/:id/artifacts/:artifactId/content` 讀取文字（owner-scoped、大小／二進位／敏感檔限制）後開唯讀虛擬文件。Task 歷史來自 Task 清單＋snapshot 事件。 |
| P5.14 | Settings／UX／驗收 | Settings 表單（Core URL、更新間隔、Task 上限、自動綁定）、登出、載入／錯誤／空狀態、401 重新登入、離線狀態。Extension 專項 34 項、Core P5.9 專項 24 項、Webview harness 實際 DOM 互動、VSIX 打包與安裝。 |

## 3. Stella Chat 意圖（無模型）

`src/services/stella/intentParser.js` 為純函式，支援中英文：

| 意圖 | 例子 | 行為 |
|---|---|---|
| `create_task` | 「建立任務：修正登入錯誤」「幫我修正 README」 | 立即建立 `pending` Task（不自動派遣），回傳派遣／查看動作 |
| `list_tasks` | 「列出任務」 | 列出 owner 最近 15 筆 |
| `task_status` | 「task_… 的進度」 | snapshot：Worker／Run／Session／Checkpoint／Artifacts |
| `pause_task`／`resume_task`／`cancel_task` | 「暫停 task_…」 | 呼叫 TaskControlService；沿用 terminal／leased 保護 |
| `dispatch_task` | 「派遣」（承接上一則任務） | 經 EntryDispatch → Orchestrator 選 Worker |
| `approve_proposal`／`reject_proposal` | 「核准 prop_…」 | **只回傳確認動作**；UI modal 後才呼叫既有 apply／reject |
| `show_diff`／`list_workspaces`／`switch_workspace`／`list_workers`／`open_memory` | 對應自然語言 | 回傳動作或唯讀資訊 |

模糊訊息（打招呼、無法辨識）不建立 Task，回傳能力說明。`TaskService` 要求 `conversationId`，Chat 以 `conversation-stella-<hex>` 綁定，不新增第二種 Task 概念。

## 4. 資料與 API

### Migration 010（additive）

- `stella_conversations`：`conversation_id`、`owner_id`、`workspace_id`（FK workspaces, SET NULL）、`title`、`status`、時間。
- `stella_messages`：`message_id`、`conversation_id`（FK, CASCADE）、`owner_id`、`role`、`content`、`intent`、`actions_json`、時間。
- 不改動既有表；正式庫 version 9 → 10。套用後 integrity `ok`、FK 0；備份 `data/backups/todayai-backup-p5-9-post-migration-2026-12-01T10-11-09-728Z.db`（version 10）。套用前的 version 9 快照為 `todayai-backup-p5-6-009-workspace-repo-2026-11-30T15-35-09-012Z.db`。

### 新／擴充端點（全部 owner-scoped）

| Method | Path | 用途 |
|---|---|---|
| POST | `/api/stella/chat` | 對話＋意圖＋動作；`conversationId`／`taskId`／`workspaceId` 可選 |
| GET | `/api/stella/conversations` | 對話列表 |
| GET | `/api/stella/conversations/:id/messages` | 歷史（跨 owner 404） |
| POST | `/api/tasks/:id/pause`／`resume`／`cancel` | 任務控制 |
| POST | `/api/workspaces/resolve` | 以 VS Code 資料夾綁定／建立隔離 workspace（重用或 local clone） |
| GET | `/api/tasks/:id/diff/file?path=` | HEAD 與工作樹前後內容（敏感檔／越界／二進位拒絕） |
| GET | `/api/tasks/:id/artifacts/:artifactId/content` | Artifact 文字內容 |
| GET | `/api/change-proposals?status=pending` | 審核佇列（限 owner） |

`cloneLocalRepository()` 現在把來源 absolute path 記在 workspace 的 `git_repository.sourcePath`（JSON，未新增欄位）；`resolveLocalRepository()` 只以該值重用，否則 provision＋clone。原始 checkout 只被 Git 讀取。

## 5. Webview 安全與模組化

- 檔案：`src/views/sidebar.js`（shell／CSP）、`media/js/app.js`、`media/js/dom.js`、`media/js/views/{chat,tasks,review,more}.js`、`media/sidebar.css`；沒有單一巨大 Webview。
- `validateMessage()` 白名單 20 種訊息，task／proposal／workspace／checkpoint／artifact ID 以 regex 驗證，文字上限 8000、URL 只允許 http(s)。
- 所有 Core／使用者資料以 `textContent` 或 DOM API 插入，不用 `innerHTML`；無遠端資源；style 只用本地 CSS。
- Extension 端動作（approve、resume checkpoint、cancel）一律 VS Code modal 確認；錯誤以 banner／notice 顯示，401 清除 cookie 並回到登入。
- `DiffProvider`／`ArtifactProvider` 使用 `comet-diff:`／`comet-artifact:` 虛擬文件，內容只存在 Extension 進程記憶體。

## 6. 測試與驗收

| 類別 | 指令 | 結果 |
|---|---|---|
| Core Stella／控制 | `node --test test/p5-9-stella-chat.test.js test/p5-9-task-control.test.js` | 14／14 |
| Core Workspace／Diff／Artifact | `node --test test/p5-9-workspace-resolve.test.js` | 4／4 |
| Core HTTP 契約＋完整 Coding 流程 | `node --test test/p5-9-stella-api.test.js` | 6／6（含 chat → resolve → prepare → proposal → approve → tests → diff → finalize） |
| Extension 專項 | `cd vscode-extension && npm test` | 34／34（api／state／messages／sidebar／controller／diffProvider） |
| Webview UI 互動 | `npm run ui:harness` 後開 `http://127.0.0.1:4173/test/ui/harness.html` | 實際 Chromium DOM：Chat 送出、Tasks 暫停、Review 核准、More 設定皆產生正確 postMessage |
| VSIX | `node scripts/build-vsix.js` | 34,242 bytes、5 commands、`comet.sidebar:webview`；解壓含 media／views |
| 安裝 | `code --install-extension … --force` | `project-comet.project-comet-stella@0.2.0` |
| 回歸 | P5.6 10／10、P5.7 API 6／6；完整套件 2046 tests／1990 pass／54 fail／0 cancelled／2 skipped | 32 個既有 UI 失敗＋22 個外部 3001 伺服器相關失敗（會隨伺服器狀態變動）；P5.9 新增測試 0 失敗 |

**NOT TESTED**：以使用者自己的 Core 帳密在 VS Code 內完成登入、Activity Bar 點擊、欄位輸入與 modal 核准（本次以 fake host／瀏覽器 harness 驗證同一 webview 程式與 controller）；真實模型推論；Discord live ingress。

## 7. 已知限制

- Change Proposal 仍是 Core 進程內 TTL store；Core 重啟後 Review 清單消失（D-2026-11-30-30）。Chat 對話已持久化。
- `resolveLocalRepository()` 對同來源的辨識依賴 `sourcePath`；P5.7 之前建立的 workspace 沒有此欄位，第一次開啟會再建一個隔離 clone（不刪除舊 workspace）。
- Extension 無 bundler／typecheck；以 `node --check`＋node:test＋VSIX 解壓驗證。
- Chat 不是 LLM 對話生成器；回覆是 deterministic 的意圖結果，正式模型對話屬 P5.8 Provider／P6 之後。
