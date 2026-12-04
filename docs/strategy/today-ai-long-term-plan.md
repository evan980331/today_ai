# Today AI 長期架構規劃

**文件角色**：跨 Agent（Cursor、OpenCode、未來本地 Worker、人工閱讀）共用的長期專案記憶。  
**不是**目前衝刺實作清單。目前開發計畫仍以根目錄 `PLAN.md` 與 `STATUS_REPORT.md` 為準。  
**狀態規則**：已驗證 ≠ 已實作 ≠ 規劃中 ≠ 待研究。討論中的構想不得寫成已完成。

| 欄位 | 本文件建立時的事實 |
|------|-------------------|
| 記錄日期 | 2026-10-31 |
| Git 分支 | `main`（領先 `origin/main` 6 commits，未 push） |
| HEAD | `6318b20d97a7ad1440abc2c9f70aeb42196147a9`（`6318b20 feat: add personal profile layer`） |
| 工作目錄 | 相對於 HEAD **髒的**：Local-First IDE、LINE Bridge、Task/Plan/Memory 等大量未 commit 變更 |
| 啟動方式 | `npm start` → `node src/server.js`（預設 `127.0.0.1:3001`） |
| ChatGPT 同步 | **沒有**自動化把本文件同步到 ChatGPT Project 的機制 |

相關入口（只放連結，不在此重複完整副本）：

- 目前重建計畫：[`PLAN.md`](../../PLAN.md)
- 目前狀態報告：[`STATUS_REPORT.md`](../../STATUS_REPORT.md)
- 決策紀錄：[`decision-log.md`](./decision-log.md)
- Agent 讀取規則：[`AGENTS.md`](../../AGENTS.md)
- LINE：[`docs/line-bridge.md`](../line-bridge.md)
- Worker：[`docs/agent-worker.md`](../agent-worker.md)
- 雲端／遠端（歷史與並列文件，非本階段核心）：[`docs/cloud-architecture.md`](../cloud-architecture.md)、[`docs/vercel-architecture.md`](../vercel-architecture.md)、[`docs/remote-access.md`](../remote-access.md)、[`docs/worker-windows.md`](../worker-windows.md)

---

## 1. Today AI 長期願景

Today AI 定位為 **Local-First Personal AI Operating Platform**：先在本機 Windows 上成為可信任的個人作業平台，再選擇性連到遠端同步與家用 AI Server。

長期目標（皆為願景，**未全部實作**）：

- 個人 AI 助理（對話、任務、記憶、工具）。
- 可自訂 Custom AI Worker，類似 Gemini Gems，但具備更多本地工具與電腦操作能力。
- 多 Worker 管理與協作。
- 本地資料庫、記憶與知識庫。
- 瀏覽器自動化。
- 獨立虛擬電腦環境。
- Windows 桌面操作（Host Computer Control）。
- Discord 遠端控制（未來主要遠端入口）。
- 本地模型優先，必要時使用雲端模型。
- 未來支援家用高效能 AI Server。

非目標（現階段與長期預設）：

- 不把整台 Windows 無限制權限預設交給 Worker。
- 不為每個 Worker 複製一套 Agent Runtime。
- 不把 Neon 當成本機主庫；不把 API Keys 明文同步到 Neon。
- 不宣稱已自動同步到 ChatGPT。

---

## 2. 現有架構與開發進度

狀態標記：

| 標記 | 含義 |
|------|------|
| 已驗證 | 有程式證據，且本輪或既有報告有對應測試／HTTP 驗證通過 |
| 已實作但未完整驗收 | 程式存在，測試不完整、環境限制、或瀏覽器 E2E／真實外部系統未跑 |
| 規劃中 | 本文件或討論已定方向，**程式尚未建立該能力** |
| 待研究 | 方向有興趣，尚未做成 Today AI 決策或未在本機驗證外部專案 |

`PLAN.md` 開頭「前端現狀」仍寫「無 Monaco／檔案樹」；同檔第 9 節與 `STATUS_REPORT.md` 則寫 IDE 已完成。**以後者與原始碼為準**，前者視為過期描述。

### 2.1 本輪重新確認的測試

