# Today AI Architecture v2.2 — 正式開發 Roadmap (P0～P11)

> **文件角色**：Today AI 長期開發全階段路徑圖、依賴關係、驗收條件（DoD）與風險控制規格書（v2.1 校正版）。  
> **重要約束**：**目前僅規劃至本藍圖發布與審查，嚴禁在本次任務直接開始 P1 實作。**

---

## 1. 總體階段路線概覽

```
+-----------------------------------------------------------------------------------+
| P0: 重建驗收與穩定化 (Reconstruction Stabilization)                                 |
| - 歸納 47 個既知失敗、測試事件與案例校正、建立可信基準、鎖定工作目錄               |
+-----------------------------------------------------------------------------------+
                                          │
                                          ▼
+-----------------------------------------------------------------------------------+
| P1: Local-First 儲存基石 (Local-First Persistence Foundation)                      |
| - SQLite WAL、11 張核心表 + P1.5／P2 additive 表（共 16 張核心表）、Repository/Adapter、狀態機、Session／Handoff／Queue、離線與恢復驗收 |
+-----------------------------------------------------------------------------------+
                                          │
                                          ▼
+-----------------------------------------------------------------------------------+
| P2: Session 與執行引擎 (Session & Execution Engine)                               |
| - Task / TaskRun / Session 狀態機、CAS Checkpoint、單 Worker 跨 Session 恢復      |
+-----------------------------------------------------------------------------------+
                                          │
                                          ▼
+-----------------------------------------------------------------------------------+
| P3: Project-Centric 記憶與 Context 引擎 (Memory & Context Engine)                 |
| - Project 範圍記憶、三態驗證、FTS5 全文索引、Token 預算調度、Context Snapshot     |
+-----------------------------------------------------------------------------------+
                                          │
                                          ▼
+-----------------------------------------------------------------------------------+
| P4: 自訂 Worker 平台與動態路由 (Custom Worker Platform & Model Router)              |
| - Worker 註冊表、Model Profile、動態分流與 Fallback 策略、工具權限閘門             |
+-----------------------------------------------------------------------------------+
                                          │
                                          ▼
+-----------------------------------------------------------------------------------+
| P5: 通訊與介面擴展 (Interface & Communication Layer)                               |
| - VS Code Extension API、Discord Gateway 長連線 Bot、保留 LINE Bridge             |
+-----------------------------------------------------------------------------------+
                                          │
                                          ▼
+-----------------------------------------------------------------------------------+
| P6: 專案知識庫與多模態檢索 (Knowledge Base & Multimodal RAG)                       |
| - 本地文件解析 (PDF/DOCX/Code)、語意 Chunking、本地向量嵌入檢索 (Vector Search)   |
+-----------------------------------------------------------------------------------+
                                          │
                                          ▼
+-----------------------------------------------------------------------------------+
| P7: Neon 遠端同步與多端備份 (Neon Sync & Disaster Recovery)                        |
| - Outbox 背景同步器、衝突仲裁、離線操作無縫合併、不含敏感資訊之雲端冷備份         |
+-----------------------------------------------------------------------------------+
                                          │
                                          ▼
+-----------------------------------------------------------------------------------+
| P8: MCP 與整合平台 (MCP & Integration Platform)                                    |
| - 統一 MCP 管理、OAuth／API Key 設定精靈、Connector 自動安裝、工具權限治理         |
+-----------------------------------------------------------------------------------+
                                          │
                                          ▼
+-----------------------------------------------------------------------------------+
| P9: Repository 與 Extension 生態 (Repository & Extension Ecosystem)                |
| - 專案模板／Repo 市集、Extension 發佈與相容性、零手動 onboarding                  |
+-----------------------------------------------------------------------------------+
                                          │
                                          ▼
+-----------------------------------------------------------------------------------+
| P10: 受控電腦操作 (Computer Use & Desktop Automation)                              |
| - Playwright MCP 瀏覽器代理、隔離 VM 執行站、Windows Host Control (明確 Opt-in)    |
+-----------------------------------------------------------------------------------+
                                          │
                                          ▼
+-----------------------------------------------------------------------------------+
| P11: 自主 Agent (Autonomous Agent)                                                 |
| - 長期目標、排程、自我評估、預算與人工監督；不得繞過既有審核閘門                  |
+-----------------------------------------------------------------------------------+
```

---

## 2. 階段詳細規劃與驗收條件（DoD）

### P0 — 重建驗收與穩定化（Reconstruction Stabilization）
- **主要目標**：
  - 封裝既有 M3 重建成果，徹底核對測試報告中「47 個失敗 Test Case」與「78 行錯誤堆疊」之矛盾。
  - 確立現有測試基線，鎖定未提交工作目錄，維持 LINE Bridge 專項測試（111 pass / 1 skip）。
  - 發布 Architecture v2.1 正式規格族群。
- **前置條件**：無。
- **實作範圍**：Markdown 文件整理與測試核對腳本執行。
- **驗收條件（DoD）**：
  - [x] 無新增之測試回歸（保持既有基準）。
  - [x] 無修改 Runtime 核心代碼。
  - [x] 測試失敗數字矛盾已查清並詳細記錄於文件與報告。
- **不包含項目**：修改業務代碼修復既知失敗；啟動 P1 開發。

---

