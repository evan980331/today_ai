# Today AI 決策紀錄

本檔只記**已作成的方向決策**與影響。完整願景與模組現況見 [`today-ai-long-term-plan.md`](./today-ai-long-term-plan.md)。  
變更重大架構時新增一列（或新章），不要默默改舊列的結論而不留痕跡。

狀態：`有效` = 仍應遵守；`規劃尚未落地` = 已決定方向但程式未切換；`並列` = 與舊路徑共存。

---

## D-2026-10-31-01 — SQLite 為本機主要資料庫

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-10-31 |
| 狀態 | 規劃尚未落地 |
| 原因 | Local-First 必須在無網路、無 Neon 時仍能跑核心功能；SQLite 適合單機 WAL、備份與嵌入式部署。 |
| 影響 | 新的 Worker／Memory／KB schema 以 SQLite 為準。現況仍使用 Neon + 記憶體 fallback（`src/db/db.js`、各 `*Store`）。**尚未建立 SQLite。** |
| 約束 | 遷移時保留現有 Workspace、Checkpoint、Task、LINE 資料語意，禁止推倒重來。 |

## D-2026-10-31-02 — Neon 作為遠端同步、備份與未來多裝置層

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-10-31 |
| 狀態 | 規劃尚未落地（Neon 已是現況持久層，但不是 sync engine） |
| 原因 | 已有 Neon 表與 health 連線路徑；適合備份與未來多裝置，不適合作離線主庫。 |
| 影響 | 長期：Outbox → Neon。短期：繼續用 Neon 存現有表。**API Keys 不得明文同步至 Neon。** |
| 約束 | LINE PostgreSQL 整合測試仍缺隔離憑證，不得把「有 Neon 程式」說成「PG 佇列已驗收」。 |

## D-2026-10-31-03 — Discord 作為主要遠端控制入口

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-10-31 |
| 狀態 | 規劃尚未落地 |
| 原因 | Bot Gateway WebSocket 可由本機出站連線，不依賴公開 Webhook、Cloudflare Tunnel 或 Domain。 |
| 影響 | P2 實作 Discord Adapter；Slash Commands／Thread／附件／任務通知／白名單／重連／去重。 |
| 約束 | **Discord 未實作。** 不得刪除 LINE 來「騰出位置」。 |

## D-2026-10-31-04 — LINE Adapter 暫時保留

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-10-31 |
| 狀態 | 有效（程式已存在於工作目錄） |
| 原因 | v1／v1.1 已有 51/51 專項測試與 Adapter 契約；刪除會丟去重、租約、Relay 隔離等投入。 |
| 影響 | Discord 上線後 LINE 改為次要通道；共用 Orchestrator。 |
| 約束 | 真實 LINE E2E 與 PG 整合仍未驗證；Relay 未部署。 |

## D-2026-10-31-05 — Worker 共用 Runtime

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-10-31 |
| 狀態 | 有效（方向）；Custom Worker 產品尚未落地 |
| 原因 | 避免每個 Worker 變成獨立應用；權限、沙盒、checkpoint 必須走同一套核心。 |
| 影響 | Custom Worker 只是設定＋prompt＋工具＋環境，執行仍進 `agentOrchestrator`。 |
| 約束 | 現有 `agentWorker` 是 OpenCode 行程隔離，不是 Gems 式 Worker 平台。 |

## D-2026-10-31-06 — Prompt 版本管理

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-10-31 |
| 狀態 | 規劃尚未落地 |
| 原因 | 可複製／匯出／匯入／回復，並在執行時留下快照，才能審計「那次任務用了哪一版指令」。 |
| 影響 | 需 `worker_prompts`／`prompt_versions` 與執行快照；組合層級見長期規劃 §5。 |
| 約束 | 不把 prompt 明文同步策略與 API Keys 混在一起。 |

## D-2026-10-31-07 — Memory 分層與權限隔離

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-10-31 |
| 狀態 | 規劃尚未落地（現有 memory 為 global／workspace／conversation／task） |
| 原因 | 多 Worker 若共享全部記憶會串資料與權限。 |
| 影響 | 目標四層：Global／Worker／Project／Conversation；Worker 預設隔離。 |
| 約束 | 現有 `memoryService` **沒有** Worker scope、FTS5、embedding。不得標為已完成四層 KB。 |

## D-2026-10-31-08 — Computer Use 分階段實作

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-10-31 |
| 狀態 | 有效 |
| 原因 | Workspace、瀏覽器、VM、Host 控制的風險與隔離完全不同。 |
| 影響 | Level 1 Workspace（部分已有）→ 瀏覽器自動化 → Level 2 VM → Level 3 Host opt-in。 |
| 約束 | 預設最小權限。**Windows 全桌面控制未完成。** |

## D-2026-10-31-09 — 外部 GitHub 專案採模組研究，不整套搬移

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-10-31 |
| 狀態 | 有效 |
| 原因 | Graphify、OpenMausBot、Open Interpreter、Workstation、Playwright MCP、CUA、各 Jarvis 倉庫目標重疊但執行模型不同；整套搬移會拆掉現有 Orchestrator／沙盒。 |
| 影響 | 只評估可抽出的模組（圖譜 CLI、MCP 瀏覽器、VM 後端）。接入前必須在本機 Windows 驗證。 |
| 約束 | 公開 README ≠ 本專案已驗證。 |

## D-2026-10-31-10 — 跨 Agent 文件單一事實來源

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-10-31 |
| 狀態 | 有效 |
| 原因 | ChatGPT、OpenCode、Cursor、未來 Worker 若各存一份規劃會漂移。 |
| 影響 | 完整規劃只在 `docs/strategy/today-ai-long-term-plan.md`；`AGENTS.md` 與 `PLAN.md` 只連結。ChatGPT **無**自動同步，需手動放入 Project。 |
| 約束 | 不得將規劃功能標為已完成；階段結束要更新 Roadmap 與本紀錄狀態。 |

---

## D-2026-11-01-01 — Architecture v2 六層模組化單體架構確立

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-01 |
| 狀態 | 有效（正式規劃規格） |
| 原因 | 避免過早微服務化帶來的維運與分散式事務複雜度，確立以單體模組化（Modular Monolith）切分六層：Interface、Orchestration、Intelligence、Memory、Execution、Persistence。 |
| 影響 | 所有核心邏輯在一個 Node.js 守護程序中運行；層與層之間僅透過嚴格 TypeScript/JS 介面契約溝通。規格見 `docs/strategy/architecture-v2.md`。 |
| 約束 | 禁止跨層直接調用底層實體（如 Interface 直碰 Tool Executor 或 Persistence）。 |

## D-2026-11-01-02 — Project-Centric Memory 取代 Worker 私有記憶

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-01 |
| 狀態 | 有效（正式規劃規格） |
| 原因 | 記憶若私屬於特定 Worker，換模型或換 Agent 框架時專案脈絡將全數遺失。專案脈絡、決策日誌、已知 Bug 必須綁定 Project。 |
| 影響 | Memory 分為 Global、Project、Task、Session 四層；Worker 執行前透過 Memory Engine 動態檢索授權專案之記憶，並於完成後回寫。規格見 `docs/strategy/memory-context-architecture.md`。 |
| 約束 | 嚴禁 Worker 私自於工作區以外維持不透明的長期私有記憶；寫入記憶必須附帶來源追蹤（Provenance）。 |

## D-2026-11-01-03 — Task 與 Session 嚴格實體分離

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-01 |
| 狀態 | 有效（正式規劃規格） |
| 原因 | 過去架構將 Task 視為 Session 的衍生品，使用者斷線或關閉視窗常導致任務生命週期被迫中斷或狀態不一致。 |
| 影響 | Task 代表客觀工作目標（狀態：pending, running, blocked, handoff, completed, failed, cancelled）；Session 代表連線互動進程（狀態：created, active, paused, completed, interrupted）。Task 獨立持久化於 SQLite。規格見 `docs/strategy/worker-execution-architecture.md`。 |
| 約束 | Session 中斷不得引致 Task 失敗；支援透過 CAS Checkpoint 於新 Session 一鍵恢復。 |

## D-2026-11-01-04 — Context Budget Manager 與動態組裝快照

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-01 |
| 狀態 | 有效（正式規劃規格） |
| 原因 | 無上限追加對話記錄會迅速耗盡 Context Window 並造成注意力分散（Needle In A Haystack 衰退）。 |
| 影響 | 導入 Context Budget Manager，根據目標模型視窗依比例分配 System、Task、Memory、Code、History。超出時依六階降級協議裁剪，並產出可審計的 `context_snapshots`。 |
| 約束 | 嚴禁在未計算 Token 預算的情況下無限制注入全文檔案或歷史對話。 |

---

## D-2026-11-01-05 — Project 與 Workspace 建立 1:N 關係

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-01 |
| 狀態 | 有效（Architecture v2.1 修正） |
| 原因 | 過去將 Project 與本機單一工作區目錄混淆。實際上一個 Project 可對應主幹、特性分支或虛擬容器等多個實體 Workspace，但共享同一個 Project Memory。 |
| 影響 | 拆分 `projects` 與 `workspaces` 資料表。Project 負責記憶與長期決策；Workspace 負責路徑與 Git 分支。規格見 `docs/strategy/architecture-v2.md` 與 `docs/strategy/data-architecture.md`。 |
| 約束 | TaskRun 與上下文裝配必須明確記錄 Workspace ID 與 Commit，防止跨分支代碼混淆。 |

## D-2026-11-01-06 — Task、TaskRun 與 Session 三元實體解耦

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-01 |
| 狀態 | 有效（Architecture v2.1 修正） |
| 原因 | 一次 Task 目標可能需要多輪 Worker 重試（多次 TaskRun）；而 Session 只是與使用者或通道之即時連線。過去兩兩混淆導致重試與斷線恢復邏輯僵化。 |
| 影響 | 實體確立為 Task（1）對應 TaskRun（N）；Session 與 TaskRun 動態綁定。規格見 `docs/strategy/worker-execution-architecture.md`。 |
| 約束 | Session 斷線僅標記為 paused，不影響 TaskRun 推進與 Task 狀態。 |

## D-2026-11-01-07 — Memory 與即時 Execution State 實體分離與三態驗證

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-01 |
| 狀態 | 有效（Architecture v2.1 修正） |
| 原因 | 避免將大量臨時性 Tool 輸出、會話草稿或未經驗證的假設直接當作專案長期記憶儲存。 |
| 影響 | Memory 劃分 Global / Project / Task 三層；Execution State（Session State、Tool Output、Context Snapshot、Checkpoint）獨立儲存於暫存區或檔案系統。Memory 導入 candidate -> verified / contested -> deprecated 三態流轉。規格見 `docs/strategy/memory-context-architecture.md`。 |
| 約束 | 任何記憶必須帶有 `memory_sources`（Provenance），未經驗證前不得以最高權重召回。 |

## D-2026-11-01-08 — Worker 與 Model Profile 解耦

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-01 |
| 狀態 | 有效（Architecture v2.1 修正） |
| 原因 | Worker 不應寫死單一模型，應根據任務難度、成本與網路可用性動態路由，並支援 Fallback 階梯。 |
| 影響 | 引入 `model_profiles` 與 `worker_model_policies`。API Keys 不得明文入庫。規格見 `docs/strategy/architecture-v2.md`。 |
| 約束 | 拔除外網時系統必須自動降級至 Local LLM 或安全掛起，不得崩潰。 |

---