於 2026-10-31 在工作目錄執行（含未 commit 變更）：

| 範圍 | 指令 | 結果 |
|------|------|------|
| 完整套件 | `npm test`（`node --test test/*.test.js`） | **tests 1675，suites 298，pass 1605，fail 47，cancelled 21，skipped 2**，退出碼 1 |
| LINE v1 + v1.1 | `node --test test/lineBridge.test.js test/lineBridge-v11.test.js` | **tests 51，pass 51，fail 0，skipped 0** |
| LINE + Relay 專項 | 9 個檔案（含 Postgres、契約、lifecycle、relay） | **tests 112，pass 111，fail 0，skipped 1** |

過期數字（**不要再當現況引用**）：`PLAN.md` 曾寫 tests 1563 / pass 1530 / fail 32。那是較早基準。

已知失敗檔案（與既有報告一致，本輪完整套件仍為 47 fail）：舊 Spaces UI 測試 vs 新 IDE、以及需即時伺服器／登入頻率限制的 `auth`／`integration`／`mcp` 等。**不得把 47 個失敗說成已修好。**

skipped=2 含 `test/lineBridgePostgres.test.js` 在未設定 `LINE_BRIDGE_TEST_DATABASE_URL` 時的明確 skip。

### 2.2 模組狀態表

| 項目 | 狀態 | 證據 | 限制 |
|------|------|------|------|
| Local IDE | 已實作但未完整驗收 | `public/index.html`、`public/app.js` 含檔案樹、分頁、下方面板；`STATUS_REPORT` 記過 HTTP 工作流 | 完整瀏覽器 E2E 仍列待辦；部分舊 UI 測試失敗 |
| Monaco Editor | 已實作但未完整驗收 | CDN `monaco-editor@0.50.0`；`initMonaco()` | 離線不可用；非本地打包 |
| File Explorer | 已實作但未完整驗收 | `src/routes/filesystem.js` + 前端檔案樹 | 限 `WORKSPACE_ROOT` 沙盒 |
| Terminal | 已實作但未完整驗收 | 前端 `#terminal-input` → `POST /api/command/execute` | **不是**完整 PTY／互動式 shell；僅 allowlist 指令 |
| Git Integration | 已驗證（服務層／路由） | `src/services/gitService.js`、`src/routes/git.js`、`test/git-integration.test.js`；STATUS_REPORT HTTP status/diff | 瀏覽器面板深度 E2E 未作為完整驗收 |
| Test Runner | 已實作但未完整驗收 | `src/services/testRunnerService.js`、`src/routes/test.js` | 偵測 npm test／pytest／unittest；真實 `npm` 在部分環境未安裝 |
| Agent Chat / SSE | 已驗證（後端契約） | `src/routes/stream.js` `POST /api/chat/stream`；前端 `fetch` SSE | 舊 Spaces 對話測試大量失敗；真實 OpenCode 常以 `MOCK_OPENCODE` 測試 |
| Agent Orchestrator | 已驗證 | `src/services/agentOrchestrator.js`；LINE adapter 與多項 agent 測試 | process-local 任務 Map，重啟後執行中任務遺失 |
| Background Tasks | 已實作但未完整驗收 | `backgroundExecutionService.js`／`backgroundExecutionWorker.js`；`src/server.js` 啟動時 recover | 依賴 Neon／記憶體 store 組態；跨重啟完整驗收未宣告完成 |
| Task Queue | 已實作但未完整驗收 | `taskQueueService.js`、`test/task-queue.test.js`；Neon `agent_task_queue` 或記憶體 | 與 LINE 佇列是不同系統 |
| Checkpoint | 已驗證（服務＋路由） | `agentCheckpointService.js`、`src/routes/checkpoints.js`；code-agent／checkpoint 測試 | 詳情 UI 仍「部分」 |
| Workspace | 已驗證 | `workspaceService.js`／`workspaceStore.js`；隔離腳本與測試 | 根目錄由 `WORKSPACE_ROOT` 驅動 |
| Filesystem Sandbox | 已驗證 | `src/services/filesystem/sandbox.js`；security-verify 路徑穿越拒絕 | 不是整機檔案系統 |
| Permission System | 已驗證（工具核准閘） | `src/agent/permission.js`；change_apply 需 `approval: 'approved'` | 不是 Discord／Worker 權限白名單 |
| MCP | 已實作但未完整驗收 | `opencode.json` 的 github／gmail／calendar；`workerMcpConfig.js`；`test/mcp.test.js` 等 | **完整套件中 mcp 測試仍可能因伺服器／頻率限制失敗**；Playwright MCP **未**接入 |
| Neon PostgreSQL | 已實作但未完整驗收 | `src/db/db.js` `@neondatabase/serverless`；health 可報 `db: connected` | LINE PG 整合測試因隔離 DB 憑證缺口 **未執行**；無 DATABASE_URL 時降級記憶體 |
| LINE Bridge | 已實作但未完整驗收 | 見第 3 節 | 真實 LINE E2E 未驗證；Relay **未部署** |
| SQLite | **已驗證（P1 + P1.5）** | `src/db/sqliteDb.js`（WAL/FK/交易）、`sqliteMigrator.js`、`001` + `002` migrations、`sqliteRepositories.js`、`sqliteStorageAdapters.js`、`sqliteBackupService.js`；P1.5 專項 55/55 | 本機唯一寫入權威；Neon 僅為 P7 的非同步同步目標 |
| Discord | 規劃中 | `src/` **無** discord 模組 | **不得宣稱已完成** |
| Windows 全桌面控制 | 規劃中 | 現有能力停在 Workspace 沙盒＋allowlist 指令 | **不得宣稱已完成** |
| Custom Worker Platform（Gems 式） | 規劃中 | 現有 `agentWorker.js`／`routes/workers.js` 是 OpenCode Worker 生命週期，掛在 `workerServer.js`，**不是**可設定 System Prompt／KB 的 Custom Worker | 見第 5 節 |
| 既有 Memory 層 | 已實作但未完整驗收 | `memoryService.js` 等：scope 為 global／workspace／conversation／task，存 Neon 或記憶體；**無** embedding／FTS5 | 與第 6 節規劃的四層＋Worker 隔離 **不完全相同** |