### P1 — Local-First 儲存基石（Local-First Persistence Foundation）
- **主要目標**：
  - 引入 SQLite 作為本機主要資料庫，取代對 Neon 的即時強依賴。
  - 建立 11 張核心基礎表：`projects`, `workspaces`, `tasks`, `task_runs`, `task_dependencies`, `task_events`, `sessions`, `task_run_sessions`, `checkpoints`, `sync_outbox`, `sync_metadata`。
  - 實作 Repository Adapter 層，使現有服務無縫切換儲存後端。
- **前置條件**：P0 驗收完成。
- **狀態**：**P1 完成（2026-11-01）；P1.5 整合完成（2026-11-06）**
- **實作範圍**：
  1. 安裝並配置 `better-sqlite3`（SQLite 3.53.4），啟用 WAL 模式。
  2. 編寫輕量 Migration 工具（`src/db/sqliteMigrator.js`）與 `001_p1_core_schema.sql`。
  3. 實作完整 Repository Layer（`src/db/sqliteRepositories.js`）。
  4. 實作 Storage Adapter（`src/services/sqliteStorageAdapters.js`）與重啟恢復（`src/services/sqliteRecoveryService.js`）。
  5. 整合至 `agentOrchestrator.js` 與 `src/server.js`。
  6. 實作離線核心功能驗收測試（`test/offline-acceptance.test.js`）。
- **驗收條件（DoD）**：
  - [x] 在完全移除 `DATABASE_URL` 環境變數下，本機能順利完成：建立 Project、建立 Workspace、建立 Task、建立 TaskRun、建立 Session、M:N 綁定、保存 Checkpoint、CAS 更新、記錄 TaskEvent，重啟後資料完全持久化。
  - [x] 服務重啟能偵測被中斷之 running 任務，標記為 blocked 並記錄審計日誌。
  - [x] 現有後端單元測試保持不破壞（LINE Bridge 保持 51/51 通過）。
- **明確不包含項目**：
  - **不包含** LINE / Discord 的離線驗收（遠端通道依賴各自外部網絡）。
  - **不包含** 雲端 Auth（`auth_sessions` 仍保持 Neon/環境變數）。
  - **不包含** Neon Outbox 即時發送（P7 實作，P1 僅記錄 Outbox 表）。