## D-2026-11-01-09 — P1 Local-First Storage Foundation 完整落地

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-01 |
| 狀態 | 有效（已完成實作與測試驗收） |
| 原因 | 核心功能過去依賴 Neon 雲端資料庫（離線時僅為進程內暫存）；P1 需要建立穩固可靠的本機 SQLite (WAL) 基礎，讓 Project、Workspace、Task、TaskRun、TaskEvent、Checkpoint 在完全斷網下仍可持久化與恢復。 |
| 影響 | 1. 成功安裝並驗證 `better-sqlite3`（SQLite 3.53.4）在 Windows Node.js 24 環境穩定運行。<br>2. 實作 `src/db/sqliteDb.js`（WAL、Foreign Keys、Busy Timeout、Transactions）。<br>3. 實作 `src/db/sqliteMigrator.js` 與 `001_p1_core_schema.sql`，完成 11 張核心表 DDL。<br>4. 實作 `src/db/sqliteRepositories.js`（Project, Workspace, Task, TaskRun, TaskEvent, Session, Checkpoint CAS, SyncOutbox）。<br>5. 實作 `src/services/sqliteStorageAdapters.js` 與 `sqliteRecoveryService.js`，整合進 Orchestrator 與 Server 啟動恢復。<br>6. 建立專項測試（foundation: 8/8, repositories: 7/7, offline acceptance: 1/1），LINE Bridge 保持 51/51。 |
| 約束 | Neon 不再是核心儲存的必要條件；Auth 與 LINE 保持向後相容；嚴禁雙主寫入；Outbox 暫作為 append-only 事件箱，等待 P7 啟動連網同步。 |

---

## D-2026-11-06-10 — P1.5 SQLite Local-First 整合（單一寫入權威）

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-06 |
| 狀態 | 有效（P1.5 已完成並驗收） |
| 原因 | P1 只建立 SQLite 基礎與影子寫入：Task/Workspace/Checkpoint 服務仍以 Neon 或記憶體為主，Orchestrator 以 raw SQL 影子寫入且 `catch (err) {}` 吞錯，TaskRun/Session 從未由正式流程寫入，Outbox 未與核心變更同交易，Recovery 只把 running 標 blocked 而無有效 Resume，也沒有 Backup/Restore。 |
| 影響 | 1. `TaskService.default()`／`WorkspaceService.default()`／`AgentCheckpointService.default()` 一律改走 SQLite store，移除 Neon 自動選擇與記憶體 fallback。<br>2. 新增 `002_p1_5_integration.sql`（additive）：`agent_checkpoints` 表、`workspaces.owner_id/session_id`、`sync_outbox.idempotency_key/locked_at/locked_by`。<br>3. `sqliteStorageAdapters.js` 改為 repository-backed mapping（無假 Task／假 Workspace／硬編路徑／`proj_default`；`conversationId` 進 SQL 過濾）。<br>4. `agentOrchestrator.js` 移除影子 raw SQL 與靜默 catch，改由 `orchestratorPersistence.js` 在單一交易內寫 Task／TaskRun／Session／Event／Outbox；失敗會中止或回報 `persistenceError`。<br>5. `sqliteUnitOfWork.js` 提供交易邊界與 Outbox 冪等鍵（partial unique index + `ON CONFLICT DO NOTHING`）。<br>6. `sqliteBackupService.js`（VACUUM INTO、integrity/版本驗證、pre-restore 快照、retention）與 `sqliteRecoveryService.js`（冪等 recovery + run 粒度 resume）。<br>7. 新增 55 個 P1.5 專項測試（adapters／services／transactions／recovery／backup／orchestrator，含 child-process 硬崩潰）；完整套件 `tests 1746 / pass 1676 / fail 47 / cancelled 21 / skipped 2`，與歷史基準一致，無新回歸。<br>8. 正式本機庫 `data/todayai_local.db` 先以備份服務建立 pre-migration 快照（`data/backups/`），再套用 002：version 2、`integrity_check=ok`、FK 0 violations、4 筆既有任務保留。 |
| 約束 | SQLite 是本機唯一寫入權威；不得雙寫 Neon；Map 只做執行期 controller；Resume 僅支援 run 粒度（不支援中途續跑、不做 P2 Handoff）；P2–P8 未實作。 |

---

## D-2026-11-06-11 — P2 Task Execution Engine（狀態機／Session／Handoff／Queue／Recovery）

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-06 |
| 狀態 | 有效（P2 已完成並驗收） |
| 原因 | P1.5 已有 SQLite 唯一寫入權威與 run 粒度 resume，但沒有正式狀態機（狀態靠字串與服務各自檢查）、Session 只是 run 的附屬紀錄、Checkpoint 無統一契約與跨 Session 延續、沒有 Handoff、沒有持久佇列（並行、租約、依賴、重試、防重複）、Recovery 只處理 run/task。模型／GPU 資源也無任何協調邊界。 |
| 影響 | 1. 新增 `src/services/engine/taskStateMachine.js`：Task／TaskRun／Session 合法轉移表；非法轉移在任何寫入前以 `CONFLICT` 拒絕。`tasks.status` 維持 coarse，`waiting_approval`／`paused` 仍存 `metadata_json.workflowStatus`（沿用 P1.5 決策，避免破壞既有查詢）。<br>2. `sessionManager.js`：完整 Session 生命週期、Session↔TaskRun M:N、context 用量／上限、`session_snapshots`、`rollover()` 以 `parent_session_id` 換連線而不動 Task。<br>3. `agent_checkpoints` 定為執行狀態與 Resume 的權威；P1 `checkpoints`（`task_id NOT NULL`）保留既有 Task-scoped 介面，不重建、不搬資料。新增 `checkpointState.js` v1 契約與 `summarizeCheckpointForPrompt()`。<br>4. `handoffManager.js` + `handoffs` 表：v1 package（goal／done／remaining／decisions／constraints／changedFiles／artifacts／tests／issues／nextSteps／refs），create／accept／complete／expire，Task 狀態 `handoff`，Session 結束仍留存。<br>5. `executionQueue.js` + `task_queue`：priority、lease、attempts／max_attempts、backoff、dependency gate；partial unique index `(task_id) WHERE status IN ('waiting','ready','leased')` 為「同一 Task 不重複執行」的資料庫層保證。<br>6. `taskExecutionEngine.js`：claim →（session+run+checkpoint+task 同交易）→ runtime →（run／checkpoint／task／queue／session＋events＋outbox 同交易）；retry／timeout／cancellation／handoff-on-exhausted；in-flight AbortController 與持久終態分離，取消不會與完成同時成立。<br>7. `runtimeAdapter.js`：`RuntimeRegistry`、`FakeRuntime`、`OpenCodeCliRuntime`（包裝既有 `LocalProcessWorkerProvider`）；runtime 錯誤分類為 timeout／aborted／crash／unavailable／domain，決定是否可重試。未將任何 OpenCode 專屬格式寫入核心資料模型。<br>8. `resourceCoordinator.js`：provider-agnostic 模型／GPU 租約（TTL、priority、preempt、reap）；**未實作** VRAM 探測與模型載入／卸載，`probeHardware()` 明確回報 unknown。<br>9. `recoveryCoordinator.js`：reap queue／resource lease → P1.5 掃描 → active session 無 live run → interrupted → 過期 handoff → 分類 resumable／retryable／needs_human；`resume()` 只排程，新 attempt 由 engine 建立（不造假 run）。<br>10. `003_p2_execution_engine.sql`（additive）：`session_snapshots`、`handoffs`、`task_queue`、`resource_leases` + `sessions` 追加 `parent_session_id`／context 欄位／`ended_reason`。正式庫先備份再套用：version 3、integrity ok、FK 0、17 張表、既有 4 筆任務保留。<br>11. 新增 57 個 P2 專項測試（state-machine／queue／session-handoff／engine／runtime／recovery）；完整套件 `tests 1803 / pass 1733 / fail 47 / cancelled 21 / skipped 2`，失敗仍全在 6 個既知檔案，無新回歸。 |
| 約束 | 不得提前實作 P3–P8；真實 OpenCode 模型呼叫與 GPU 監控不在自動測試範圍（以 FakeRuntime 與注入 provider 驗證流程，CLI 僅做 `--version` 探測）；Resume 仍非「任意步驟中途續跑」，而是 checkpoint brief + 新 attempt；不得刪除測試或降低斷言。 |




## D-2026-11-06-12 — P2 收尾（HTTP 派發／Model Lifecycle）與 P3 Project Memory / Context

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-06 |
| 狀態 | 有效（P2.1／P2.2／P2.3／P3 已實作並測試；真實模型與 GPU 實測 NOT TESTED） |
| 原因 | P2 引擎已完成但未接入 HTTP 派發、無模型載入卸載邊界；P3 尚無專案記憶、FTS5 與 Context Budget，Worker 無法跨 Session 延續知識。 |
| 影響 | 1. `engineDispatch.js`：`off`／`shadow`／`on`（`TASK_ENGINE_DISPATCH`，預設 off）。`POST /api/tasks/:taskId/dispatch`；shadow 只比較並寫 `engine_shadow_compared`；on 才 enqueue；以 active queue 列去重；未 claim 前的失敗 `fallbackSafe:true`，queue 故障不影響 legacy。回退＝改回 `off`。<br>2. `modelLifecycle.js`：`HardwareProbe`（nvidia-smi，失敗回 unknown）、`OllamaProvider`（tags/ps/generate keep_alive）、`ModelLifecycleManager`（lease→load、失敗釋放 lease、contention、unload、withModel），與 `ResourceCoordinator` 共用 `model:<provider>:<model>` 租約鍵；provider／模型名稱不寫死於核心。<br>3. `004_p3_memory.sql`（additive）：`memory_entries`（三層、provenance、CAS、status）、`memory_fts`（FTS5 unicode61）、`memory_conflicts`。標題索引刻意非唯一：競爭版本正是 `contested` 要呈現的狀態。<br>4. `ProjectMemoryService`：生命週期、衝突偵測／解析、FTS 搜尋（中文 substring、英文 bm25、verified 優先）、index consistency／rebuild、刪除清理；既有 `memoryService.js`（Neon／P4-7）不動。<br>5. `contextBudget.js` + `contextAssembler.js`：可插拔 estimator、六階降級、retrieval→prompt→snapshot；snapshot 重用 P2 `session_snapshots`，checkpoint 記 `memoryRefs`／`contextTokens`，不新增重複狀態系統。<br>6. Engine 整合：attempt 前注入記憶；runtime `memoryCandidates` 寫成 `candidate`（provenance：run／session／worker），不自動 verified；malformed candidate 跳過。<br>7. 正式庫先備份再套用 004：version 4、integrity ok、FK 0、18 核心表（+8 FTS 影子表）、4 tasks／4 events／1 project／1 workspace 保留；pre-migration 備份 `data/backups/todayai-backup-p3-pre-migration-2026-11-06T17-18-27-187Z.db`。<br>8. 新增 5 個專項測試檔（dispatch 8、model lifecycle 11、memory 13、context 13、engine 整合 8＝53）；完整套件與歷史基準比較見 STATUS_REPORT。 |
| 約束 | SQLite 為唯一寫入權威；不雙寫 Neon；Memory 不存完整對話／raw tool output；重要記憶不得由 Worker 自行 verified；真實 OpenCode／Ollama 模型呼叫與 GPU 實測不得以 Fake 冒稱；未進入 P4～P8。 |