### 2.3 M3 與 HEAD 說明

- **HEAD `6318b20`**：已用 `git rev-parse HEAD` 於 2026-10-31 重新確認。其後工作目錄有大量未 commit 檔案，執行中的產品行為以工作目錄為準，不是純 HEAD tree。
- **M3-D1**：`PLAN.md`／`STATUS_REPORT.md` 標記為本批「安全收尾、測試統計校正與 PostgreSQL 整合驗收」。**部分完成**：測試統計與 Relay 安全測試有跑；**PostgreSQL 整合測試未跑**；公開 Relay **未部署**；真實 LINE E2E **未驗證**。
- P0（Roadmap）= 完成目前 M3 重建驗收，見第 9 節。

---

## 3. 通訊系統規劃

原則：**LINE 與 Discord 共用同一套 Core（`agentOrchestrator` + 現有沙盒／權限）**，只換 Adapter。不為遠端入口再寫一套 Agent Runtime。

### 3.1 LINE（現況 + 轉換策略）

現況：

- LINE Bridge v1／v1.1 程式在工作目錄：`src/routes/line.js`、`lineRelay.js`、`lineClient.js`、`lineConnector.js`、`lineAgentAdapter.js`、`src/relayApp.js`。
- 2026-10-31：`lineBridge` + `lineBridge-v11` **51/51 通過**（記憶體佇列 + MOCK OpenCode + 假 LINE Client）。
- 專項 112：111 pass、1 skip（`LINE_BRIDGE_TEST_DATABASE_URL` 未設）。
- PostgreSQL `claimLineMessage`／`FOR UPDATE SKIP LOCKED` **已寫在程式**，真實 SQL 路徑 **未在隔離測試庫執行**。
- 真實 LINE Channel、公開 HTTPS Webhook、E2E：**未驗證**。Connector 預設關閉（`LINE_CONNECTOR_ENABLED`）。

轉換策略：

- Discord 成為未來**主要**遠端控制入口後，**保留 LINE Adapter 與既有程式**，不直接刪除。
- 新通訊通道只新增 Adapter，呼叫同一 Orchestrator。
- LINE 所依賴的公開 Webhook／Tunnel／Domain，**不是** Discord 路徑的前提。