### P1.5 — SQLite Local-First 整合（Single Write Authority）
- **主要目標**：把 P1 的「影子寫入」改成本機唯一寫入權威，並補齊交易、錯誤治理、備份與基本恢復。
- **狀態**：**已完成（2026-11-06）**
- **實作範圍**：
  1. `TaskService.default()`／`WorkspaceService.default()`／`AgentCheckpointService.default()` 一律 SQtLite store；移除 Neon 自動切換與記憶體 fallback。
  2. `002_p1_5_integration.sql`（additive only）：`agent_checkpoints` 表、`workspaces.owner_id/session_id`、`sync_outbox` 仵等鍵與租約欄位。
  3. Adapter 改為 repository-backed mapping：移除假 Task／假 Workspace／`proj_default`／硬編 `D:\workspaces\`／`workspaceId:null`，`conversationId` 真正進 SQL 過濾。
  4. `orchestratorPersistence.js`：Task／TaskRun／Session／Event／Outbox 同交易；移除 raw SQL 影子寫入與 `catch (err) {}`。
  5. `sqliteUnitOfWork.js` + `domainErrors.js`：交易邊界、Outbox 仵等鍵、統一錯誤分類與 HTTP 映射。
  6. `sqliteBackupService.js`：`VACUUM INTO` 快照、integirty/版本驗証、pre-restore 快照、retention；`sqliteRecoveryService.js`：仵等 recovery + run 粒度 resume。
- **驗收條件（DoD）**：
  - [x] 11 張 P1 核心表 + 1 張 P1.5 表；WAL、FK、migration、integrity 均正常。
  - [x] 核心寫入與 `sync_outbox` 同交易（Task／TaskRun／Checkpoint／Workspace）。
  - [x] 無 `DATABASE_URL` 可完成 Task／TaskRun／Session／Checkpoint 完整流程。
  - [x] 硬崩潰（child process `exit(1)`）後可找回 Task/TaskRun/Session/Checkpoint 並 resume 成新 attempt。
  - [x] Backup／Restore（含 integrity、FK、schema version、CAS version 驗証）。
  - [x] P1.5 專項 55/55；完整套件 1746 tests / 1676 pass / 47 fail（與歷史基準同 6 個既知檔案）/ 21 cancelled / 2 skipped。
- **明確不包含項目**：P2 狀態機／Session Manager／Handoff、P3 Memory／FTS5／Context Snapshot、P4 Worker Registry／Model Router、P5 Discord、P6 KB／RAG、P7 Sync Worker／衝突仲裁、P8 Computer Use。Resume 僅 run 粒度，不支援從任意步驟中途續跑。


---

### P2 — Session 與執行引擎（Session & Execution Engine）
- **主要目標**：嚴格分離 Task／TaskRun／Session，建立可持續執行、可跨 Session 延續、可交接與可恢復的任務引擎。
- **狀態**：**已完成（2026-11-06）**；單 Worker 流程完整，多 Worker 以「佇列 + handoff」支援任務拆分與結果回收。
- **實作範圍**：
  1. `src/services/engine/taskStateMachine.js`：Task／TaskRun／Session 生命週期與合法轉移（Task 有效狀態含 waiting_approval／paused，存 `metadata_json.workflowStatus`）；非法轉移於寫入前拒絕。
  2. `sessionManager.js`：create／start／pause／resume／interrupt／complete／fail／cancel／expire／destroy、Session↔TaskRun M:N、context 用量與上限、`session_snapshots`、`rollover()`（`parent_session_id`，Task 不動）。
  3. `checkpointState.js` + `agent_checkpoints`：v1 執行狀態契約（goal／completed／remaining／decisions／constraints／artifact refs／tests／issues／next steps／progress）＋CAS；Resume 以 checkpoint brief 進入新 attempt／新 Session。
  4. `handoffManager.js` + `handoffs`：v1 HandoffPackage（orchestrator↔worker、worker→worker），可驗證、可追蹤、Session 結束仍留存。
  5. `executionQueue.js` + `task_queue`：priority、lease、attempts／max_attempts、backoff、dependency gate、partial unique index 防重複執行、lease reclaim。
  6. `taskExecutionEngine.js`：claim →（session+run+checkpoint+task 同交易）→ runtime adapter →（run／checkpoint／task／queue／session＋events＋outbox 同交易）；retry／timeout／cancellation／handoff-on-exhausted。
  7. `runtimeAdapter.js`：`RuntimeRegistry`＋`FakeRuntime`＋`OpenCodeCliRuntime`（包裝既有 `LocalProcessWorkerProvider`，保留 Ollama／Claude Code／Codex 等擴充點）。
  8. `resourceCoordinator.js`：provider-agnostic 模型／GPU 租約（TTL／priority／preempt／reap）；模型載入卸載與 VRAM 探測未實作。
  9. `recoveryCoordinator.js`：queue／resource lease、orphan run、session、handoff 一次恢復並分類 resumable／retryable／needs_human；resume 只排程，新 attempt 由 engine 建立。
  10. `003_p2_execution_engine.sql`（additive）：`session_snapshots`、`handoffs`、`task_queue`、`resource_leases` + `sessions` 追加欄位。
- **驗收條件（DoD）**：
  - [x] Task／TaskRun／Session 合法與非法轉移皆有測試（非法回 409，DB 不變）。
  - [x] 同一 Task 多次 attempt、跨 Session 延續（`parent_session_id` + checkpoint brief）。
  - [x] Checkpoint CAS 衝突、跨 Session Resume、版本歷史保留。
  - [x] Handoff 完整交接（含套件驗證、狀態機、持久化、重複接受防護）。
  - [x] Worker／Process crash：lease 回收、run→interrupted、task→blocked、resume 後新 attempt 完成。
  - [x] Timeout、Cancellation、Queue 重啟恢復、任務依賴與優先權、重複執行防護。
  - [x] 單 Worker E2E（fake runtime）與多 Worker 任務拆分／結果回收。
  - [x] 無 `DATABASE_URL` 可完整離線執行；Backup／Restore 仍通過。
  - [x] P2 專項 57/57；完整套件 1803 tests / 1733 pass / 47 fail（同 6 個既知檔案）/ 21 cancelled / 2 skipped。
- **後續收尾（2026-11-06 完成）**：P2.1 HTTP 派發以 `EngineDispatch`（off／shadow／on）接入 `POST /api/tasks/:taskId/dispatch`、shadow 比對與去重；P2.3 補上 provider-neutral `ModelLifecycleManager`（HardwareProbe／OllamaProvider／load-unload／lease）。真實 OpenCode 模型 E2E 與 GPU/VRAM 實機探測仍為 **NOT TESTED**。
- **明確不包含項目**：P4 Worker Registry／Model Router／工具權限、P5 Discord、P6 KB／RAG、P7 Sync Worker、P8 Computer Use；跨機器排程、真實模型 E2E、GPU 實機監控。

---

### P3 — Project-Centric 記憶與 Context 引擎（Memory & Context Engine）
- **主要目標**：
  - 落地 Global / Project / Task 三層記憶模型，記憶屬於 Project。
  - 實作來源追蹤（Provenance）、CAS 版本控制與三態驗證（candidate / verified / deprecated）。
  - 導入 SQLite FTS5 全文索引，實作代碼符號與文字檢索。
  - 建立 Context Budget Manager 與六階降級協議。
- **狀態**：**已完成（2026-11-06）**；新增 SQLite 專用 `ProjectMemoryService`（既有 `memoryService.js`／Neon 版保留不動，P4-7 再整合）。
- **前置條件**：P1、P2 完成。
- **實作範圍**：
  1. `004_p3_memory.sql`（additive）：`memory_entries`（Global／Project／Task、provenance、CAS）、`memory_fts`（FTS5）、`memory_conflicts`。
  2. `ProjectMemoryService`：CRUD、生命週期（candidate→verified/contested→deprecated）、衝突偵測與人工覆核、FTS5 搜尋（中文 substring／英文 bm25，verified 優先）、索引一致性與重建、關聯清理。
  3. `contextBudget.js`：可插拔 Tokenizer Registry（CJK-aware 預設）、五段配置、六階降級（去冗餘／壓縮 tool output／摘要歷史／檢索記憶／checkpoint+session rollover／拆分或交接）。
  4. `contextAssembler.js`：Task→Project→retrieval→budget→prompt→snapshot；snapshot 寫入 P2 `session_snapshots`（v1 契約，含 memoryRefs／tokensUsed／stagesApplied），與 Checkpoint／Handoff 共用同一歷史。
  5. Engine 整合：attempt 前注入記憶、checkpoint 記 `memoryRefs`／`contextTokens`、runtime `memoryCandidates` 以 provenance 寫成 candidate（不自動 verified）。
  6. API：`/api/memory*`（list／search／conflicts／create／get／patch／delete／resolve／detect-conflicts），owner 由登入身分決定。
- **驗收條件（DoD）**：
  - [x] 跨 Session／跨 Worker／跨 Model 共用同一份 Project Memory；verified 優先且 project-scoped（不外洩其他 project）。
  - [x] Token 預算超限時六階降級依序觸發（含 rollover／split callback），無 crash。
  - [x] FTS5 中英文檢索、更新／刪除同步、索引一致性與重建。
  - [x] Snapshot／Checkpoint／Handoff 不建立重複狀態系統。
  - [x] 無 `DATABASE_URL` 可離線運作；Backup／Restore 保留記憶與索引。
- **P3.1 完善（2026-11-06）**：
  - [x] 硬體／模型 Profile 可設定（`config/ai-profiles.json`、`TODAYAI_AI_PROFILES`）；RTX 5070 Ti 12GB 為預設產能規劃（不可用 12288，保留 OS 與安全邊際）。Context 視窗只由 Model Profile 決定。
  - [x] VRAM Budget Manager、Model 預留、能力感知的 load/unload、模型切換、worker↔model durable 關聯、失敗釋放與 idle 卸載。
  - [x] Context 由 Profile 提供 limit／tokenizer／allocation；snapshot-only 跨 Session 還原；第六階 rollover 實際建立新 Session。
  - [x] 離線 CJK bigram 檢索（完整詞／部分詞／中英混合／標籤／專案隔離），無外部分詞服務。
  - [x] Handoff 攜帶 `memoryRefs`／`contextTokens`；候選記憶冪等且只來自成功 attempt。
  - [x] 跨 Session E2E：Task1 寫入候選 → 人工 verified → Task2 新 Session／另一 Worker 檢索使用；checkpoint 與 snapshot 一致。
- **不包含項目**：向量語意搜尋（P6）；Neon Sync（P7）；完整對話／raw tool output 入庫；真實模型推論（NOT TESTED）。

---

### P4 — 自訂 Worker 平台與動態路由（Custom Worker Platform & Model Router）
- **主要目標**：
  - 建立 Worker Registry 與 Model Profile 分離架構。
  - 實作 Worker Model Policy 與動態路由（優先模型、次要模型、Fallback 階梯）。
  - 建立工具權限閘門（依 Worker 角色強制限定可調用工具）。
- **前置條件**：P2、P3 完成。
- **實作範圍**：
  1. 實作 `WorkerRegistry` 與 `ModelProfileRegistry`。
  2. 整合 Local LLM（Ollama/vLLM HTTP 相容層）與雲端 Provider（Google/OpenAI/Anthropic）。
  3. 實作金鑰安全 Keyring/環境變數管理，嚴禁明文金鑰入庫。
- **驗收條件（DoD）**：
  - Research Worker 自動使用 Fast/Local 模型，Coding Worker 自動調用進階模型。
  - 拔掉外網連線時，雲端模型請求失敗後自動切換至本地 Local LLM 或安全掛起。
- **不包含項目**：自訓練微調模型。
- **現況（2026-11-07）：已完成（P4）**
  - `WorkerRegistry`／`ModelRouter`／`WorkerOrchestrator` 落地於 `src/services/worker/`，Worker 定義與模型 Profile 完全分離；Worker 只宣告 ladder，實際模型由 Router 依任務、能力、工具、Context（取自 Model Profile）、成本與 VRAM 選擇。
  - 資源路徑：會載入模型的 provider 走 `lifecycle.load()`（lease → preflight → load）；不載入的 provider 走 `lifecycle.reserve()`（只取 lease）；未註冊的雲端 provider 不經 lifecycle。失敗、逾時、取消一律在 `finally` 釋放，`unloadAfter` 可卸載。
  - Orchestrator 只做派遣與結果評估（complete／retry／escalate／handoff 判定）；Task 狀態、Checkpoint、Handoff、Project Memory 仍由 `TaskExecutionEngine` 擁有，Worker 無派遣其他 Worker 的介面。
  - `005_p4_worker_registry.sql`：`workers`、`worker_versions`（不可變快照）、`worker_dispatches`（稽核）；正式庫 version 5、integrity ok、FK 0。
  - DoD 驗收：多 Worker 能力匹配、不同任務不同 Model Profile、Fallback、Context rollover 分類、VRAM 不足排隊、lease 競爭、完成後釋放、失敗／逾時／取消／重試、跨 Session 專案記憶、重複 Dispatch 去重、Provider 不可用明確回報，皆以 Fake Provider／Mock Probe 通過（P4 專項 43 項）。
  - **NOT TESTED**：真實 Ollama／vLLM 載入、真實 VRAM 量測、雲端 Provider 實際呼叫（依指示不安裝、不啟動、不下載模型）。

- **P4.1 正式入口統一（2026-11-08 完成）**
  - 新增 `src/services/entry/entryDispatchService.js`，Chat／Task／Plan 共用同一個入口決策；Worker／Model／資源選擇只經 Registry、Router 與 lifecycle。
  - Chat：`off` 原路徑不變；`shadow` 只比較；`on` 需 `workspaceId`，以 Task 形式走 Orchestrator → `TaskExecutionEngine`，回應格式不變。
  - Task：`/api/tasks/:taskId/dispatch` 可注入統一入口，`on` 時由 Orchestrator 執行；既有 `TASK_ENGINE_DISPATCH`／`EngineDispatch` 行為完整保留。
  - Plan：`preparePlan()` 在 worker claim 前完成路由／preflight 與 CAS 歸屬，Step 執行仍由 `BackgroundExecutionWorker` 擁有，不建立 engine queue，確保同一 Task 只有一個執行者。
  - 旗標：`TASK_ENTRY_CHAT`／`TASK_ENTRY_TASK`／`TASK_ENTRY_PLAN`＝`off`（預設）｜`shadow`｜`on`，可獨立切換；回退無需 migration。
  - 安全邊界：shadow 零執行、零 queue；legacy fallback 僅限尚未 claim 且 Task 仍 pending；重複派遣以 active queue＋Task CAS＋queue unique index 三層阻擋。
  - 專項 16 項全過；完整套件 1950 tests／1880 pass／47 fail／21 cancelled／2 skipped，47 個歷史失敗分布不變。

---

### P5 — Project Comet IDE Experience（Interface & Communication Layer）
- **主要目標**：
  - 實作 Discord Bot Gateway（WebSocket 出站長連線），作為主要遠端通道。
  - 保留 LINE Bridge Adapter，共用相同 Core Orchestrator。
  - 以 Stella Chat 為 VS Code 主要入口，整合 Project／Workspace／Task／Worker／Proposal 操作。
  - P5.1–P5.8 為既有 Gateway／Workspace／Coding API／Provider 基礎；P5.9–P5.14 為 IDE Experience。
- **前置條件**：P2 執行引擎就緒。
- **實作範圍**：
  1. 實作 `DiscordAdapter`，支援 Slash Commands、Thread 對應 Task、狀態推播與 Diff 審核卡片。
  2. 建立白名單權限機制（User ID / Guild ID 限制）。
- **驗收條件（DoD）**：
  - 在無公開 IP/Tunnel 情況下，從 Discord 發送指令成功驅動本地 Worker，並即時收到進度推播。
  - LINE Bridge 專項測試持續保持 100% 相容通過。
- **不包含項目**：其他通訊軟體（如 Telegram/Slack）。
- **P5 現況（2026-11-30）：本機可測範圍與訊息重放完成，live Discord ingress 尚未驗收**
  - `GatewayCore` 為平台無關授權／Idempotency／Chat／Task／Project／Proposal／Artifact 層；Discord／LINE adapter 只做 transport。
  - Discord HTTP Interactions＋持久性 WebSocket（Identify／Heartbeat／READY／RESUMED／Reconnect／Invalid Session）皆接同一 Core；一般訊息進 `dispatchChat`，明確 `/task create` 才進 Orchestrator。
  - Binding 管理有 API／CLI、Bootstrap、owner／viewer、撤銷與 `gateway_audit_log`；Project／Workspace 可切換且不改變既有 Task 歸屬。
  - 狀態、Pause／Resume／Cancel／Redispatch、Proposal 卡片、Artifact 簽名下載皆已實作；`006`＋`007` additive，正式庫 version 7。
  - 測試：P5 23 項、完整 1973/1903/47/21/2、LINE 84 pass/1 skipped（含 offline acceptance 85 pass）。**NOT TESTED**：真實 Discord Token／Endpoint／WebSocket、真實 LINE／模型／GPU；Thread binding 與同步 Chat 的 3 秒限制仍待改善。
  - **P5.4.2（2026-11-09）**：Gateway Session（`chat_*`）與 Engine Session（`sess_*`）正式分離，經 interaction／task_run_sessions 追溯；一般 Chat 補 source message mapping，新增 outgoing delivery ledger；`008` additive，正式庫 version 8、integrity ok、FK 0；A～H 專項 9／9、P1.5～P5 回歸 313／313 通過。
  - **P5.4.3（2026-11-30，訊息重放驗收；live ingress NOT TESTED）**：以正式 Backup Service 建立 version 8 快照；P5.4.2 專項 9／9、P5／P5.2／P4.1 46／46、聯合回歸 313／313；PID 26900 於主機重開後以 `scripts/gateway-run.js` 啟動，ready／Heartbeat／單一程序。兩則實際 Discord 訊息（`P5.4.3-A`／`P5.4.3-B`）在 Gateway 中斷期間送出，已由 REST 歷史確認，並以同一 Gateway handler 重放完成 Task／Run／Session／Delivery 鏈路；live WebSocket `MESSAGE_CREATE` 在重啟後尚未實測。
  - **P5.4.4（2026-11-30 實作；live ingress 待驗收）**：Gateway 單一實例鎖、Health 快照、失敗 JSONL、Supervisor 有界重啟、Windows 使用者層級開機自動啟動；`gateway-status.js` 唯讀檢查。專項 6／6 通過。
  - **P5.5（2026-11-30 實作；Mock 驗收）**：`/help`、`/status`、`/task create|list|show|cancel|pause|resume|redispatch`、`/worker list|status`；type 5／6 defer 後 edit original／follow-up；command 定義與 bulk overwrite 註冊；idempotency 沿用 `gateway_interactions`。專項 10／10 通過；真實 Discord Slash 驗收待人工操作。
  - **P5.6（2026-11-30 實作；Fake Runtime 驗收）**：`workspaceRepoService`（project／workspace provision、clone／attach、branch、precheck、proposal、diff、tests、artifact／checkpoint／handoff）；migration 009 additive。專項 8／8 通過；真實模型與正式 Repo 尚未驗收。
  - **P5.7（已完成，2026-11-30）**：`vscode-extension/` 實作 12 項功能；VSIX `vscode-extension/dist/project-comet-stella-0.1.0.vsix` 已打包並以 `code --install-extension` 安裝。Extension 專項 12／12、Coding API 契約 6／6。真人登入／點擊 NOT TESTED。
  - **P5.8（架構完成，2026-11-30）**：Provider Interface／能力／逾時／重試／context／成本見 `docs/strategy/p5-8-provider-architecture.md`；Computer Use 條款研究見 `p5-8-provider-computer-use-research.md`。未新增 provider、未呼叫真實模型。

#### P5.9–P5.14 — IDE Experience（2026-12-01 完成）

| 階段 | 內容 | 狀態 |
|---|---|---|
| P5.9 Activity Bar／Sidebar | 單一 `comet.sidebar` webview、nonce CSP、本地 ES modules、命令面板縮至 5 個命令 | 完成（Extension 測試＋harness） |
| P5.10 Stella Chat／Workspace | deterministic 意圖（建立／列出／狀態／控制／審核／Diff／Workspace／Worker）、SQLite 對話（migration 010）、`POST /api/workspaces/resolve` 自動綁定（重用或 local clone） | 完成（Fake Runtime／temp repo） |
| P5.11 Task Dashboard／Worker | 狀態篩選、Task 詳情、Pause／Resume／Cancel／Dispatch、Run／Session／Queue／Checkpoint／Handoff | 完成；真人 VS Code 點擊 NOT TESTED |
| P5.12 Diff／Proposal | pending review queue、`comet-diff:` 原生 Diff Editor、modal 確認後既有 apply／reject | 完成（owner 隔離、核准不自動） |
| P5.13 Memory／Artifact／History | Memory 搜尋、Workers、Checkpoint 恢復／取消、Artifact 文字檢視、Task 歷史 | 完成 |
| P5.14 Settings／UX／驗收 | Core URL／更新間隔／Task 上限／自動綁定、登入與 401 恢復、空／錯誤／載入狀態、VSIX 0.2.0 | 完成（真人登入 NOT TESTED） |

驗收文件：[`p5-9-vscode-ux.md`](p5-9-vscode-ux.md)。

#### P5.18 — UX Refinement & Worker Selection（2026-12-01 完成）

| 項目 | 內容 | 狀態 |
|---|---|---|
| 對話草稿 | 新對話在首次送出前不建立 conversation；refresh 不再搶回舊對話；切換與歷史載入一致 | 完成（Extension 45／45） |
| Auto 派遣 | Chat 建立 Task 後直接走既有 `EntryDispatch.dispatchTask()`；回覆派遣結果與原因，失敗才提供重試 | 完成（Core 16／16） |
| Worker 選擇 | Chat 輸入區 Auto（預設）／指定 Worker；Core 驗證存在、啟用、taskType／capability／tool，仍經 Model Router 與資源檢查，不靜默改派 | 完成（Fake Runtime） |
| Tasks UI | 待派遣／排隊中／執行中／等待審核／已暫停／已完成／失敗／取消、狀態 pill、搜尋、詳情（Worker／Model／Run／Session／Checkpoint／事件） | 完成；真人 VS Code 點擊 NOT TESTED |
| `GET /api/tasks/overview` | Task＋dispatch／queue／run／checkpoint 批次讀模型，owner-scoped | 完成 |
| 字體／UX | `comet.fontSize`（normal／large）、行距、間距、可點擊區、窄 Sidebar 適配；VSIX 0.3.0 | 完成（harness 目視） |

驗收文件：[`p5-18-ux-worker-selection.md`](p5-18-ux-worker-selection.md)。

---

### P6 — 專案知識庫與檢索（Knowledge Base，2026-12-02 完成；語意檢索部分完成）

| 項目 | 內容 | 狀態 |
|---|---|---|
| Schema | migration 011：sources／documents／chunks／FTS5／index state／embeddings／retrievals；owner scope、FK、CASCADE | 完成 |
| 匯入／解析 | Workspace sandbox、大小限制、hash 去重、增量版本、刪除同步、重試；Markdown／TXT／JSON／HTML／code／PDF（文字層） | 完成（PDF 無 OCR） |
| Chunking | heading path、精確 offset、段落邊界、overlap、token estimate | 完成 |
| 全文檢索 | FTS5 bm25、CJK bigram、metadata filters、citation | 完成 |
| Hybrid RAG | lexical＋embedding 以 RRF 融合；Provider 可替換（none／fake） | 介面與 Fake 完成；**真實語意 provider／reranker／vector DB 未實作** |
| Task Context | attempt 前檢索、Task metadata 指定來源、Worker `knowledge.read`、800 token 預算、不可信資料邊界 | 完成（Fake Runtime） |
| Core API | `/api/knowledge` 狀態／來源／目錄／筆記／reindex／search／context／稽核 | 完成 |
| Extension | 0.4.0「知識」分頁：匯入、筆記、搜尋、查看、重新索引、移除 | 完成；真人 VS Code 點擊 NOT TESTED |

- **原 DoD**「50 頁 PDF 500ms」**未驗證**：沒有語意模型與效能量測，本階段不宣稱達成。
- **保留擴充**：未來以同一 `EmbeddingProvider` 介面接入 Ollama／雲端；Knowledge 不寫入 Memory，Task 結果也不自動成為知識。

---

### P7 — Neon 遠端同步與多端備份（Neon Sync & Disaster Recovery）
- **狀態**：**已完成（2026-12-02）**；真實 Neon 連線與異地驗收 **NOT TESTED**（無隔離憑證，僅 Mock Provider）。
- **主要目標**：啟用 `sync_outbox` 背景同步器，實現 SQLite 到 Neon 的非同步鏡像、衝突治理、診斷與可驗證的冷備份／還原。
- **前置條件**：P1 完成；SQLite 永遠是唯一寫入權威，Neon 不得成為本機寫入的必要依賴。
- **實作範圍**：
  1. `012_p7_sync_backup.sql`（additive，重建 outbox 保留所有列）：`pending`／`processing`／`synced`／`failed`、lease、`next_attempt_at`、`entity_version`、`synced_at`；`sync_runs`、`sync_conflicts`、`backup_records`。
  2. `SyncOutboxRepository`：原子 claim、過期 lease 回收、指數退避、終止失敗、手動 requeue、計數與 cursor。
  3. `SyncService`：批次 claim → provider apply → 逐事件 commit；transport／partial failure 只重試受影響事件；重播以 idempotency key 去重；較新事件已同步時舊事件標記 superseded，避免假衝突。
  4. `NeonSyncProvider`：`comet_sync_events`（事件冪等）＋`comet_sync_entities`（版本保護快照）；連線字串只從 `DATABASE_URL` 讀取、不記錄、不回傳。`MockNeonProvider` 供測試。
  5. 衝突：provider 回報版本衝突時寫入 `sync_conflicts`，事件終止失敗，本機資料不動；`local_wins` 以新 idempotency key＋force 明確重送，`deferred` 保留待人工。
  6. BackupManager：`VACUUM INTO`（WAL 一致性）、版本／保留政策、完整性＋FK＋資料筆數、`backup_records` 稽核、自動備份重試與失敗紀錄。
  7. Recovery：`RESTORE` 確認 token、pre-restore 安全快照、還原後 schema version／FK／row counts 驗證；失敗自動放回安全快照。
  8. API：`/api/sync/status|run|runs|conflicts|retry-failed|backups`；全部需登入；備份名稱白名單避免路徑逃逸。
  9. Extension：More「同步與備份」：provider 狀態、待同步／處理中／失敗、最後成功／錯誤、衝突（以本機為準）、備份建立／驗證／還原（modal）。
- **驗收條件（DoD）**：
  - [x] 離線產生的變更在恢復後冪等同步；重複同步不產生重複遠端事件。
  - [x] Provider 中斷／部分失敗不阻塞 Task／Chat／Worker，退回 pending 並依退避重試。
  - [x] 衝突不靜默覆蓋；本機最新資料保留，需明確 `local_wins`／`deferred`。
  - [x] 備份含 P1–P6 核心表（含 Knowledge），具 integrity／FK／版本／筆數驗證；保留政策不刪非本服務檔案。
  - [x] 還原需確認，先建安全快照，還原後驗證；測試只用獨立 temp DB。
  - [x] 無明文 Secret 進入 API／Log／Repo；未修改 `.env`。
  - [x] P7 專項 18／18、Core 受影響回歸 247／247、Extension 全綠；`build-check OK`。
- **NOT TESTED／限制**：未連真實 Neon（僅檢查設定存在與 Mock 契約）、未做跨機器異地還原演練、未同步 binary／workspace 檔案內容；同步以 entity snapshot 鏡像，不是完整正規化 schema 複本。
- **保留擴充**：Coding Workspace repo baseline 與 Change Proposal 仍以檔案／in-memory 呈現，跨機器同步需另設計（不在 P7 偷跑）。

---

### P8 — MCP 與整合平台（MCP & Integration Platform）
> **狀態（2026-12-02）**：Core／API／Extension 0.6.0／文件已實作，migration 013 additive；以 temp DB／mock MCP／fake OAuth 驗證。真實 Notion／GitHub OAuth、外部 MCP、跨機器與真人 VS Code 點擊 **NOT TESTED**。
- **主要目標**：把「安裝一個 Repo 就要手動補一堆 MCP／OAuth／API Key」變成可重複、可審核的自動化流程。
- **前置條件**：P4 工具權限與 P5.8 Provider 介面；P7 設定／備份可追蹤。
- **實作範圍**：
  1. **統一 MCP 管理**：單一 Registry（server 定義、transport、版本、健康狀態、能力），以 Project／Workspace 為 scope；禁止每個 Connector 各自讀檔。
  2. **OAuth／API Key 設定簡化**：Provider metadata 宣告所需 credential 類型；本機 OAuth callback／device flow；Secret 只進 OS keychain／Core secret store，不入 DB 明文、不進 log／Extension state。
  3. **Connector 自動安裝**：Repo 的 `comet.integrations.json`（或偵測既有 `.mcp.json`）產生安裝計畫；安裝前顯示權限與網路目的地，使用者一次核准；支援移除與 rollback。
  4. **工具權限管理**：每個 MCP tool 對應 capability／risk level；Worker 只能取得被授予的 tool；高風險工具需逐步核准與審計。
  5. **零手動 onboarding**：安裝其他 Repo 時自動偵測缺少的 Connector、引導設定（不要求使用者改檔案）、同步 VS Code Extension 狀態。
- **驗收條件（DoD）**：新 Repo 在無手動編輯設定的情況下完成 MCP 安裝與憑證引導；所有 credential 不出現在 repo／DB 明文／log；未授權 tool 呼叫被拒並留審計；移除 Connector 不影響既有 Task。
- **不包含**：自動代操需登入的第三方網站（屬 P10 且受更嚴格限制）。

---

### P9 — Repository 與 Extension 生態（Repository & Extension Ecosystem）
- **狀態（2026-12-03）**：實作完成（migration 014、42／42 專項測試、Extension 0.7.1）；真實 ACP CLI／Typeless 金鑰／真人 VS Code 屬 NOT TESTED。
- **主要目標**：讓 Project Comet 能安全地套用到多個 Repo，並讓 Extension／模板可被發現、安裝、升級。
- **實作範圍**：Repo 模板與 bootstrap（AGENTS.md／comet config／CI）、Worker Driver／ACP、Canonical Event Stream、Permission Broker、語音（Typeless／Fake STT）、Extension 版本相容矩陣與套件簽章驗證、專案層級設定繼承、遷移與回滾。
- **不包含**：Extension 市集、發佈者 PKI、自動下載／安裝、跨任意應用的原生語音插入。
- **驗收條件（DoD）**：新 Repo 一鍵 bootstrap；Extension 升級不破壞既有 workspace；版本不相容時明確拒絕而非靜默降級；移除 Extension 後 Core 仍可獨立運作。
- **文件**：[`docs/strategy/p9-ecosystem.md`](p9-ecosystem.md)、[`docs/p9-worker-platform.md`](../p9-worker-platform.md)、[`docs/p9-voice.md`](../p9-voice.md)、[`docs/p9-repo-ecosystem.md`](../p9-repo-ecosystem.md)。

---

### P10 — 受控電腦操作（Computer Use & Desktop Automation）
- **狀態（2026-12-05）**：實作＋實機驗收完成（migration 015、67／67 專項測試、Extension 1.0.0）；Playwright 9／9、Windows UIA／真實輸入 12／12、Session Sandbox 8／8；真人 VS Code／核准屬 NOT TESTED。
- **主要目標**：以可插拔 Driver（browser／desktop）執行結構化 action，權限完全沿用 P8／P9，且可暫停、恢復、取消與緊急中止。
- **實作範圍**：Computer Driver Registry（fake／Playwright optional／Windows PowerShell opt-in）、嚴格 Action Schema、結構化 Planner、Session／Checkpoint／Crash Recovery、Permission Guard（fingerprint 綁定、單次核准）、Kill Switch、Domain／路徑 allow-list、Canonical `computer.*` 事件、受控 Artifact 目錄、`computer_use` runtime 與 `/api/computer/*`、VS Code「Computer」分頁。
- **不包含**：LLM planner、CAPTCHA／MFA 繞過、driver sandbox／隔離 VM、macOS／Linux desktop adapter、任意程式或 JS 執行。
- **驗收條件（DoD）**：瀏覽器操作僅限 session allow-list 網域；桌面輸入預設關閉且需雙重 opt-in；每個 write／high action 需綁定精確內容的單次核准；Kill Switch（全域＋per-owner）可停止；timeout／retry／checkpoint 與 crash recovery 可預期；artifact 路徑不可逃逸。
- **文件**：[`docs/strategy/p10-computer-use.md`](p10-computer-use.md)、[`docs/p10-computer-use.md`](../p10-computer-use.md)。

---

### P11 — Cloud App Usage Monitoring（2026-12-05）
- **狀態**：實作完成（migration 016、P11 專項 5 suites、Extension 1.0.0「Usage」分頁）；三個 App 皆**尚未取得真實用量**，Provider 目前回 `unavailable`。
- **主要目標**：在不使用非官方 API、不讀取登入資料的前提下，統一呈現 Claude Code、Antigravity、Freebuff 的週／日／5 小時額度、模型分類、重置時間與七天歷史。
- **實作範圍**：Provider Registry／Collector／Normalizer／Snapshot／History Repository／Reset Schedule；獨立 provider（`claude_code`／`antigravity`／`freebuff`，另有 fake 與 Computer Use 唯讀）；`/api/usage/*`；Extension「Usage」分頁。
- **不包含**：自動登入 App、非官方 API、購買／付款／訂閱、跨單位相加、估算未取得的數字。
- **驗收條件（DoD）**：不同 App／模型／單位／週期分開記錄；缺資料標記 `unavailable`；7 天保留；refresh 無副作用；usage provider 不直接碰 SQLite。
- **文件**：[`docs/p11-usage-monitoring.md`](../p11-usage-monitoring.md)。

---

### P12 — 自主 Agent（Autonomous Agent）
- **主要目標**：在既有 Task／Session／Checkpoint／Memory／Knowledge／Worker 平台上，支援長期目標、排程、分解與自我評估。
- **前置條件**：P2 執行引擎、P3 Context、P4 路由、P7 同步備份、P8 工具治理皆完成。
- **實作範圍**：目標佇列與排程、Task 自動分解與優先級、失敗後的策略調整、成本／Token／時間預算、停滯偵測、人工檢查點與緊急停止、完整審計。
- **驗收條件（DoD）**：每個自主步驟都可追溯到 Task／Run／Event；超出預算或連續失敗會停止並要求人工；不得自行核准 Change Proposal、變更權限或繞過 P4／P8 閘門；重啟後可從 Checkpoint 恢復。
- **不包含**：無限制背景探索、未經授權的外部付費行為、自我修改安全政策。

---

> **Roadmap 變更（2026-12-05）**：P11 保留給 Cloud App Usage Monitoring（migration 016）；原「P11 Autonomous Agent」順延為 P12，尚未實作。
>
> **Roadmap 變更（2026-12-02）**：原 P8 Computer Use 順延為 P10；新增 P8 MCP & Integration Platform、P9 Repository & Extension Ecosystem、P11 Autonomous Agent。舊文件（如 `p5-8-provider-computer-use-research.md`）中的「P8」指 Computer Use，以本節為最新順序。