## D-2026-11-06-13 — P3.1 硬體／模型 Profile、VRAM 預算與離線 CJK 檢索

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-06 |
| 狀態 | 有效（P2+P3 整合驗收完成；無新 migration；真實模型 NOT TESTED） |
| 原因 | P3 的 Context Limit 仍由呼叫端固定值決定、沒有 VRAM 預算與模型切換；中文只能靠整串 LIKE；worker↔model 無 durable 關聯；E2E 跨 Session 與候選記憶冪等未驗收。 |
| 影響 | 1. 新增 `config/ai-profiles.json` 與 `hardwareProfile.js`：HardwareProfileRegistry（12GB 預設保留 1536+512 MiB）、ModelProfileRegistry（contextLimit／tokenizer／allocation／vramReservation）、VramBudgetManager（probe 不可用回報 unavailable）。<br>2. `ModelLifecycleManager` 加 preflight（capability + 容量）、switchModel、unloadWorker、forWorker、unloadIdle；容量不足不取 lease；`provider_does_not_load` 明確回報。<br>3. `ContextAssembler` 接受 modelProfile／provider+model，limit 與 tokenizer 皆來自 Profile；新增 `restore()`（snapshot-only，回報 missingRefs）；degrade 第六階前不再清空歷史，改標記 needsRollover，Engine 於 attempt 建立後實際 rollover 並 attach run。<br>4. FTS5 不引入外部分詞：索引附加 CJK bigram、查詢改寫為 bigram AND，單字與無結果時退回 LIKE；舊索引自動重建。文件明確標示為 lexical，非語意搜尋。<br>5. Handoff package 加 `memoryRefs`／`contextTokens`；候選記憶只來自 completed attempt，並以 project/category/title 去重。<br>6. EngineDispatch 對 plan-owned task 回 `delegatedTo:'background_execution'`，避免與 BackgroundExecutionWorker 雙重執行。<br>7. 測試：新增 CJK 9、hardware 10、E2E 8、dispatch boundaries 8＝35；完整 1891/1821/47/21/2，47 與歷史基準一致（分布同 6 檔）。<br>8. 47 箇舊失敗中，integration／mcp／auth 在啟動本機伺服器後全數通過（環境依賴）；其餘 32 為既有前端 DOM 測試漂移（agent-space-conversations 28、ui-ux-spaces 3、proposal-approval-ui 1），未修改測試或降低斷言。 |
| 約束 | 不在開發機安裝／啟動 Ollama、不下載模型、不以 MX330 2GB 作為部署依據；Context Limit 不得由 VRAM 推算；P4～P8 未開始；不得 commit/push。 |

## D-2026-11-07-14 — P4 Worker Registry、Model Router、Orchestrator 與 GPU Lifecycle 接入

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-07 |
| 狀態 | 有效（P4 已實作並以 Fake Provider／Mock Probe 驗收；真實模型與 GPU NOT TESTED） |
| 原因 | P3.1 已有 Profile／VRAM／lease，但沒有 durable Worker 定義、沒有模型選擇與 fallback、也沒有把資源配置接進正式派遣；Worker 與模型仍靠呼叫端約定。 |
| 影響 | 1. `005_p4_worker_registry.sql`（additive）：`workers`（owner-scoped、status、目前版本、policy JSON）、`worker_versions`（每次變更的不可變快照）、`worker_dispatches`（task/worker/version/model/lease/status/reason 稽核）。<br>2. `workerRegistry.js`：註冊／查詢／更新／啟停／版本；能力、任務類型、工具 allow-list、modelPolicy 正規化；能力匹配以 taskType + capabilities + tool 篩選，tie-break 為能力數再名稱；名稱與 runtime 皆有白名單格式；未知名稱欄位直接拒絕。<br>3. `modelRouter.js`：依 ladder 逐一檢查 unknown_profile、taskType、capabilities、tools、contextLimit、cost、VRAM preflight；每次拒絕都寫入 attempts；耗盡時依 policy `queue` 或 `blocked`，不默默降級到未宣告模型。Context Limit 一律取自 Model Profile。<br>4. `workerOrchestrator.js`：load task（owner 隔離）→ 選 Worker → route → contextPlan（ok／snapshot／rollover／split，沿用 P3.1 budget）→ 資源配置 → CAS 寫入 worker/model 歸屬 → `engine.runOnce({taskId})` → 結果評估 → `finally` 釋放。重複派遣以 task CAS 落敗處理（`task_changed`），不執行第二次。<br>5. 資源配置分級：`loadsModels` provider 用 `lifecycle.load()`；只取 lease 的 provider 用新增的 `lifecycle.reserve()`；未註冊 provider 完全跳過（雲端無本地常駐）。載入失敗或 contended 一律回 `queued` 並保留原因，不超額分配。<br>6. `TaskExecutionEngine`：支援 per-task `metadata.modelProfile/provider/model`（優先於 constructor）；`runOnce` 接受 `taskId` 限定 claim，避免 Orchestrator 跑到佇列中別的 Task；回傳 `retryable`／`error` 供評估重試或升級；`updateCas` metadata 白名單擴充。<br>7. `config/ai-profiles.json` 模型補 `capabilities`／`costPer1kTokens`／`latencyClass`；`sqliteUnitOfWork.repositoriesFor` 加 worker repositories；`CORE_TABLES` 加三張 P4 表；`src/routes/workerRegistry.js`（掛 `/api/orchestrator`）提供 `/workers` 與 `POST /tasks/:taskId/orchestrate`（owner 一律取自 session），P0.7 的 `src/routes/workers.js` 保持原樣。<br>8. 正式庫先備份再套用 005：version 5、integrity ok、FK 0、21 核心表（+7 FTS 影子表＝28 表）、14 tasks／44 events 保留；備份 `data/backups/todayai-backup-p4-pre-migration-2026-11-07T04-52-30-676Z.db`。<br>9. 測試：P4 專項 43 項（registry 9、router 10、orchestrator 12、gpu lifecycle 8、API 4）全過；完整套件與歷史基準比較見 STATUS_REPORT。 |
| 約束 | Worker 不得自行派遣 Worker；Task 狀態／Checkpoint／Handoff／Memory 所有權不變；工具最小權限；不得以 VRAM 推導 Context；不得把 Fake 結果當真實模型驗收；不進入 P5～P8；不得 commit/push。 |

## D-2026-11-08-15 — P4.1 正式入口統一、逐入口 Feature Flag 與安全回退

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-08 |
| 狀態 | 有效（P4.1 已實作並以 Fake Runtime 驗收；真實模型／GPU NOT TESTED） |
| 原因 | P4 的 Orchestrator 只有 `/api/orchestrator/tasks/:id/orchestrate` 與選配 `TASK_ENGINE_DISPATCH`；Chat 直連 legacy `agentOrchestrator`、Plan 由 `BackgroundExecutionWorker` 自行 claim，正式任務可能在未經 Worker／Model／資源決策下繞過新架構，且多入口有重複執行風險。 |
| 影響 | 1. 新增 `src/services/entry/entryDispatchService.js`：Chat／Task／Plan 共用入口決策點；`off` 原路徑不變、`shadow` 只比較、`on` 才走 Orchestrator／Engine。<br>2. 旗標：`TASK_ENTRY_CHAT`／`TASK_ENTRY_TASK`／`TASK_ENTRY_PLAN`（預設 `off`）；Task 保留 `TASK_ENGINE_DISPATCH` alias；可逐入口切換與快速回退，無 migration。<br>3. Chat `on`：需明確 `workspaceId`，建立 Task 後走 Orchestrator → Engine，回應仍為 `{result,mcpTools,sessionId}`；無 workspace 時在建立任何 Task 前安全回退 legacy。Chat `shadow` 不建 Task／Run／queue。<br>4. Task `on`：`/api/tasks/:taskId/dispatch` 經注入的統一入口；Orchestrator 選 Worker／Model／資源，Engine 執行；未注入時既有 `EngineDispatch` 行為完全不變。<br>5. Plan：新增 `preparePlan()`，在 BackgroundExecutionWorker 醒來前完成路由／preflight、CAS 寫入 worker/model、建立 `worker_dispatches` 稽核列；Plan Step 執行權仍屬背景 worker，刻意不建立 `task_queue`，避免與 Engine 雙重 claim。`BackgroundExecutionService` 接受選配 `entry`，路由失敗不阻斷既有 Plan 生命週期。<br>6. 重複派發：入口先查 active queue 回 `deduped`；Orchestrator 在非同步模式返回前先持久化 queue row；Task CAS 與 `task_queue` partial unique index 為後兩道防線；Plan 以 `planId+executionId+workerId` 判斷已路由。<br>7. 回退：`fallbackSafe` 僅在 Task 仍 `pending` 且無 active queue 時為真；已 claim、`task_changed` 或已執行一律不回退；回退原因寫入 audit／errorSummary。<br>8. 稽核：`entry_path_selected`、`entry_shadow_compared`、`entry_route_blocked`／`entry_route_failed`；Chat shadow 無 Task 故不落事件。<br>9. 測試：`test/p4-1-entry-dispatch.test.js` 16 項全過（含入口與 Orchestrator 同時提交同一 Task 只執行一次）；完整套件 1950/1880/47/21/2，47 個歷史失敗分布不變。<br>10. 統計更正：先前以「test at」行數計為 78 是錯誤指標（含 cancelled 與 suite 節點）。以各檔獨立執行核實：agent-space-conversations 28、auth 15、ui-ux-spaces 3、proposal-approval-ui 1＝47 fail；integration 13、mcp 8＝21 cancelled，與 node 摘要一致。 |
| 約束 | SQLite 仍為唯一本機寫入權威；不雙寫 Neon；不新增 schema；Plan Step 不得同時由 Engine 與 BackgroundExecutionWorker claim；不得降低既有測試斷言；不得覆寫 P0.7 `src/routes/workers.js`；不進入 P5～P8；不得 commit/push。 |

## D-2026-11-08-16 — P5 平台無關 Gateway、Discord Adapter 與人工控制

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-08 |
| 狀態 | 有效（P5.1～P5.3 可測試部分完成；真實 Discord／模型 NOT TESTED） |
| 原因 | P4.1 已有統一任務入口，但沒有遠端通訊層；Discord 需要能建立／查詢／控制 Task，且不得讓平台直接操作 DB、Worker 或繞過 Orchestrator；同時必須保留既有 LINE Bridge。 |
| 影響 | 1. 新增 `src/services/gateway/gatewayCore.js`：平台無關的授權、Idempotency、Task 建立、狀態查詢與控制；Discord／LINE adapter 只做 payload／transport。<br>2. `gatewayStatus.js` 以既有 tasks／task_runs／worker_dispatches／task_queue／resource_leases／sessions／checkpoints／handoffs／task_events 組成狀態，不建立第二套狀態；明確標示 Model Profile 不代表已載入或已推論。<br>3. `discordAdapter.js`：Ed25519 驗簽、Interaction／Message 解析、REST transport；`MockDiscordTransport` 供無憑證測試。`/api/discord/interactions` 掛在 body parser 前，無 `DISCORD_PUBLIC_KEY` 回 503 fail closed。<br>4. Task 建立一律 `EntryDispatch.dispatchTask`；預設 `TASK_ENTRY_TASK=off` 時仍會建立 Task 但不執行，回應如實顯示派遣狀態。長任務以非同步派遣，不阻塞 Interaction ack。<br>5. `006_p5_gateway.sql`（additive）：`gateway_bindings`（guild／channel／user → owner／project／workspace／role）、`gateway_messages`（來源訊息／狀態訊息／Task）、`gateway_interactions`（event_key 主鍵 Idempotency）。<br>6. 權限：binding 為唯一授權來源；owner 才能建立／pause／resume／cancel／redispatch／approve／reject；viewer 唯讀；未綁定頻道或使用者 403；所有查詢以 binding owner 過濾。<br>7. 控制：pause 僅在 attempt 邊界（in-flight／leased 回 409）；cancel 走既有狀態機並保留資料；redispatch 建立新 Task 並記錄 `redispatchedFrom`，不重跑同一 Task；approve／reject 沿用 proposal service。<br>8. 狀態發佈：每個 Task 一條訊息，優先 Edit，預設 3 秒節流；非同步派遣啟用 durable snapshot watcher，terminal 狀態強制 Edit；transport 失敗只記錄，不影響 Task；message mapping／last status 持久化，重啟可續用。<br>9. 正式庫先備份 `data/backups/todayai-backup-p5-pre-migration-2026-11-08T15-04-15-324Z.db`（version 5），再套用 006：version 6、24 核心表（31 含 FTS 影子）、14 tasks 保留、integrity ok、FK 0。<br>10. 測試：`test/p5-gateway.test.js` 14 項全過；完整套件 1964/1894/47/21/2，47 個歷史失敗分布不變。LINE routes／services 未修改，既有測試維持通過。 |
| 約束 | 平台層不得直接寫 Task／Worker 表或呼叫 runtime；Bot Token 只從環境注入，不進 DB／日誌／前端；不新增與既有狀態矛盾的 mirrors；不遷移 Plan Step（依指示）；不進入 P6～P8；不得 commit/push。 |