### 3.2 Discord（規劃中，未實作）

規劃：

- 主要遠端控制入口。
- Discord Bot **Gateway WebSocket**（收事件），不依賴公開 Webhook。
- **不要求** Cloudflare Tunnel 或 Domain 才能運作（Bot 對 Discord 出站連線即可）。
- 實作 Discord Adapter，整合既有 Agent Orchestrator。
- Slash Commands、Thread、附件、任務狀態與通知。
- 使用者／Guild／Channel 權限白名單。
- 斷線重連與重複訊息防護。

未做：無 `discord.js`（或同等）依賴、無 bot token 流程、無 Adapter 檔。

---

## 4. Local Database 規劃

**決策（規劃，尚未實作切換）：**

| 角色 | 技術 | 狀態 |
|------|------|------|
| Local Primary Database | **SQLite (WAL)** | **已完成（P1 + P1.5，2026-11-06）**：Task／Workspace／Checkpoint 預設寫入 SQLite；`data/todayai_local.db` 為本機主庫 |
| Remote Sync / Backup / Future Multi-device | **Neon PostgreSQL** | 非同步同步目標；P1.5 僅建立 `sync_outbox`（同交易冪等寫入），**P7 才實作 Sync Worker**，目前無雙向同步，也無雙主寫入 |

規劃工作（前五項已於 P1／P1.5 完成；其餘仍屬 P7 規劃）：

- SQLite 初始化與 Migration。
- Repository／Database Adapter（讓現有 Workspace、Checkpoint、Task、Memory、LINE 表可對接，**不可直接破壞**現有功能）。
- WAL 模式與交易管理。
- 本機備份與還原。
- Outbox Sync Engine。
- 同步衝突處理。
- 離線操作。
- Neon 遠端同步。

預計資料表（目標模型，**不是**現有 Neon schema 的完整清單）：

`workers`、`worker_versions`、`worker_prompts`、`prompt_versions`、`worker_tools`、`worker_permissions`、`global_memories`、`worker_memories`、`knowledge_bases`、`knowledge_documents`、`conversations`、`messages`、`tasks`、`task_runs`、`tool_executions`、`sync_outbox`、`sync_metadata`。

現有 Neon／記憶體已有（遷移時必須保留語意）：`chat_logs`、`agent_sessions`、`auth_*`、`workspaces`、`agent_checkpoints`、`agent_tasks`、`agent_task_queue`、`agent_memories`、LINE 的 `line_messages`／`line_connectors` 等。以 `src/db/db.js` 與各 `*Store` 為準。

**API Keys 不得明文同步至 Neon。** 憑證僅環境變數或本機受保護存放。

---

## 5. Custom Worker Platform

規劃中的產品能力：每個 Worker 可獨立設定，但 **共用 Agent Runtime**，不為每個 Worker 建立獨立應用程式。

可設定項：

- 名稱與描述
- System Prompt
- Prompt 版本
- Model Provider
- Model ID
- Temperature／Token 限制
- MCP Tools
- 工具權限
- Knowledge Base
- Memory Scope
- Workspace
- 執行環境（Workspace／VM／Host，見第 7 節）

Prompt 組合層級（執行時由近到遠或文件後續實作順序決定，需可審計）：

1. Global Instructions  
2. Worker Instructions  
3. Memory  
4. Knowledge  
5. Task Instructions  
6. Tool Instructions  

保留執行快照與歷史版本；支援複製、匯出、匯入、回復。

與現況的差異（避免混淆）：

- 現有 `src/services/agentWorker.js`：為一次執行隔離 OpenCode Server（workspace + 動態埠）。
- 現有 `src/routes/workers.js`：掛在 `workerServer.js` 的遠端 Worker HTTP API，**未**掛進主 `src/app.js`。
- **沒有** Worker 級 System Prompt 版本庫、KB 綁定 UI、或 Gems 式管理介面。

---

## 6. Memory 與 Knowledge Base

### 6.1 規劃的四層記憶

| 層 | 用途 | 隔離 |
|----|------|------|
| Global Memory | 跨 Worker 的使用者層事實／偏好 | 全平台，仍受 owner 約束 |
| Worker Memory | 單一 Worker 私有 | 其他 Worker 預設不可讀 |
| Project Memory | 綁定 Workspace／專案 | 專案範圍 |
| Conversation Memory | 單次對話 | 對話結束後可升層或過期 |

不同 Worker 必須遵循權限隔離。

### 6.2 現況（勿與規劃混為已完成）

`memoryService.js` 已有 persistence primitive：scope = `global` | `workspace` | `conversation` | `task`，Neon `agent_memories` 或記憶體；**無 embeddings、無向量搜尋、無 Worker scope**。另有 retrieval／consolidation／habits／preferences／profiles／personalization 服務——仍是 Neon／記憶體，不是 SQLite FTS5 知識庫。

### 6.3 Knowledge Base（規劃中）

預計支援：本機文件、PDF／DOCX／TXT、Chunking、SQLite FTS5、Embedding、向量搜尋、文件引用與來源追溯。

原始文件放本機檔案系統；SQLite 保存索引與 metadata。

---

## 7. Computer Use 與獨立電腦環境

必須區分四件事：**Workspace**、**Browser Automation**、**Virtual Machine**、**Host Computer Control**。預設最小權限。

| 層級 | 名稱 | 內容 | 今日狀態 |
|------|------|------|----------|
| Level 1 | Workspace | 指定工作區、File System、Terminal（allowlist）、Git、測試 | **部分已實作**（沙盒內） |
| Level 2 | Virtual Computer | 獨立 Linux VM、獨立瀏覽器、獨立軟體、每 Worker 可不同環境、暫停／恢復／重建 | **規劃中**。`Dockerfile.worker` 存在但文件寫明未在 Windows 開發主機 build 驗證 |
| Level 3 | Windows Host Control | 螢幕擷取、滑鼠鍵盤、開啟桌面程式、瀏覽器與其他應用、遠端監看 | **規劃中／待研究**。本 repo **沒有** desktop control 實作 |

瀏覽器自動化（Playwright MCP 等）屬獨立軌道，見 P5；**不是** Level 3。

---

## 8. GitHub 外部專案研究紀錄

以下整理自產品討論與公開 README。**本 Repository 未把任一專案接入 Today AI，也未在本機跑通其完整功能。** 公開 README 宣稱的能力 ≠ Today AI 已驗證。

| 專案 | URL | 公開描述的核心功能 | 可用於 Today AI 的模組方向 | 直接整合？ | 僅架構參考？ | Windows | 本 repo 驗證 |
|------|-----|-------------------|---------------------------|-----------|--------------|---------|--------------|
| Graphify | https://github.com/safishamsi/graphify | 程式碼／文件知識圖譜（tree-sitter，非向量 RAG） | 專案理解、查詢子圖、給 Agent 的程式脈絡 | 不建議整套搬進 Express 核心；P5 評估 CLI／輸出 `graph.json` | 是（知識層） | **未在本機驗證** | 未驗證 |
| OpenMausBot / MausBot | https://github.com/milind-soni/OpenMausBot | 多 bot、Local VM、host control 需 opt-in；Windows 文件提到 Podman | 多 Worker、獨立環境、權限 broker | 不建議整套替換 Today AI | 是 | 文件宣稱桌面殼含 Windows；Local VM 細節**未在本機驗證** | 未驗證 |
| Open Interpreter | https://github.com/openinterpreter/openinterpreter | Agent runtime、sandbox、本機／雲端模型 | Computer Use 迴圈、權限、模型切換 | 不建議替換現有 Orchestrator／OpenCode 路徑 | 是 | 公開安裝指令含 Windows；**未在本機驗證** | 未驗證 |
| Interpreter Workstation | https://github.com/openinterpreter/interpreter-workstation | 獨立工作環境／桌面殼 | Level 2 工作站 UX、政策 | 不整套搬移 | 是 | 公開 release 含 Windows 包；**未安裝驗證** | 未驗證 |
| Playwright MCP | https://github.com/microsoft/playwright-mcp | MCP 瀏覽器自動化（accessibility snapshot） | 瀏覽器工具，經現有 MCP 設定接入 | **可評估模組整合**（P5），不是現在已接 | 部分 | Node 生態通常可在 Windows 跑；**本 repo 的 `opencode.json` 尚未列出** | 未驗證 |
| CUA | https://github.com/trycua/cua | Computer-use driver、Spaces／sandbox | Level 2／3 隔離與桌面驅動 | 不盲目整套搬移；P6 研究 | 是 | 公開有 Windows driver 安裝；Spaces／VM **未在本機驗證** | 未驗證 |
| Jarvis 相關 | 多名：例如 https://github.com/isair/jarvis 、https://github.com/ONEPUNCHMAN411/Jarvis 、https://github.com/PersonalJarvis/PersonalJarvis | 語音、記憶、桌面／瀏覽器、MCP 等（各 repo 不同） | 產品範圍對照、權限與記憶 UX | **否**（同名專案混雜，禁止未審就依賴單一 Jarvis） | 是 | 各 repo 宣稱不同；**全部未驗證** | 未驗證 |