## D-2026-11-08-17 — P5.2 Discord 長連線、Chat 分流、Binding／Proposal／Artifact

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-08 |
| 狀態 | 有效；本機可測範圍完成，真實 Discord／LINE／模型 NOT TESTED |
| 原因 | P5.1 只有 HTTP Interactions，且一般訊息被當成 Task、binding 無管理入口、proposal／artifact 無完整呈現；需要在不破壞 LINE 與既有 P2～P4.1 的前提下補齊。 |
| 影響 | 1. `discordGateway.js`：持久性 WebSocket（Identify／Heartbeat／ACK／HELLO／READY／RESUMED／Reconnect／Resume／Invalid Session／Sequence）＋ `DiscordGatewayManager`；MESSAGE_CREATE 進同一 GatewayCore，Bot／自身訊息忽略，長訊息分段，REST 429 重試；斷線不影響本機 Worker。<br>2. Chat／Task：一般訊息改走 `EntryDispatch.dispatchChat`，僅 `/task create` 建正式 Task；`gateway_sessions` 保存 channel／user／project 對應的 session，重啟可續。<br>3. Binding：`GatewayBindingAdminService`、`/api/gateway/bindings`、`scripts/gateway-bind.js`；Bootstrap 只接受 `DISCORD_BOOTSTRAP_*` 並只建立首位 owner；owner／viewer、撤銷即時失效、管理 audit。<br>4. Project／Workspace：`/project`、`/workspace` 的 list／current／switch；授權以 binding 邊界，切換不修改既有 Task；viewer 不可切換。<br>5. Proposal：Embed＋Approve／Reject／View 按鈕；owner-only、跨 Project 拒絕、重複 Interaction Idempotency；仍呼叫既有 proposal service。<br>6. Artifact：`gateway_artifacts` 只存 metadata；下載用 HMAC 短效 token＋realpath containment＋敏感檔／traversal／symlink 阻擋；無 `GATEWAY_ARTIFACT_SECRET` 時不給連結。<br>7. 狀態：`gatewayStatus` 加入 Artifact；terminal 強制 Edit；`recoverStatusWatchers()` 在重啟後恢復未完成 Task 的狀態訊息；`/api/discord/health` 回 connection state／session／heartbeat／reconnect／last error／intent。<br>8. Migration 007 additive：`gateway_sessions`、`gateway_audit_log`、`gateway_artifacts`；正式庫先備份 `data/backups/todayai-backup-p5-2-pre-migration-2026-11-08T15-25-00-720Z.db`（version 6），套用後 version 7、34 tables（27 核心＋7 FTS）、14 tasks、integrity ok、FK 0。<br>9. 測試：P5 14＋P5.2 9＝23 專項全過；完整套件 1973/1903/47/21/2，47 個歷史失敗分布不變；LINE 85 tests／84 pass／0 fail／1 skipped（含 offline acceptance 85 pass）。<br>10. 限制：真實 Discord Token／Endpoint／WebSocket 未連線（NOT TESTED）；`MESSAGE_UPDATE`／`MESSAGE_DELETE` 未處理；Thread 需在 thread channel binding；`dispatchChat` 同步等待可能超過 HTTP interaction 3 秒；Plan Step 不遷入 Engine。 |
| 約束 | 平台層不得直接寫 Task／Worker 表或呼叫 runtime；不得把 Token／API Key／artifact bytes 寫入 DB；不得繞過 EntryDispatch 或既有狀態機；不得以 Mock 結果宣稱真實 Discord 通過；不得 commit／push。 |

## D-2026-11-09-18 — P5 Discord Chat 入口修復（entry_chat_disabled／Project 綁定）

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-09 |
| 狀態 | 有效；真實 Discord WebSocket／READY／Heartbeat 已驗收；Discord Chat 端到端仍待人工訊息重測 |
| 原因 | 正式 `.env` 沒有 `TASK_ENTRY_CHAT`，P4.1 依預設視為 `off`；`EntryDispatch.dispatchChat()` 回傳 legacy 的 `entry_chat_disabled`，而 `GatewayCore._chat()` 只接受 `path='engine'`，所以一般 Discord 訊息被轉成 `GATEWAY_CHAT_UNAVAILABLE`。另外 Chat 入口原本以 `project_<owner>_entry` 自行建立 Project，沒有使用 Binding 的 Project ID，會破壞 Project 隔離。 |
| 影響 | 1. 正式 `.env` 設 `TASK_ENTRY_CHAT=on`（非 secret；`.env` 仍 ignored／untracked）；未改 Token、Public Key、Artifact Secret，未重跑 Bootstrap。<br>2. `EntryDispatch.dispatchChat()` 新增 optional `projectId`；提供時驗證 Workspace 的 `projectId` 一致、Project 存在，Task 使用該 Project，不再自行建立 `project_<owner>_entry`。HTTP Chat 未提供 `projectId` 時保留原行為。<br>3. `GatewayCore._chat()` 傳入 Binding context 的 Project ID，並在建立任何資料前檢查 Workspace 與 Project 一致；Workspace／Project 不一致回 `GATEWAY_WORKSPACE_MISMATCH`。<br>4. Chat session 改為成功派遣後才 `upsert`，避免入口停用或派遣失敗留下孤兒 `gateway_sessions`；Task 仍由 EntryDispatch 建立、Owner／Workspace／Project 不變。<br>5. 專項測試：P4.1 16／16、P5 14／14、P5.2 16／16（含 off 失敗、viewer、Project 隔離、MESSAGE_CREATE → dispatchChat、無孤兒 Task／Session、長訊息分段、Manager 重複 start）共 46／46 通過。<br>6. 修正不改變 Discord 回應格式、HTTP Chat 回應格式、LINE Bridge 或既有權限檢查；不使用假資料繞過入口。 |
| 約束 | 平台層不直接寫 Task／Worker；不得繞過 Owner Binding；不得停用權限；不得把 Token／API Key／Artifact Secret 寫入檔案或日誌；真實 Chat 回覆仍需人工驗收，不以 Mock 結果宣稱正式模型可用；不得 commit／push。 |

## D-2026-11-09-19 — P5.4.2 Gateway／Engine Session 關聯、訊息追蹤與 Worker Version 追溯

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-09 |
| 狀態 | 有效（P5.4.2 已實作並以 Fake Runtime 驗收；真實 Discord／模型 NOT TESTED） |
| 原因 | P5.4.1 唯讀驗收發現：`gateway_sessions.session_id` 被誤解為 Engine Session；一般 Chat 沒有 `gateway_messages` source mapping；`gateway_interactions` 沒有 Gateway Session 快照；`task_runs.worker_version_id` 為 NULL 且沒有清楚說明版本權威；狀態／回覆訊息沒有 outbound 投遞帳本。 |
| 影響 | 1. **生命週期正式分離**：`gateway_sessions.session_id` 只代表 Gateway 對話鍵（`chat_*`）；Engine Session 仍是 `sessions.session_id`（`sess_*`），由 `task_run_sessions` 連結 TaskRun。不得把 Gateway ID 寫入 Engine ID；不得要求兩者相同。<br>2. `008_p5_message_trace.sql`（additive）：`gateway_interactions` 加 `gateway_session_key` 與 index，按 platform／guild／channel／user 回填；`gateway_messages` 加 `gateway_session_key`、`event_key`，按任務 interaction 回填；新增 `gateway_message_deliveries`（delivery\_key UNIQUE、session／event／task、direction、kind、Discord message id、chunk、send status、attempts、attempted／sent、failure reason）。<br>3. 重用 `gateway_interactions` 作 Event Idempotency／Task 關聯主體，不新增重複關聯表；一般 Chat 成功派遣後建立 source message mapping；若 Task 已建立但入口回退或執行失敗，仍保存 `task_id` 與 mapping，讓失敗可追蹤且不以孤兒 Task 收場。<br>4. `gateway_message_deliveries` 只記 outgoing reply／status／interaction callback 的識別碼與結果，不存訊息全文；同一來源可分多段／重試，`ON CONFLICT(delivery_key)` 累計 attempts 並更新狀態。Discord adapter 的傳送失敗只記錄，不阻斷 Task。<br>5. **Worker Version 權威**：`worker_dispatches.worker_version` 是 Task 層不可變 dispatch snapshot；`task_runs.worker_version_id` 保持 nullable，不為消除 NULL 硬填入錯誤版本。追溯路徑為 TaskRun.worker_id → Worker Dispatch → `worker_versions(worker_id,version)` snapshot；若未來需要更強 FK，另案 additive migration，不在本階段偽造關聯。<br>6. Gateway Session 查詢新增 `findByKey`、`listTasks(sessionKey)`，回傳 Session → interactions → Tasks → Runs → Engine Sessions；同一 Gateway Session 可累積多次 Chat，舊 Task／Run 不混淆。<br>7. 專項測試 `test/p5-4-2-session-trace.test.js` 9 項（A、B、C、C2、D、E、F、G、H），涵蓋單次／第二次 Chat、失敗前後、重複事件、Project 隔離、版本、完整性、outgoing 失敗；既有 P5 14＋P5.2 16＋P4.1 16 維持通過。<br>8. 正式庫套用前先備份；008 完成後 schema version 8、核心表 28 張（含 delivery）。舊資料保留，無法安全回填者維持 NULL，不猜測。 |
| 約束 | Gateway Session 與 Engine Session 不得共用 ID 或互相冒充；不得把完整對話／Tool 輸出寫入長期 Memory 或 message 表；Event 必須先 claim 才執行；失敗不得產生無主 Run／Session；不得修改 Discord Token／Public Key／Artifact Secret、不重跑 Bootstrap、不改 LINE、不破壞 P4.1；不啟動 Ollama／模型／GPU／Streaming／背景 Worker；不得 commit／push。 |