原則：採**模組研究**，不整套搬移；接入前必須在 Windows 開發主機做針對性驗證並更新本表。

---

## 9. 正式開發 Roadmap

本節是**長期順序**。目前衝刺仍以 `PLAN.md` 的 M3 收尾為先。完成本文件任務後**不得自行開始 P1 實作**。

### P0 — 完成目前 M3 重建驗收

- **目標**：穩定 Local-First 核心與 LINE Bridge 邊界；校正測試與文件；不引入 SQLite／Discord。
- **依賴**：現有工作目錄實作。
- **完成條件**：M3 範圍內行為可說明；已知失敗與 skip 誠實記錄；PG 整合要嘛在隔離庫跑過，要嘛明確維持「未執行」；Relay 若未部署則保持「未部署」。
- **測試**：完整套件回歸；LINE 專項；不把 skip 當 pass。
- **現況**：部分完成（見 §2.3）。

### P1 — SQLite Local Database Foundation

- **目標**：本機主庫、migration、adapter、WAL、備份；既有 Workspace／Checkpoint／Task 資料不丟。
- **依賴**：P0 足夠穩定；不改 `.env` 秘密策略。
- **完成條件**：無 Neon 也能完成本機核心路徑；有 Neon 時不破壞現有表。
- **測試**：migration、交易、備份還原、與現有服務的契約測試。
- **現況**：**已完成（P1 2026-11-01；P1.5 2026-11-06；roadmap P2 執行引擎 2026-11-06）**。SQLite 為本機唯一寫入權威，核心變更與 Outbox 同交易，具 Backup／Restore、啟動 Recovery；另有正式 Task／TaskRun／Session 狀態機、SessionManager（context 預算與 rollover）、Checkpoint v1 契約與跨 Session 延續、Handoff、SQLite 佇列（lease／依賴／重試／防重複）與 checkpoint-aware resume。
- **仍明確未做（後續階段）**：Memory／FTS5（roadmap P3）、Worker Registry／Model Router（roadmap P4）、Discord（本檔 P2）、KB／RAG（P6）、Sync Worker／衝突仲裁（P7）、Computer Use（P8）；模型載入卸載與 GPU／VRAM 監控、真實 OpenCode 模型 E2E 未驗收。

### P2 — Discord Adapter

- **目標**：Gateway Bot、白名單、重連、去重、任務通知；LINE Adapter 保留。
- **依賴**：P0 的 Orchestrator 契約；P1 建議先有，但 Adapter 本身不應綁死尚未遷移的表。
- **完成條件**：無公開 Webhook／Tunnel 可從允許的 Discord 頻道驅動同一 Orchestrator。
- **測試**：契約測試（mock gateway）、權限拒絕、重複訊息、斷線。
- **現況**：規劃中。

### P3 — Custom Worker + Prompt Management

- **目標**：Worker 設定、prompt 版本、共用 Runtime、匯出／匯入／回復。
- **依賴**：P1 資料表；現有 Orchestrator。
- **完成條件**：兩個 Worker 不同 prompt／工具／workspace，同一 Runtime。
- **測試**：版本 CAS、權限、快照還原。
- **現況**：規劃中。