## D-2026-11-09-20 — P5.4.3 自動化收尾、Gateway-only 正式入口與 P5.5 規劃

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-09 |
| 狀態 | 歷史決策；後續驗收見 D-2026-11-30-21；P5.5 僅規劃、尚未實作 |
| 原因 | P5.4.2 已將 schema 升至 version 8，但舊 Gateway 程序仍是 inline 啟動且未載入新追蹤碼；專案也沒有一個只啟動 Gateway、可重複使用且有健康輸出的正式入口。P5.5 需要先釐清 Slash Command、3 秒 ACK 與權限邊界，避免直接開始寫第二套 Task 路徑。 |
| 影響 | 1. 以 `SqliteBackupService.createBackup()` 建立 `data/backups/todayai-backup-p5-4-3-pre-gateway-restart-2026-11-09T16-40-27-055Z.db`；version 8、integrity ok、FK 0。Backup Service retention=5 同時清除最舊 P3 備份，如實記錄，不以新檔冒充。<br>2. 正式庫唯讀稽核：version 8；Run／Dispatch／Event／Checkpoint／Message／Delivery 無效參照 0；Gateway Session 無可追溯 Task 0；舊 `runtime:opencode` 10 筆 P4 前 Run 沒有 P4 dispatch，標記為歷史生命週期，不誤判為損壞。<br>3. 新增 `scripts/gateway-run.js` 與 `package.json` `gateway` script：只啟動 GatewayCore／DiscordTransport，不啟動 Express／LINE Connector／背景 Worker／模型；含 READY 等待、Heartbeat 健康、`recoverStatusWatchers()`、SIGINT／SIGTERM 優雅關閉。<br>4. 舊 Gateway PID 28980 已停止（只針對該 process）；新 PID 9260 為唯一 Gateway，state ready、session present、`reconnectCount=0`、`reconnectAttempts=0`、`lastError=null`、`blockedReason=null`，Heartbeat 正常遞增。<br>5. 測試：P5.4.2 專項 9／9；P5／P5.2／P4.1 46／46；P1.5～P5.4.2／SQLite 聯合回歸 313／313；全部 exit code 0、fail 0、cancelled 0。<br>6. 新增 `docs/strategy/p5-5-discord-commands.md`：root `task`／`worker`＋subcommand、`/help`／`/status`、owner／viewer 權限矩陣、type 5／6 defer＋edit original／follow-up、EntryDispatch／Engine 邊界、delivery ledger、錯誤 code、測試矩陣與 P5.5-A～F 分批順序。**未寫入 Slash Command 程式，未變更 `TASK_ENTRY_TASK`。**<br>7. P5.5 目前判斷不需要 migration；沿用既有 `gateway_interactions`、`gateway_message_deliveries` 與 messages 映射。若實作後確需 interaction phase 持久化，再另案 additive migration。<br>8. 人工關卡：同一 Guild／Channel／User 依序送 `P5.4.3-A`、`P5.4.3-B`；收到後才做 Message／Event／Task／Run／Session／Delivery 與 SQLite 最終驗收。未收到前不得把 P5.4.3 標成完成。 |
| 約束 | 不修改 Discord Token／Public Key／Artifact Secret；不重跑 Bootstrap；不改 LINE；不啟動 Express／LINE／Ollama／模型／GPU／Streaming／背景 Worker；不建立第二套 Task Engine；不讓 Discord Adapter 直接寫 DB；不降低既有測試斷言；不 commit／push／reset／checkout／clean／stash／restore。 |

## D-2026-11-30-21 — P5.4.3 人工訊息漏接、Gateway 恢復與重放驗收

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-30 |
| 狀態 | 有效；P5.4.3 訊息／Task／Run／Session／Delivery 鏈路已驗收；live WebSocket ingress NOT TESTED；P5.5 僅規劃、尚未實作 |
| 原因 | 主機於 2026-11-30 22:35（本地）重開，正式 Gateway 沒有 auto-start；舊 PID 9260 已在 2026-11-10T03:43:10+08:00 後停止。使用者於 22:50:30／22:50:34 送出 `P5.4.3-A`／`P5.4.3-B`，Gateway 直到 22:52:29 才以 PID 26900 啟動，因此兩則訊息存在於 Discord，但沒有被 live WebSocket 接收，當下也沒有 bot 回覆。 |
| 影響 | 1. 以 Discord REST 唯讀確認兩則真實訊息 ID `1576973707614752849`／`1576973725033701549`，作者為綁定使用者；沒有把 Token 寫入檔案、DB 或日誌。<br>2. 以相同 `DiscordGateway._onMessageCreate()` → `GatewayCore` → `EntryDispatch` handler 重放這兩個真實 message object；不另開 WebSocket、不使用假訊息、不改 event key。兩則均 `ok:true`、`duplicate:false`，Discord 回覆 `1576974555635781745`／`1576974558513074178` 均送達。<br>3. 鏈路：A → task `task_c5cf5f10a2886bf18dcef84f`／run `run_fc6935c695469db8`／session `sess_244c20fc437d6392b85d95ae`；B → task `task_ccf74dd828c85ffe7df45cbc`／run `run_1137dc47a0b59822`／session `sess_6f4d385f1cb3faa51e2075c5`。兩筆 `gateway_message_deliveries` 均 `sent`，`worker_dispatches.worker_version=1`。兩則共用同一 Gateway Session `chat_accb856586f3c3fbd1edf4ca`。<br>4. 最終庫：version 8、integrity `ok`、FK `[]`；17 tasks／13 runs／13 sessions／1 gateway session／2 messages／2 deliveries／4 interactions；重複 event key 0、重複 delivery key 0、孤兒 0。沒有新增 migration、沒有修改 schema、沒有修改 Feature Flags。<br>5. **明確界線**：重放驗證的是「重啟後 handler 與資料鏈路」，不是 live WebSocket `MESSAGE_CREATE`；live ingress 仍需下一次自然 Discord 訊息確認。不得把重放結果寫成 live PASS。<br>6. 運維缺口：目前沒有 Windows 服務／工作排程 auto-start；主機重開後必須手動 `npm run gateway`。本階段不改系統設定，僅記錄；下一次自然訊息可直接作為 live ingress 驗收，不需重送 A／B。 |
| 約束 | 不把 Token／Public Key／Artifact Secret 寫入 DB、日誌或文件；不重跑 Bootstrap；不改 LINE；不啟動 Express／LINE／Ollama／模型／GPU／Streaming／背景 Worker；不建立第二套 Task Engine；不修改 schema 或 Feature Flags；不降低既有測試斷言；不 commit／push／reset／checkout／clean／stash／restore。 |

## D-2026-11-30-22 — P5.4.4 Gateway 穩定性、單一實例與 Windows 使用者層級自動啟動

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-30 |
| 狀態 | 已實作並以單元測試驗收；開機自動啟動的即時驗收需下次登入或手動觸發 |
| 原因 | 主機重開後 Gateway 不會自動啟動，且沒有防止重複啟動、健康快照或異常退出重啟；這是 P5.4.3 訊息漏接的運維根因。 |
| 影響 | 1. 新增 `src/services/gateway/gatewayLifecycle.js`：PID 鎖（`O_EXCL` 建立、同 PID 可重入、過期鎖可接管、只釋放自己的鎖）、Health 快照原子寫入、append-only 失敗 JSONL。2. 新增 `gatewaySupervisor.js`：異常退出以指數退避重啟（預設 2s→60s、5 次／5 分鐘），乾淨退出或 SIGINT／SIGTERM 不再重啟；不啟動 LINE／Ollama／模型／背景 Worker。3. `scripts/gateway-run.js` 加入鎖、Health、失敗紀錄、`uncaughtException`／`unhandledRejection` 與關閉時釋放鎖／移除 Health。4. 新增 `scripts/gateway-supervisor.js`、`scripts/gateway-status.js`（唯讀）、`scripts/gateway-autostart.ps1`（目前使用者 AtLogOn、非最高權限）與 `gateway-autostart.cmd`。5. 重複啟動以 exit code 0 結束並記錄，避免與 Supervisor 互打。 |
| 約束 | 不殺掉非本專案的 node 程序；不以名稱 pattern 終止；不使用最高權限；不啟動 LINE／Ollama／模型；不修改既有憑證。 |

## D-2026-11-30-23 — P5.5 Slash Command、3 秒 defer 與權限邊界

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-30 |
| 狀態 | 已實作；Mock 測試 10／10；真實 Discord Application Command 驗收待人工操作 |
| 原因 | P5.4.3 的文字指令只覆蓋部分操作；Discord 要求 Interaction 3 秒內 ACK，原本「先執行再 callback」在 Chat／Task 路徑可能超時；`/status`、`/task show`、`/worker status` 尚未對齊。 |
| 影響 | 1. 新增 `discordCommands.js`：root `help`／`status`／`task`／`worker` 與 subcommand 定義、bulk overwrite 註冊；`scripts/discord-register-commands.js` 支援 global／guild／dry-run。2. Transport 新增 `deferInteraction`（type 5／6）、`editOriginalInteractionResponse`、`followupMessage`；Gateway 先以唯讀 `GatewayCore.authorize()` 判斷權限，再 defer，執行後 edit original，失敗才 follow-up。3. `parseCommand` 新增 `/status` overview、`/task show`、`/worker status`，Slash 選項 `task_id`／`worker_id`／`text` 正規化到既有 action。4. Idempotency 仍由 `gateway_interactions.event_key` 原子 claim；Adapter 不寫 DB、不執行 Worker。5. `/workspace repo status|clone|attach` 經 `WorkspaceRepoService`，owner-only。 |
| 約束 | 不建立第二套 Task Engine；不提供任意 terminal 入口；viewer 唯讀；不降低既有權限檢查；真實 Slash 驗收不得以 Mock 冒充。 |

## D-2026-11-30-24 — P5.6 Workspace／Repo 與 Coding Worker 邊界、Migration 009

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-30 |
| 狀態 | 已實作；以臨時真實 Git repo + Fake Runtime 驗收；正式 Repo 與真實模型 NOT TESTED |
| 原因 | `today-ai-main` workspace 只有隔離目錄，沒有 Repo、branch 或 Worker 邊界；Coding Worker 需要可審核的變更流程，且不得修改 Workspace 以外的路徑。 |
| 影響 | 1. `009_p5_6_workspace_repo.sql`（additive）：`workspaces.git_subdir`。2. 新增 `workspaceRepoService.js`：provisionProject、clone（固定 `git clone` argv、URL 白名單）、attach（必須在 workspace 內、真實路徑與 git top-level 雙重檢查）、repositoryStatus、prepareCodingTask（乾淨工作區＋任務分支＋pre-run checkpoint）、submitChanges（經 Change Proposal Service，不直接寫檔）、collectDiff、runTests（固定 `npm test`）、finalizeTask（artifact／checkpoint／handoff／task_events）。3. 所有 git／npm 仍由 `commandService` + `commandPolicy` 執行；修正 npm `.cmd` 的引號與 `windowsVerbatimArguments`，讓 npm／npx 可正常執行。4. 正式庫已備份並套用 009：version 9、integrity ok、FK 0。 |
| 約束 | Repo 必須在 Workspace 內；拒絕 `..`、絕對路徑、secret 檔與非 git 目錄；不在 proposal 建立階段寫檔；Worker 不執行真實模型。 |

## D-2026-11-30-25 — P5.7／P5.8：VS Code 延後、Computer Use 不接入正式流程

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-30 |
| 狀態 | 決策有效；兩者均只產出文件，無執行路徑變更 |
| 原因 | P5.6 尚未以真實 Repo／模型完成端到端驗收；同時「以 UI 自動化操作已登入 AI App 使用訂閱額度」與主要供應商條款衝突（Anthropic 禁止非 API 的自動化存取；OpenAI SIWC 要求使用者控制、禁止共享方案與規避用量）。 |
| 影響 | 1. P5.6 未穩定前不實作完整 VS Code Extension；先鎖定 API 契約與最小骨架（`p5-7-vscode-integration.md`）。2. 不實作「登入既有 AI App」provider；正式 Worker 只使用 Cloud API 或已授權 Local Runtime；Computer Use 未來只作為 P8 的受控 tool，預設關閉、逐步授權。3. 研究與條款依據見 `p5-8-provider-computer-use-research.md`。 |
| 約束 | 不將未驗證的 UI 自動化接入 Worker；不在 Extension 保存金鑰；不讓 VS Code 成為 Core 的必要條件。 |