### P4 — Memory / Knowledge Base

- **目標**：四層記憶、Worker 隔離、本機文件索引（FTS5，其後 embedding）。
- **依賴**：P1、P3。
- **完成條件**：引用來源可追溯；Worker 讀不到未授權記憶。
- **測試**：隔離、chunk、搜尋品質基線（先 FTS，向量另測）。
- **現況**：僅有 Neon memory primitive，非本階段完成。

### P5 — Graphify 與 Playwright MCP 整合

- **目標**：可選接入 Graphify 輸出與 Playwright MCP，作為工具而非新 Runtime。
- **依賴**：MCP 設定路徑；P3 工具權限。
- **完成條件**：Windows 上可重現的最小整合測試；失敗時功能可關閉。
- **測試**：MCP 啟用／停用、瀏覽器沙盒範圍、圖譜產出不寫入秘密。
- **現況**：待研究／規劃；**未整合**。

### P6 — Virtual Computer / Computer Use

- **目標**：Level 2 VM 與審慎的 Level 3；最小權限。
- **依賴**：P3 執行環境欄位；外部專案研究結論。
- **完成條件**：預設不能控 Host；Host 需明確 opt-in。
- **測試**：隔離逃逸、暫停／恢復、權限拒絕。
- **現況**：規劃中。

### P7 — Neon Sync / Backup / Remote Control 完善

- **目標**：Outbox 同步、衝突、多裝置、遠端控制完善；API Keys 不同步。
- **依賴**：P1；遠端入口（P2）穩定。
- **完成條件**：離線可作、上線可同步；衝突可解釋。
- **測試**：衝突、部分失敗重試、秘密掃描（不得出現在 Neon 列）。
- **現況**：Neon 已當主遠端 DB，**不是**本階段描述的 sync engine。

---

## 10. 跨 Agent 記憶規則

1. 做架構調整、功能開發或重大規劃前，先讀本文件與 `decision-log.md`。
2. 重大決策變更寫入 `decision-log.md`，再視需要改本文件 Roadmap 狀態。
3. 階段完成後更新第 9 節狀態；**不得**把規劃標成已完成。
4. 完整規劃只保留在本檔；`AGENTS.md`／`PLAN.md` 只放連結與極短指引。
5. OpenCode／未來本地 Worker：啟動時應能讀到根目錄 `AGENTS.md`（`codeContextService` 已把 `AGENTS.md` 列為重要檔）。**尚未**做獨立的「Worker 啟動載入器」。
6. ChatGPT：把本檔與 `decision-log.md` **手動**加入 Project 知識。**沒有**自動同步。
7. 新增功能時核對是否符合：共用 Runtime、SQLite 主庫方向、Discord 為未來主遠端入口、最小權限 Computer Use。

### P3 現況（2026-11-06）

- Project Memory 已落地於 SQLite：`memory_entries`（Global／Project／Task、provenance、CAS、candidate→verified/contested→deprecated）、`memory_fts`（FTS5，中英文檢索）、`memory_conflicts`（人工覆核）。
- Context 引擎：可插拔 tokenizer 估算、五段配置、六階降級（去冗餘→壓縮 tool output→摘要歷史→檢索記憶→checkpoint/session rollover→拆分/交接）；snapshot 重用 P2 `session_snapshots`，與 Checkpoint／Handoff 串接。
- Orchestrator／Worker：`TaskExecutionEngine` 在 attempt 前 retrieval + budget 注入 prompt，attempt 後把 worker `memoryCandidates` 寫成 candidate；不同 Worker／Model／Session 共用同一 Project Memory。
- 尚未完成：向量檢索（P6）、Neon Sync（P7）、P4 Worker Registry／Model Router；真實模型與 GPU 實測 NOT TESTED。

### P3.1 現況（2026-11-06）