## D-2026-11-30-26 — 啟用 `TASK_ENTRY_TASK=on`

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-30 |
| 狀態 | 有效；僅新增此一 flag，未改動其他環境變數 |
| 原因 | P5.5 的 `/task create` 必須經 `EntryDispatch.dispatchTask()` 才會進入 Worker／Engine；`off` 時只會回退 legacy 並讓 Task 停在 pending，與 P5.5／P5.6 的目標不符。 |
| 影響 | `.env` 新增 `TASK_ENTRY_TASK=on`（不輸出其他內容）。`gateway-run.js` 啟動時記錄 `task:on`。`TASK_ENTRY_CHAT` 維持 `on`、`TASK_ENTRY_PLAN` 維持 `off`；Plan 仍由 BackgroundExecutionWorker 負責。若需回滾，將 flag 改回 `off` 即可，不需要 migration。 |
| 約束 | 不改 Provider ladder（仍以 fake 優先）；不啟用真實模型；不修改 Discord／Google／GitHub 憑證。 |

## D-2026-11-30-27 — 正式 Coding Workspace 以 local clone 建立

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-30 |
| 狀態 | 有效 |
| 原因 | P5.6 要求以目前 Repo 建立隔離 Workspace。`commandPolicy` 不允許絕對路徑參數，無法用既有 `cloneRepository`（URL-only）完成；直接讓 Worker 修改原始開發目錄則違反隔離要求。 |
| 影響 | `workspaceRepoService.cloneLocalRepository()` 以 `execFile('git', ['clone','--no-hardlinks','--',sourceReal,target])` 建立 clone；`sourcePath` 必須是存在 `.git` 的絕對路徑、來源與 workspace 不得重疊、目標必須在 workspace 內且為空。這是唯一的「讀 workspace 外路徑」provisioning 例外，之後所有 git／npm 仍經 `commandService`。Demo 再把目前工作樹 overlay 到 clone（排除 `.git`／`node_modules`／`data`／`.env`／dot dirs）並建立 baseline commit，讓 diff 可審核。 |
| 約束 | 不 commit／push 原始 Repo；不刪除原始資料；不複製 `.env`、`data/`、`.workspaces`、`node_modules` 到 clone。 |

## D-2026-11-30-28 — Coding API 與提案路徑前綴

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-30 |
| 狀態 | 有效 |
| 原因 | VS Code Extension 只能透過 HTTP API；P5.6 當時只有 Service。另有一個實測缺陷：Repo 在 workspace 子目錄時，Proposal Service 以 workspace 根為基準，核准後檔案會寫到 `ws/docs/...` 而不是 `ws/repo/docs/...`。 |
| 影響 | 新增 `src/routes/coding.js`（snapshot／diff／prepare／changes／tests／finalize／artifacts／handoffs／repo clone／attach／status）。`submitChanges()` 自動把 repo 相對路徑加上 `git_subdir/` 前綴，回傳時再轉回 repo 相對路徑。`collectDiff()` 對 untracked 檔先 `git add --intent-to-add`，讓新檔案出現在審核 diff。`runTests()` 新增受驗證的 `testTarget`（單一 `test/<name>.test.js`）。 |
| 約束 | 所有端點 owner 只取自 `req.user`；不新增 schema；不繞過 Change Proposal 直接寫檔。 |

## D-2026-11-30-29 — VS Code Extension 實作與 VSIX 打包

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-30 |
| 狀態 | 有效（已安裝） |
| 原因 | P5.7 要求可實際安裝使用的 Extension，而不只是規格。 |
| 影響 | `vscode-extension/`：`src/api.js`（CoreClient）、`src/state.js`（狀態／樹／Webview）、`src/extension.js`（TreeProvider／命令／SecretStorage）。12 個命令、2 個 view。`scripts/build-vsix.js` 以 OPC 格式打包並解壓驗證；`code --install-extension` 已成功安裝 `project-comet.project-comet-stella@0.1.0`。 |
| 約束 | 不把密碼寫入設定；cookie 存 SecretStorage；Extension 不直接操作 SQLite；Core 不需要 VS Code 才能運作。 |

## D-2026-11-30-30 — Proposal 儲存與 Memory 的本地界線

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-30 |
| 狀態 | 已知限制，暫不變更 |
| 原因 | `changeProposalService` 為 in-memory TTL；`MemoryService.default()` 在設定 `DATABASE_URL` 時選 Postgres store（本地缺表），未設定時為進程內 store。 |
| 影響 | VS Code／Discord 核准必須在建立 Proposal 的同一個 Core 進程；Core 重啟後 Proposal 消失。P5.6 demo 以 `MemoryService`＋`MemoryMemoryStore` 寫入 Memory（同一 API、不偽造資料），因此 demo 的 Memory 只存在該進程。正式跨重啟保存需在 P6／P7 設計，不在本階段偷跑 migration。 |

## D-2026-11-30-31 — Provider 架構文件化、Computer Use 仍不接入

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-11-30 |
| 狀態 | 有效 |
| 原因 | P5.8 要求 Provider 可替換、能力／逾時／重試／成本明確；UI 自動化條款風險已於 D-2026-11-30-25 確認。 |
| 影響 | 新增 `docs/strategy/p5-8-provider-architecture.md`；Roadmap P6～P8 補上與 Provider 介面的接口與界線。維持 `fake` 優先 ladder，未新增 provider、未呼叫真實模型、未啟動 Ollama。 |
| 約束 | Computer Use 只能是 P8 的受控 Tool，不是模型來源；不得代操需登入的第三方服務。 |

## D-2026-12-01-32 — VS Code Extension 改為 Stella Sidebar（Webview 優先）

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-01 |
| 狀態 | 有效 |
| 原因 | P5.7 以命令面板／TreeView 為主，使用者仍需記憶命令；P5.9 要求類似 Cline 的獨立助理工作介面，以自然語言管理 Project／Workspace／Task／Worker。 |
| 影響 | Activity Bar 只保留一個 `comet.sidebar` webview（`type: webview`）；命令面板縮至 `comet.open`／`connect`／`setCoreUrl`／`logout`／`refresh`。UI 拆成 `views/sidebar.js`、`media/js/app.js` 與 chat／tasks／review／more 模組，沒有單一巨大 Webview。 |
| 約束 | Extension 只能走 Core HTTP API；不讀寫 SQLite、不執行 git／npm／Worker／模型；Core 不依賴 VS Code。 |

## D-2026-12-01-33 — Stella Chat 使用 deterministic intent ＋ SQLite 對話

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-01 |
| 狀態 | 有效 |
| 原因 | 本階段不得啟動 Ollama／下載模型／呼叫真實 LLM；但 Chat 必須真的建立 Task、顯示歷史、控制任務，而不只是靜態畫面。 |
| 影響 | `src/services/stella/intentParser.js` 以純函式解析中英文意圖；`StellaChatService` 呼叫既有 TaskService／TaskControlService／Proposal Service。Migration 010 additive 新增 `stella_conversations`／`stella_messages`（owner-scoped）。Chat 對核准只回傳 `confirm_proposal` 動作，永不自行 apply。 |
| 約束 | 不新增第二種 Task／Session 概念；TaskService 的 `conversationId` 由 Stella conversation 推導。未來 LLM 對話只能替換 intent 產生方式，不能繞過既有服務與審核閘門。 |

## D-2026-12-01-34 — Workspace 自動綁定以 local clone／來源路徑重用

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-01 |
| 狀態 | 有效 |
| 原因 | VS Code 開啟的是使用者原始 checkout；直接 attach／寫入會破壞隔離與安全邊界。P5.6 已有 `cloneLocalRepository()`（D-2026-11-30-27）。 |
| 影響 | `POST /api/workspaces/resolve` 接收 VS Code folder absolute path：若 owner 已有 workspace 的 `git_repository.sourcePath` 指向同一 realpath 則重用；否則 provision＋local clone。`cloneLocalRepository()` 現在把 `sourcePath` 寫入既有 `git_repository` JSON（無 schema 變更）。原始 checkout 只被 Git 讀取。 |
| 約束 | 不直接 attach 使用者工作目錄；不刪除舊 workspace；P5.7 以前的 workspace 無 `sourcePath`，首次會新建隔離 clone。 |

## D-2026-12-01-35 — 原生 Diff 與 Artifact 以虛擬文件提供

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-01 |
| 狀態 | 有效 |
| 原因 | 需求指定 VS Code 原生 Diff Editor；Extension 不得直接讀 Core workspace 檔案。 |
| 影響 | Core 新增 `GET /api/tasks/:id/diff/file?path=`（HEAD vs 工作樹）與 artifact content API；Extension 以 `comet-diff:`／`comet-artifact:` TextDocumentContentProvider 將 owner-scoped HTTP 內容載入記憶體，再以 `vscode.diff` 開啟。敏感檔（`.env` 等）、越界、二進位、過大檔案拒絕。 |
| 約束 | 內容只存在 Extension 進程記憶體；不落地、不寫入使用者 workspace；Proposal 核准仍走既有 apply 路徑。 |

## D-2026-12-01-36 — 任務控制的共用語意與 Gateway 邊界

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-01 |
| 狀態 | 有效 |
| 原因 | IDE 需要 Pause／Resume／Cancel，但 P5.5 的控制邏輯在 GatewayCore 內部，沒有 HTTP 形式；直接重寫 Gateway 風險過高。 |
| 影響 | 新增 `TaskControlService` 與 `POST /api/tasks/:id/{pause,resume,cancel}`，實作與 Gateway 相同的 terminal／leased／in-flight 保護，resume 經 EntryDispatch 重新派遣。Gateway 程式未修改；兩者目前共用 Task／Queue 狀態語意。 |
| 約束 | Owner 只取自 `req.user`；不提供任意 queue／worker 操作；未來若抽共用 service，需保持 Discord 行為不變並以 P5.5 專項回歸。 |
## D-2026-12-01-37 — 指定 Worker 是「偏好的驗證」，不是繞過選派

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-01 |
| 狀態 | 有效 |
| 原因 | P5.18 需要在 Chat 指定 Worker，但既有 Orchestrator 是唯一選派者；若讓 UI 直接指定並跳過 Model Router／資源檢查，會破壞 P4 的權限與併發保證。 |
| 影響 | `WorkerRegistry.findForTask({workerId})` 在交易外驗證存在（404）、啟用（409 `WORKER_DISABLED`）、taskType／capability／tool（409），不合法直接拋錯、不自動改派。`WorkerOrchestrator.dispatch({workerId})` 只把已驗證的 worker 傳入原有流程，仍呼叫 Model Router、取得模型租約、檢查 runtime。`EntryDispatch.dispatchTask()` 沿用 Task metadata 的 `workerSelection`，指定 Worker 時不建立預設 Worker。 |
| 約束 | 選擇以 Task metadata 保存（`metadata_json`，無 migration）；派遣列記錄 `selection` 供稽核。Chat 在建立 Task 前就驗證 Worker，避免留下未派遣的孤兒 Task。指定 Worker 之後被停用時，派遣以 409 失敗而不是改派。 |

## D-2026-12-01-38 — Chat Auto 模式建立即派遣，新對話為草稿

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-01 |
| 狀態 | 有效 |
| 原因 | 實測顯示使用者建立 Task 後不知道還要按「派遣」，Task 永遠停在 pending；「新對話」因 `refresh()` 自動選取第一個對話而失效。 |
| 影響 | `StellaChatService.create_task` 建立後直接呼叫 `EntryDispatch.dispatchTask({wait:false})`，回覆實際派遣狀態與原因，失敗才顯示重試；`CometController.newChatDraft` 讓新對話在首次送出前不建立 conversation，refresh 不再改寫選取。Task 列表改讀 `GET /api/tasks/overview`（批次 dispatch／queue／run／checkpoint），Extension 0.3.0 以八階段與字體設定呈現。 |
| 約束 | 使用者仍不管理 TaskRun／Session；派遣失敗不得靜默建立替代 Task；舊 Core 沒有 overview 時 Extension 退回 `/api/tasks`。 |

## D-2026-12-02-39 — Knowledge 是獨立資料域

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | 文件、程式碼與技術資料需要長期保存與引用，但與 P3 Memory（偏好／經驗）及 P2 Execution State（Task／Run／Session／Checkpoint）語意不同；混用會讓記憶污染與權限邊界失控。 |
| 影響 | 新增 `knowledge_*` 七張表（migration 011），不改既有表；Knowledge 不寫入 `memory_entries`，也不改 Task 狀態。Task 只能在執行前取得 bounded context。 |
| 約束 | 不得把 Task 執行紀錄自動倒進 KB；目前沒有自動萃取，未來需明確的候選／審核流程。 |

## D-2026-12-02-40 — 全文搜尋永遠可用，Embedding 是可替換 Provider

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | 不能為了 P6 強制啟動 Ollama、下載模型或呼叫付費 API；但 Retrieval 介面必須可扩展到語意檢索。 |
| 影響 | `EmbeddingProvider` 介面（`embed(texts)`）＋`none`／`fake`；`auto` 只在 provider `semantic:true` 使用 hybrid，Fake 明確 `semantic:false`。FTS5 與 CJK bigram 永遠可用，embedding 失敗只標記 index state failed。 |
| 約束 | 不得宣稱 Fake 向量是語意 embedding；未實作的 Ollama／雲端／reranker／vector DB 不列入完成。 |

## D-2026-12-02-41 — Task Knowledge Context 有預算與 Worker 權限

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | 直接把檢索結果塞進 prompt 會擠掉 P3 memory 與 Task 內容，也可能讓 Worker 取得未授權知識。 |
| 影響 | `KnowledgeContextService.forTask()` 在 attempt 交易前執行；預設 800 tokens（上限 4000），從 memory section 扣除；Task metadata 可 `enabled:false` 或指定 `sourceIds`；Worker 需 `*` 或 `knowledge.read`。context 以 `<knowledge_context>` 包住並標示不可信。失敗不阻塞 Task。 |
| 約束 | 不輸出半個 chunk；不把文件內容當系統指令；不得以 Task metadata 繞過 owner／project／workspace scope。 |

## D-2026-12-02-42 — 檔案匯入只經 Workspace sandbox

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | Knowledge 需要讀取檔案，但 API 不能變成任意檔案讀取器；也不能讓 path traversal／symlink 取得沙箱外內容。 |
| 影響 | `KnowledgeService.importFile()` 只接受 owner 可存取的 Workspace，路徑經 `resolveSandboxPath`（`..`、percent-encoding、NUL、絕對路徑逃逸、realpath containment）；檔案 4 MiB、文字 2 MiB、目錄 200 檔、PDF 25 MiB／2M 字元、單文件 2000 chunks。 |
| 約束 | 二進位／非 UTF-8 內容拒絕；文件內容不執行、不 render；API 專用 3 MiB body parser，其餘路由維持 100kb。 |

## D-2026-12-02-43 — 來源刪除是完整硬刪除

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | 只標記 deleted 會讓 chunks／FTS／embeddings 繼續被檢索，造成資料外洩與幽靈結果；Knowledge 沒有需要保留的業務歷史。 |
| 影響 | `DELETE /api/knowledge/sources/:id` 在交易內刪 embeddings、source，cascade documents／chunks；FTS 由 repository 同交易清除。回傳移除數量；`knowledge_retrievals` 稽核保留。 |
| 約束 | Extension 需 modal 確認；不得刪除其他 owner 的來源（404）；不得以此刪除 Workspace 或 Task 資料。 |

## D-2026-12-02-44 — SQLite 是唯一權威，Neon 只收非同步鏡像

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | 雙主寫入會讓離線、衝突與還原來源不明；P7 必須保證本機 Task／Chat／Worker 不因外網失敗而停擺。 |
| 影響 | `SyncService` 只讀取已 commit 的 outbox，provider 在交易外呼叫；Neon 端為 `comet_sync_events`＋`comet_sync_entities` 快照，不提供 pull／write-back。未設定 `DATABASE_URL` 時同步回 `not_configured`，本機功能完整。 |
| 約束 | 不得以同步成功作為本機寫入前提；不得把 Neon 當成第二個主庫或唯一備份；連線字串不得輸出。 |

## D-2026-12-02-45 — Outbox 以 lease＋退避＋冪等鍵可靠重試

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | P1.5 只有 pending／synced／failed 與簡單 lease，無法區分處理中、崩潰恢復與部分失敗。 |
| 影響 | migration 012 重建 `sync_outbox`（保留所有列）：新增 `processing`、`next_attempt_at`、`entity_version`、`synced_at`；claim 原子化、過期 lease 回 pending、指數退避（5s×2^n，上限 1h）、預設 8 次後 failed。provider 以 `event_key` 去重，重播不重複套用。 |
| 約束 | 同步網路 I/O 不得持有 SQLite 寫入交易；不得刪除既有 outbox 列；不得讓同步錯誤直接回傳到 Task／Chat 請求。 |

## D-2026-12-02-46 — 衝突先記錄，本機資料不自動被覆蓋

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | Neon 遠端版本可能較新（另一安裝或重播），靜默 last-write-wins 會遺失本機最新資料。 |
| 影響 | provider 回報 `remote_version_newer` 時寫入 `sync_conflicts`，事件終止 `failed`，本機表不動。`local_wins` 由使用者明確選擇，加 `_force` 並使用新 idempotency key 重送；`deferred` 只關閉衝突、保留事件。同一 entity 已有更新 synced 事件時，舊重試標記 superseded，不製造假衝突。 |
| 約束 | 不得自動 resolve；不得以衝突處理刪除本機資料；每次 resolve 需留稽核。 |

## D-2026-12-02-47 — 備份與還原必須可驗證且先保留現場

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | 只看檔案存在或 integrity 不足以證明可還原；P6 Knowledge 也必須納入。 |
| 影響 | 備份驗證 integrity、schema version、FK、核心表與每表筆數；`backup_records` 記錄 ready／failed／pruned／restored。還原需 `confirm:"RESTORE"`，先建 pre-restore 快照，還原後重驗 schema／FK／row counts，失敗放回安全快照。API 與 `scripts/p7-backup.js` 共用 BackupManager。 |
| 約束 | 不得在正式 DB 上演練還原；不得刪除非本服務命名的備份；不得降低 integrity／FK／筆數斷言。 |

## D-2026-12-02-48 — Roadmap 重整為 P8–P11

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | MCP／整合安裝成本已成為跨 Repo 使用的主要瓶頸；原 P8 Computer Use 之前需要統一 MCP、憑證與工具權限治理。 |
| 影響 | P8 = MCP & Integration Platform（統一 Registry、OAuth／API Key 精靈、Connector 自動安裝、工具權限）；P9 = Repository & Extension Ecosystem；P10 = Computer Use（原 P8）；P11 = Autonomous Agent。舊文件中的 P8 若指 Computer Use，以新 Roadmap 為準。 |
| 約束 | P8 不得把 credential 寫入 repo／DB 明文／log；P10／P11 不得繞過 P4 權限與既有核准閘門。 |

## D-2026-12-02-49 — MCP Registry 以 SQLite 為唯一權威

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | 需要跨 Repo／Extension 共用 server 定義、版本、健康與工具，但不得引入第二個寫入權威。 |
| 影響 | migration 013 新增 P8 表；server／version／credential／tool／permission／audit／health／plan／event 全在 SQLite；runtime transport 只在記憶體。Owner 一律由 session 注入，scope 以 `scope_key` 實作。 |
| 約束 | 不改 P1–P7 既有表；不雙寫 Neon；client 不得提供 owner；P8 失敗不得阻塞 native tools。 |

## D-2026-12-02-50 — MCP 憑證使用 Core secret store，不進 DB 明文

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | MCP 憑證常以 env／header 注入外部程式；若落 DB 明文或 log，備份與 Extension 都會成為外洩面。 |
| 影響 | AES-256-GCM；master key 來自 `MCP_SECRET_KEY` 或 `data/mcp-secrets.key`（0600、gitignore）；DB 只存密文／fingerprint；API 無讀回 secret；OAuth code＋PKCE＋state。 |
| 約束 | 不把 key file 提交或同步；不在 log／錯誤／webview 放 secret；這不是 OS keychain，同 OS 使用者仍可讀 key file。 |

## D-2026-12-02-51 — 安裝必須是 hash 化、單次、可拒絕的計畫

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | Repo manifest 可能執行外部命令或引導 first-run 下載；不能讓「掃描」直接變成「安裝／執行」。 |
| 影響 | analyze 產生 plan；`approvalHash = sha256(sourceHash:manifestHash)`；TTL 15 分鐘、單次使用；install 後不自動 start；不 clone repo、不執行 npm install；README 只產生建議。 |
| 約束 | 不得以 planId 取代 hash；不得自動採用 README 命令；未核准不得安裝。 |

## D-2026-12-02-52 — stdio 以最小權限啟動，只清自己的 process tree

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | MCP stdio server 是外部程式；必須避免 shell injection、env 全量繼承與孤兒 process。 |
| 影響 | `spawn` 陣列、`shell:false`、最小 env、cwd 限制、2 MiB line、timeout、stderr bounded／redact；Windows `taskkill /T /F` 只殺自己的 PID tree；`build-check` 僅新增 stdioTransport。 |
| 約束 | 不把外部 server 說成 sandbox；不繼承 parent 全 env；不以名稱 pattern 殺 process；stop／uninstall／shutdown 必須清理。 |

## D-2026-12-02-53 — MCP 工具永遠 explicit grant，Worker wildcard 不適用

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-02 |
| 狀態 | 有效 |
| 原因 | P4 `toolPermissions:['*']` 是 native tools 的便利預設；若延伸到 MCP，任何 Worker 都能呼叫任意外部工具。 |
| 影響 | `mcp_permissions` 獨立表；每個 Worker × server × tool 需 grant；high risk 另需 approved context；allow／deny 寫 `mcp_tool_audit`（不含參數／結果／secret）；工具輸出標示 untrusted。 |
| 約束 | 不得讓 wildcard 自動授權 MCP；不得以 prompt 約束取代 permission gate；不得在 audit 寫入敏感內容。 |

## D-2026-12-03-54 — Canonical Event Stream 以 SQLite seq 為 replay 權威

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-03 |
| 狀態 | 有效 |
| 原因 | 舊 runtime `onEvent` 只在執行結束落庫，UI 無即時 fan-out、重連與 replay。 |
| 影響 | `event_streams.last_seq`＋`UNIQUE(stream_id, seq)` 在同一交易配號；envelope v1；SSE／JSON 都以 `since` replay；redaction、8,000 字元與 16 KiB payload 上限；subscriber 上限 50。 |
| 約束 | SQLite 仍是唯一權威；事件流不是第二個 Task 狀態機；secret 與音訊不得進事件。 |