- 硬體與模型規格已從程式碼移到 `config/ai-profiles.json`：預設 12GB 產能規劃（保留 OS 與安全邊際，實際可用 10240 MiB），開發機 MX330 僅作為 probe 對照、不作為部署依據。
- Context 視窗由 Model Profile 決定，不由 VRAM 推算；VRAM Budget 只決定模型能否常駐，並以 durable lease 表示 worker↔model 佔用。
- 中文檢索以離線 bigram 實作（無外部分詞服務），文件明確標示 lexical、非向量／語意搜尋。
- 跨 Session 記憶、候選驗證、handoff 記憶引用與失敗／重試的去重皆已整合驗收；未進入 P4，也未進行真實模型推論。

### P4 現況（2026-11-07）

- Worker Registry、Model Router、Worker Orchestrator 已落地（`src/services/worker/`），Worker 與 Model Provider 分離：Worker 只宣告能力、任務類型、工具 allow-list 與模型 ladder。
- Model Router 依任務類型、能力、工具、Context（取自 Model Profile）、成本與 VRAM 選擇模型，支援 fallback；耗盡時可排隊或明確阻擋，不默默使用未宣告模型。
- GPU Lifecycle 已接入派遣：preflight → lease → load／reserve，失敗與結束一律在 `finally` 釋放，`unloadAfter` 可卸載；多 Worker 不會重複載入同一模型或超額分配。
- Orchestrator 只決定 Worker／模型／資源與結果評估（complete／retry／escalate／handoff）；Task 狀態、Checkpoint、Handoff、Project Memory 仍屬 TaskExecutionEngine。重複派遣以 CAS 阻擋。
- 資料層：`workers`、`worker_versions`、`worker_dispatches`（migration 005）；正式庫 version 5。
- 尚未完成：真實 Ollama／vLLM／雲端 Provider 推論、真實 GPU 量測（NOT TESTED）；P5 通訊層與 P6 向量檢索未開始。

### P4.1 現況（2026-11-08）

- 正式入口已有單一決策點：Chat／Task／Plan 皆可經 `EntryDispatch` 選擇 Worker、Model 與資源；三個入口以 `TASK_ENTRY_*` 獨立切換 `off`／`shadow`／`on`，預設全部 `off` 以維持相容。
- Chat 在 `on` 模式下以 Task 形式進入 `TaskExecutionEngine`（需明確 workspace）；Task 在 `on` 下由 Orchestrator 派遣；Plan 在 worker 啟動前完成路由與歸屬，Step 執行仍由背景 worker 獨佔，避免雙重 claim。
- Shadow 只比較不執行；legacy fallback 僅允許尚未 claim 且仍 pending 的 Task；重複派發以 active queue、Task CAS 與 queue unique index 阻擋。
- 尚未完成：Chat 若無 workspace 只能安全回退 legacy；Plan Step 仍由 Plan worker 而非 TaskExecutionEngine 執行；真實模型／GPU 未驗收。

### P5 現況（2026-11-08，本機可測完成）

- Discord 與 LINE 共用同一個平台無關 `GatewayCore`：授權綁定、事件 Idempotency、Chat／Task 分流、Project／Workspace、控制、Proposal、Artifact 都在 Core，平台 adapter 只做 transport。
- Discord 同時支援 HTTP Interactions（Ed25519）與持久性 WebSocket（Identify／Heartbeat／READY／RESUMED／Reconnect／Invalid Session）；一般訊息走 `dispatchChat`，明確 Task 指令走 `EntryDispatch.dispatchTask`。
- 狀態由既有 Task／Run／Queue／Lease／Session／Checkpoint／Handoff／Event／Artifact 組成，單一訊息 Edit＋節流；重啟可恢復 watcher。Binding 管理有 API／CLI、Bootstrap、owner／viewer、Audit；Project／Workspace 可切換但不改既有 Task 歸屬。
- Proposal 有 Embed＋按鈕；Artifact 有簽名短效下載與 path／secret 防護。正式庫已升至 version 7（34 tables）。
- 尚未完成：真實 Discord Token／Endpoint／WebSocket 未驗證（NOT TESTED）；`MESSAGE_UPDATE`／`MESSAGE_DELETE` 未處理；Thread 需在該 thread channel 建立 binding；`dispatchChat` 同步等待可能超過 HTTP interaction 3 秒；Plan Step 不遷入 Engine（依指示）；真實模型／GPU 未驗收。