## D-2026-12-03-55 — Worker Driver 只決定執行方式，ACP 不得成為第二個 Orchestrator

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-03 |
| 狀態 | 有效 |
| 原因 | P4 Worker 的 `runtime` 只是字串，缺少可治理的外部 Agent 邊界。 |
| 影響 | `worker_driver_bindings` 區分 native／ACP；ACP worker `runtime='acp'`；ACP 只執行 prompt，不寫 Task／DB、不派遣 Worker；driver 變更 bump version。 |
| 約束 | Comet 永遠是唯一 Orchestrator；外部 Agent 只能經 ACP adapter。 |

## D-2026-12-03-56 — ACP stdio 採 allowlist、argv 與最小環境

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-03 |
| 狀態 | 有效 |
| 原因 | ACP 需啟動外部 CLI，但不得引入 shell injection、全量 env 或孤兒 process。 |
| 影響 | 只允許 node／npx／uvx／python／claude／codex／gemini／cursor-agent／opencode；`spawn` 陣列、`shell:false`、只帶宣告的 envKeys、2 MiB line、timeout、只殺自身 process tree；`build-check` 新增 `acpClient.js` 為窄邊界。 |
| 約束 | 不把 ACP 程序說成 sandbox；不以名稱 pattern 殺 process。 |

## D-2026-12-03-57 — Permission Broker 不建第二套 grant

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-03 |
| 狀態 | 有效 |
| 原因 | native approval、Worker `toolPermissions`、P8 MCP grant 已並存；新增集中層若再存 grant 會分裂權限真相。 |
| 影響 | `permission_requests` 只存請求；MCP 直接委派 P8 `PermissionManager`；native／ACP 用 Worker allow-list；remember 才回寫既有 grant；TTL 到期 fail-closed。 |
| 約束 | Worker `*` 不授權 MCP；不得以 pending 請求代替已核准 grant。 |

## D-2026-12-03-58 — 語音層與 Orchestrator 分離，音訊不落盤

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-03 |
| 狀態 | 有效 |
| 原因 | 語音輸入是入口，不是新的執行權威；音訊與金鑰不得進 repo、DB 明文、log 或 Extension state。 |
| 影響 | VoiceService 只輸出 transcript；Typeless 只在 Core 端呼叫；金鑰用 P8 SecretStore AES-256-GCM；`voice_sessions` 只存狀態與可選 transcript；Fake STT 供離線測試。 |
| 約束 | 不假稱跨任意應用插入；無金鑰時明確失敗，不回退未授權 provider。 |

## D-2026-12-03-59 — Repo bootstrap 僅在 workspace 沙箱以 exact hash 寫入

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-03 |
| 狀態 | 有效 |
| 原因 | 一鍵 bootstrap 不能變成任意 clone／install／覆寫使用者檔案。 |
| 影響 | 3 個內建模板；plan 逐檔 sha256、15 分鐘 TTL、單次核准；衝突（含 symlink）拒絕；temp＋rename 寫入；rollback 只刪內容仍相符的自建檔；`repo_bootstrap_files` 保存 rendered content（非 secret）。 |
| 約束 | 不 clone、不執行 npm install、不改既有檔案、不刪使用者修改過的檔案。 |

## D-2026-12-03-60 — 專案設定分層與版本回滾，secret 一律拒絕

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-03 |
| 狀態 | 有效 |
| 原因 | 設定需要可繼承、可審計、可回滾，且不能成為 secret 的旁路。 |
| 影響 | builtin < persisted（`project_configs`）< `.comet/config.json`；版本遞增與 activate；key 名稱含 secret／token／password 等一律拒絕；上限 100 KiB。 |
| 約束 | 遷移只回傳建議、不自動寫檔；secret 只能進 SecretStore。 |

## D-2026-12-03-61 — Extension 只做相容矩陣與 detached 簽章驗證

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-03 |
| 狀態 | 有效 |
| 原因 | P9 需要拒絕不相容版本與驗證套件，但不建立市集與發佈者 PKI。 |
| 影響 | 0.7.x current、0.6.x deprecated、<0.6 unsupported；Core API 1.0、schema 14；Ed25519 detached signature；未配置公鑰回 `unsigned`，不假稱已簽章。 |
| 約束 | 不做市集、自動下載／安裝或憑證簽發；`unsigned` 不得被視為 trusted。 |

## D-2026-12-04-62 — Computer Use 以可插拔 Driver 實作，Playwright 不列為必要依賴

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-04 |
| 狀態 | 有效 |
| 原因 | 引入 Playwright 會增加安裝體積、Chromium 下載與 CI 非 hermetic；P10 需要的是可替換的執行面，而不是特定廠商。 |
| 影響 | `ComputerDriverRegistry` 介面（probe／execute／close／fork）；fake browser／desktop 為內建；Playwright 以 lazy `require` adapter 提供，未安裝時 health 回 `playwright_not_installed`，不自動下載。 |
| 約束 | 真實瀏覽器能力一律標 NOT TESTED；不得為了測試而下載 Chromium。 |

## D-2026-12-04-63 — Action 必須先過嚴格 schema，plan 由呼叫端提供

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-04 |
| 狀態 | 有效 |
| 原因 | 讓模型自由產生每一步電腦操作，等於把不確定性放進安全邊界；未知 action 也可能變成萬用執行器。 |
| 影響 | 21 種 action 白名單、未知欄位拒絕、長度／座標上限、http(s) 且不得含帳密；`compilePlan` 只接受結構化 steps，步數 40（硬上限 200）。 |
| 約束 | 不引入 LLM planner；缺 plan 時 `computer_use` runtime 回 `COMPUTER_PLAN_REQUIRED`。 |

## D-2026-12-04-64 — 核准綁定 fingerprint 並單次消費

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-04 |
| 狀態 | 有效 |
| 原因 | 「允許 computer_use」這種工具級授權無法防止核准被擴大或重放到另一個操作。 |
| 影響 | `approval_fingerprint = sha256(driver\|type\|target\|args\|scope)`；`computer_actions` 存 `approval_request_id`／`approval_fingerprint`／`consumed_at`；`consumeApproval` 以 SQL CAS 實作單次使用；mismatch／expired／replay 一律拒絕。 |
| 約束 | 不改 P9 `PermissionBroker` 的 grant 權威；remember 不會建立永久 computer 授權。 |

## D-2026-12-04-65 — Windows 桌面輸入預設關閉，需雙重 opt-in

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-04 |
| 狀態 | 有效 |
| 原因 | 驅動真實滑鼠／鍵盤是最高風險能力，不能因部署而默認開啟。 |
| 影響 | `WindowsDesktopDriver` 需 `allowRealInput: true` 且 `consentToken` ≥8 字元；否則回 `COMPUTER_REAL_INPUT_DISABLED`，不啟動任何程序；非 Windows 回 `unsupported_platform`。 |
| 約束 | 自動化測試永遠使用 fake desktop driver；未以真實輸入驗收。 |

## D-2026-12-04-66 — Artifact 與事件分離，bytes 不進 payload／DB

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-04 |
| 狀態 | 有效 |
| 原因 | 截圖可能含敏感畫面；16 KiB 事件 payload 也不適合放二進位。 |
| 影響 | `data/computer-artifacts` 受控目錄、產生檔名、`wx`、realpath symlink 檢查、8 MiB、類型白名單；DB 只存 relPath／sha256／bytes／contentType；事件只記 artifact 引用。 |
| 約束 | `GET /api/computer/artifacts/:id` 預設不回內容；`content=1` 才回 base64；非圖片不進 webview。 |

## D-2026-12-04-67 — Computer Use 是既有 Task 上的 runtime，不是第二套狀態機

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-04 |
| 狀態 | 有效 |
| 原因 | 新增第二套 Task 狀態或 dispatcher 會破壞 P2／P4 的單一權威與 checkpoint 語意。 |
| 影響 | `computer_use` 註冊到 `RuntimeRegistry`，由 `WorkerOrchestrator.dispatch()` 派遣；`computer_sessions.task_id` 只外鍵既有 Task；session 進度與 checkpoint 自成一套但不改 Task 狀態。 |
| 約束 | 不直接開 SQLite 寫 Task；不新增 `/api` auth 或 grant store；computer service 只透過 repository 存取自己的表。 |

## D-2026-12-05-68 — 用量監控只接受可追溯的唯讀來源，缺資料即 `unavailable`

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-05 |
| 狀態 | 有效 |
| 原因 | Claude Code／Antigravity／Freebuff 都沒有官方文件化的本機用量 API；用非官方端點或瀏覽器登入資料抓數字會誤導且越界。 |
| 影響 | 三個 Provider 只讀 `data/usage-imports/<provider>.json`（`manual_import`）；缺檔回 `unavailable`、結構錯誤回 `error`，不推估、不以 0 代替；Computer Use 唯讀路線只接受 `sourceType:computer_use` 的人工匯入。 |
| 約束 | 不讀 Cookie／Token／登入資料；不呼叫非官方 API；不做購買／付款／訂閱／帳戶修改。 |

## D-2026-12-05-69 — 額度以 provider×model×quotaType 分組，永不跨單位相加

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-05 |
| 狀態 | 有效 |
| 原因 | 5 小時、每日、每週窗口與不同模型（Freebuff GPT Luna／DeepSeek Slow）代表不同資源；相加會產生不存在的「總剩餘」。 |
| 影響 | `cycleKey = quotaType|resetAt`；`usageValue`／`remainingValue` 各自保留單位；percent 僅在 used＋limit 齊備時推導；Dashboard 與 history 皆分組呈現。 |
| 約束 | 圖表不得把不同單位或週期加總；reset 產生新週期，不覆蓋舊觀測。 |

## D-2026-12-05-70 — Usage 與 Computer Use 分層，Provider 不取得工具權限

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-05 |
| 狀態 | 有效 |
| 原因 | 用量監控若與桌面自動化耦合，會讓「讀數字」變成可執行動作的入口。 |
| 影響 | Provider 只回傳 raw observation；SQLite 僅經 `usageRepositories`／Unit of Work；Collector 無 orchestrator／tool 權限；Computer Use 只提供畫面擷取，不負責計算、歷史或 Dashboard。 |
| 約束 | Refresh 無 App 副作用；不新增第二套 Orchestrator。 |

## D-2026-12-05-71 — Session Sandbox 是可測試邊界，不宣稱 OS 隔離

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-05 |
| 狀態 | 有效 |
| 原因 | 沒有 cgroup／VM 就不能說有 OS sandbox；但併發、時間、步數、artifact 配額仍可實際限制風險。 |
| 影響 | `sessionSandbox` 限制併發 3／owner、200 步、15 分鐘、32 MiB artifact／session，per-session 暫存與 artifact 子目錄，`sweepStale` 與結束清理；API 回 `osSandbox:false` 與 `note`。 |
| 約束 | 不以 UI 或 flag 暗示已具備 OS 層隔離；CPU／Memory 無硬性強制。 |

## D-2026-12-05-72 — Windows 真實輸入以 UIA 優先，DPI 與焦點都必須顯式處理

| 欄位 | 內容 |
|------|------|
| 日期 | 2026-12-05 |
| 狀態 | 有效 |
| 原因 | 固定座標與 DPI 不一致會讓 click 落到別的視窗（實測 hit-test 曾落在 Chrome）；UIA 邊界與 `SetCursorPos` 必須使用同一像素空間。 |
| 影響 | PowerShell helper 在載入後立即 `SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)`；UIA 定位優先，legacy provider 以 className 定位，`WM_SETTEXT` 寫入、`BM_CLICK` 觸發；每個輸入 action 需 `windowTitle` 且驗證前景視窗。 |
| 約束 | `allowRealInput`＋`consentToken` 雙重 opt-in；所有輸入經 Permission Broker 與 Kill Switch；只用目前 session 的視窗。 |
