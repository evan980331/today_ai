# Today AI Architecture v2.1 — 資料架構、ER 實體與儲存設計規範

> **文件角色**：Today AI 資料庫設計、Entity-Relationship 規格與儲存同步標準（v2.1 校正版）。  
> **核心方向**：SQLite (Primary Local-First) + Neon PostgreSQL (Remote Sync & Cold Backup)。  
> **實作原則**：P1 只建立必要實體，不提前實作後續階段模組；嚴格落實 Project / Workspace 與 Task / TaskRun / Session 分離。

---

## 1. 資料庫儲存拓撲與資料分級

Today AI 採用 **Local-First 單向非同步同步架構**：

```
+-------------------------------------------------------------+
|                     Local Machine (Windows)                 |
|                                                             |
|   +-------------------+              +------------------+   |
|   |  App & Services   |              | Local Filesystem |   |
|   +-------------------+              +------------------+   |
|             |                                  |            |
|             v                                  v            |
|   +-------------------+              +------------------+   |
|   | SQLite (WAL Mode) |              |  Workspace Tree  |   |
|   | - Projects/Tasks  |              |  - Raw Repos     |   |
|   | - Runs/Sessions   |              |  - File Patches  |   |
|   | - Memories/Outbox |              |  - Artifacts     |   |
|   +-------------------+              +------------------+   |
+-------------------------------------------------------------+
              | (Outbox Worker, HTTPS + Token, Background)
              v
+-------------------------------------------------------------+
|                      Cloud (Neon PostgreSQL)                |
|                                                             |
|   +-------------------+                                     |
|   | Remote Replica    |                                     |
|   | - Cold Backup Sync|                                     |
|   | - Multi-Device DB |                                     |
|   | - Auth Sessions   |                                     |
|   +-------------------+                                     |
+-------------------------------------------------------------+
```

### 1.1 資料分級定義
1. **Local Primary Data（本機主要交易資料，存在 SQLite）**：
   - `projects`, `workspaces`, `tasks`, `task_runs`, `task_dependencies`, `task_events`, `sessions`, `session_events`, `checkpoints`, `handoffs`, `memories`, `memory_sources`, `memory_versions`, `sync_outbox`, `sync_metadata`。
2. **Local File / Artifact（本機大檔與工作區檔案，存在 Filesystem）**：
   - 原始 Git Repository 代碼樹、測試報告二進位檔、大於 50KB 的 Proposal 完整 Diff、原始 PDF/DOCX 文件。
3. **Cloud Identity / Remote Data（雲端身分與通訊連線，存在 Neon / 環境變數）**：
   - 跨裝置認證 Sessions (`auth_sessions`, `auth_users` 哈希密碼)、雲端部署之 LINE Bridge 訊息租約 (`line_messages`, `line_connectors`)。
4. **Future Sync Data（未來由 Outbox 同步至 Neon 的資料）**：
   - 僅限已完成任務摘要 (`tasks` 唯讀複本)、Project Memory (`memories` 經脫敏驗證項目)、已核准之架構決策日誌。
   - **嚴格禁忌**：API Keys、本機絕對路徑（例如 `D:\...`）絕不上雲。

---

## 2. 實體關係圖（Entity-Relationship Diagram）

```mermaid
erDiagram
    PROJECTS ||--o{ WORKSPACES : maps_to
    PROJECTS ||--o{ TASKS : owns
    PROJECTS ||--o{ MEMORIES : scopes

    WORKSPACES ||--o{ TASKS : executes_in
    WORKSPACES ||--o{ SESSIONS : hosts

    WORKERS ||--o{ WORKER_VERSIONS : versions
    WORKERS ||--o{ WORKER_MODEL_POLICIES : configures
    MODEL_PROFILES ||--o{ WORKER_MODEL_POLICIES : references

    TASKS ||--o{ TASK_RUNS : spawns
    TASKS ||--o{ TASK_DEPENDENCIES : depends_on
    TASKS ||--o{ TASK_EVENTS : logs
    TASKS ||--o{ HANDOFFS : targets

    TASK_RUNS ||--o{ SESSIONS : binds_to
    TASK_RUNS ||--o{ TOOL_EXECUTIONS : performs
    TASK_RUNS ||--o{ CONTEXT_SNAPSHOTS : captures

    SESSIONS ||--o{ SESSION_EVENTS : records
    SESSIONS ||--o{ CHECKPOINTS : persists

    MEMORIES ||--o{ MEMORY_SOURCES : references
    MEMORIES ||--o{ MEMORY_VERSIONS : tracks

    SYNC_OUTBOX }|--|| SYNC_METADATA : tracks
```

---

## 3. P1 實體審查清單與資料表 Schema Proposal

以下為 Architecture v2.1 完整資料模型審查。**P1 建立 11 張核心表（`001_p1_core_schema.sql`），P1.5 追加 1 張 `agent_checkpoints`（`002_p1_5_integration.sql`），P2 再追加 4 張（`003_p2_execution_engine.sql`），本機核心表目前共 16 張（加上 `schema_migrations` 共 17 張）**，其餘為 P3～P7 預留。實際 DDL 以 `src/db/migrations/` 為唯一事實來源；本節表格與附錄已對齊 003 之後的狀態。

| 資料表名稱 | 階段規劃 | 主鍵 | 外鍵關聯 | 關鍵索引 | 是否同步至 Neon |
|-----------|---------|------|----------|----------|----------------|
| `projects` | **P1 實作** | `project_id` | 無 | `status` | 是 (Metadata) |
| `workspaces` | **P1 實作** | `workspace_id` | `project_id` | `(project_id, status)` | 否 (本機路徑) |
| `tasks` | **P1 實作** | `task_id` | `project_id`, `workspace_id` | `(project_id, status)` | 是 (摘要與狀態) |
| `task_runs` | **P1 實作** | `run_id` | `task_id` | `(task_id, started_at)` | 是 (執行指標) |
| `task_dependencies`| **P1 實作** | `(task_id, depends_on)` | `task_id`, `task_id` | 主鍵即聯合索引 | 是 |
| `task_events` | **P1 實作** | `event_id` (自增) | `task_id`, `run_id` | `(task_id, created_at)` | 否 (本地稽核) |
| `sessions` | **P1 實作** | `session_id` | `project_id`, `workspace_id` | `(project_id, status)` | 否 (即時連線) |
| `task_run_sessions` | **P1 實作** | `(run_id, session_id)` | `run_id`, `session_id` | 主鍵即聯合索引 | 否 |
| `checkpoints` | **P1 實作**（Task-bound） | `checkpoint_id` | `session_id`, `task_id` | `(session_id, version)` | 否 (本地復原快照) |
| `agent_checkpoints` | **P1.5 實作**（execution-state, owner/session scoped） | `checkpoint_id` | `task_id`, `run_id`（可空） | `(owner_id, updated_at)`, `(task_id, version)`, `(session_id)` | 否 (本地復原快照) |
| `sync_outbox` | **P1 實作** | `outbox_id` (自增) | 無 | `(status, outbox_id)` | 本地專用發送箱 |
| `sync_metadata` | **P1 實作** | `key` | 無 | 主鍵即唯一索引 | 本地專用狀態表記 |
| `model_profiles` | P2/P3 實作 | `model_profile_id` | 無 | `provider` | 否 |
| `workers` | P2/P3 實作 | `worker_id` | 無 | `is_active` | 否 |
| `worker_model_policies`| P2/P3 實作| `policy_id` | `worker_id`, `model_profile_id` | `worker_id` | 否 |
| `session_events` | P2 實作 | `event_id` (自增) | `session_id` | `(session_id, created_at)` | 否 |
| `handoffs` | P2 實作 | `handoff_id` | `task_id`, `worker_id` | `(task_id, created_at)` | 是 |
| `memories` | P3 實作 | `memory_id` | `project_id` | `(project_id, scope)` | 是 (去敏後) |
| `memory_sources` | P3 實作 | `source_id` | `memory_id` | `memory_id` | 是 |
| `memory_versions`| P3 實作 | `version_id` | `memory_id` | `(memory_id, version)` | 否 |
| `tool_executions`| P2 實作 | `execution_id` | `run_id` | `run_id` | 否 |
| `context_snapshots`| P3 實作 | `snapshot_id` | `run_id` | `run_id` | 否 |

---

## 4. P1 核心資料表 DDL 定義（SQLite 相容規格）

```sql
-- 1. 邏輯專案實體
CREATE TABLE projects (
    project_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    settings_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_projects_status ON projects(status);

-- 2. 實體工作區實體 (1 Project 對應 N Workspaces)
CREATE TABLE workspaces (
    workspace_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(project_id),
    name TEXT NOT NULL,
    root_path TEXT NOT NULL,
    git_branch TEXT,
    workspace_type TEXT NOT NULL DEFAULT 'local' CHECK (workspace_type IN ('local', 'virtual')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_workspaces_project ON workspaces(project_id, status);

-- 3. 客觀任務目標實體
CREATE TABLE tasks (
    task_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(project_id),
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id),
    parent_task_id TEXT REFERENCES tasks(task_id),
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL,
    goal TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'blocked', 'handoff', 'completed', 'failed', 'cancelled')),
    result_summary TEXT,
    error_summary TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_tasks_project_status ON tasks(project_id, status);
CREATE INDEX idx_tasks_workspace ON tasks(workspace_id);

-- 4. 任務執行嘗試實體 (1 Task 對應 N Runs)
CREATE TABLE task_runs (
    run_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(task_id),
    worker_id TEXT NOT NULL DEFAULT 'default_worker',
    attempt_number INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed', 'aborted', 'timeout')),
    model_profile_id TEXT NOT NULL DEFAULT 'default_model',
    tokens_used INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT,
    error_summary TEXT
);
CREATE INDEX idx_task_runs_task ON task_runs(task_id, started_at DESC);

-- 5. 任務依賴關聯表
CREATE TABLE task_dependencies (
    task_id TEXT NOT NULL REFERENCES tasks(task_id),
    depends_on_task_id TEXT NOT NULL REFERENCES tasks(task_id),
    dependency_type TEXT NOT NULL DEFAULT 'finish_to_start' CHECK (dependency_type IN ('finish_to_start', 'data_dependency')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (task_id, depends_on_task_id)
);

-- 6. 任務事件審計日誌 (Append-Only)
CREATE TABLE task_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES tasks(task_id),
    run_id TEXT REFERENCES task_runs(run_id),
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_task_events_task ON task_events(task_id, created_at ASC);

-- 7. 連線會話實體
CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(project_id),
    workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id),
    active_run_id TEXT REFERENCES task_runs(run_id),
    interface_type TEXT NOT NULL CHECK (interface_type IN ('antigravity', 'vscode', 'discord', 'line', 'desktop')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('created', 'active', 'paused', 'completed', 'interrupted')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_sessions_project ON sessions(project_id, status);

-- 8. 執行恢復檢查點 (CAS 樂觀鎖)
CREATE TABLE checkpoints (
    checkpoint_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(session_id),
    task_id TEXT NOT NULL REFERENCES tasks(task_id),
    version INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL CHECK (status IN ('running', 'waiting_approval', 'paused', 'completed')),
    state_payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_checkpoints_session ON checkpoints(session_id, version DESC);

-- 9. 同步發送箱 (Outbox)
CREATE TABLE sync_outbox (
    outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    synced_at TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'synced', 'failed'))
);
CREATE INDEX idx_sync_outbox_pending ON sync_outbox(status, outbox_id ASC);

-- 10. 同步狀態中繼標記
CREATE TABLE sync_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

### 4.1 P1.5 追加（`002_p1_5_integration.sql`，additive only）

- 新表 `agent_checkpoints`：`checkpoint_id`, `owner_id`, `task_id`（可空）, `run_id`（可空）, `session_id`, `workspace_id`, `status`（running/waiting_approval/paused/completed/failed/cancelled）, `state_payload_json`, `version`, timestamps；索引 `(owner_id, updated_at DESC)`、`(task_id, version DESC)`、`(session_id)`。
- `workspaces` 追加 `owner_id`、`session_id` 與 2 個索引（owner 隔離、session 創建冪等）。
- `sync_outbox` 追加 `idempotency_key`、`locked_at`、`locked_by` 與 partial unique index（`idempotency_key IS NOT NULL`）。

### 4.2 P2 追加（`003_p2_execution_engine.sql`，additive only）

| 表 / 欄位 | 用途 | 關鍵欄位 | 索引 / 約束 |
|---|---|---|---|
| `sessions`（追加） | 跨 Session 延續與 context 預算 | `parent_session_id`, `context_used_tokens`, `context_limit_tokens`, `ended_reason` | `(parent_session_id)` |
| `session_snapshots` | 有界 context 快照（**非**長期記憶、**非** artifact bytes） | `snapshot_id`, `session_id`, `task_id`, `run_id`, `checkpoint_id`, `tokens_used`, `summary_json` | `(session_id, created_at)`, `(task_id, created_at)` |
| `handoffs` | 跨 Worker 交接（Session 結束仍留存） | `handoff_id`, `task_id`, `run_id`, `session_id`, `from_worker_id`, `to_worker_id`, `direction`, `status`, `package_json`（v1） | `(task_id, created_at)`, `(status, created_at)`, `(to_worker_id, status)` |
| `task_queue` | SQLite 執行佇列 | `queue_id`, `task_id`, `priority`, `status`(waiting/ready/leased/completed/failed/cancelled), `attempts`, `max_attempts`, `available_at`, `lease_owner`, `lease_expires_at` | partial UNIQUE `(task_id)` WHERE status IN ('waiting','ready','leased')；`(status, priority DESC, available_at)` |
| `resource_leases` | 模型／GPU 租約（provider-agnostic） | `lease_id`, `resource_key`, `holder_id`, `task_id`, `priority`, `status`, `expires_at` | partial UNIQUE `(resource_key)` WHERE status='held' |

- `task_queue` 的部分唯一索引是「同一 Task 不會被兩個 Worker 執行」的資料庫層保證；`resource_leases` 的同類索引保證單一獨佔資源只有一個持有者。
- `checkpoints`（P1，`task_id NOT NULL`）與 `agent_checkpoints`（P1.5／P2，owner/session scoped）並存：**執行狀態與 Resume 以 `agent_checkpoints` 為權威**；P1 `checkpoints` 僅保留給既有 Task-scoped 介面，不重建、不搬移資料。
- Artifact 只以參照（路徑／hash／id）寫入 checkpoint 或 handoff package，bytes 不進 SQLite；`session_snapshots` 與 P3 的長期 Memory 分離。

> **與上列舊版 DDL 的差異（已以實作為準）**：`sessions` 實際欄位為 `session_id/project_id/workspace_id/status/created_at/updated_at/last_active_at/completed_at`（無 `interface_type`／`active_run_id`；status 含 created/active/paused/interrupted/completed/failed/cancelled/expired）；`task_runs` 實際欄位為 `run_id/task_id/workspace_id/worker_id/worker_version_id/attempt_number/status/git_commit_hash/tokens_used/started_at/completed_at/failure_reason/created_at/updated_at`；時間欄位一律 `strftime('%Y-%m-%dT%H:%M:%fZ','now')`。唯一事實來源為 `src/db/migrations/*.sql`。

### 4.3 P3 追加（`004_p3_memory.sql`，additive only）

| 表 | 用途 | 關鍵欄位 | 索引 / 約束 |
|---|---|---|---|
| `memory_entries` | 專案記憶本體（Global／Project／Task 三層，屬 Project 而非 Worker／Model） | `memory_id`, `project_id`(NULL=global), `task_id`(SET NULL), `owner_id`, `level`, `category`, `title`, `content`, `tags_json`, `source_json`(provenance), `confidence`, `importance`, `status`(candidate/verified/contested/deprecated/deleted), `version`, `valid_until`, `superseded_by` | `(project_id,status,importance DESC,updated_at DESC)`, `(owner_id,status,updated_at DESC)`, `(task_id)`, `(project_id,category,status)`, 非唯一 `(COALESCE(project_id,''),category,title)` |
| `memory_fts` | FTS5 全文索引（非 external-content；`memory_id UNINDEXED`） | `memory_id`, `title`, `content`, `tags` | `tokenize='unicode61 remove_diacritics 2'`；同交易由 repository 同步，`indexConsistency()`／`rebuildIndex()` 可稽核重建 |
| `memory_conflicts` | 衝突待人工覆核 | `conflict_id`, `owner_id`, `project_id`, `memory_id`, `conflicting_memory_id`, `reason`, `status`(open/resolved), `resolution`, timestamps | `(project_id,status,created_at DESC)`、partial UNIQUE `(memory_id,conflicting_memory_id) WHERE status='open'` |

- 生命週期：`candidate → verified / contested → deprecated`；`contested` 由同 project+category+title 或高內容重疊觸發，衝突列為 open，解析（keep_memory／keep_conflicting／deprecate_both）後被拒方轉 `deprecated` 並記錄 `superseded_by`。
- 寫入一律經 `ProjectMemoryService` → `sqliteUnitOfWork.repositoriesFor().memories`；不允許 route 直接 SQL。所有更新使用 `version` CAS，衝突回 409。
- `memory_entries` 刪除以實體刪除處理（FTS 與 conflicts 同交易清理）；`module deleted` 狀態保留給 soft-delete 語意，不在一般流程使用。
- **不存**完整對話或原始 tool 輸出：`session_snapshots.summary_json` 只放有界摘要與 `memoryRefs`；artifact 只以參照存在 checkpoint／handoff。
- Backup：`CORE_TABLES` 增列 `memory_entries`、`memory_conflicts`；FTS5 影子表不列入核心，必要時由 `rebuildIndex()` 重建。
- **P3.1 補充（無新 migration，正式庫維持 version 4）**：
  - CJK 檢索不新增欄位或虛擬表：`memory_fts.content` 在寫入時附加重疊 bigram（以 `‣` 標記），查詢改寫為 bigram AND；偵測到舊格式索引時 `_ensureCjkIndex()` 自動 `rebuildIndex()`，因此升級不需要 DDL。
  - 硬體／模型 Profile 存於 `config/ai-profiles.json`（可由 `TODAYAI_AI_PROFILES` 覆寫），不進資料庫，避免把特定機器規格寫成資料事實；VRAM 容量與模型 context 是兩個獨立事實。
  - `handoffs.package_json` v1 新增 `memoryRefs`、`contextTokens`（向後相容；舊 package 缺欄位時視為空）。
  - Rollback 策略不變：migration 為 forward-only；回滾＝停止寫入後以 `SqliteBackupService.restoreBackup()` 還原 pre-migration 備份（已實測：還原後記憶與 CJK 檢索正常、`integrity_check=ok`）。

### 4.4 P4 追加（`005_p4_worker_registry.sql`，additive only）

| 表 | 用途 | 關鍵欄位 | 索引 / 約束 |
|---|---|---|---|
| `workers` | Worker 定義（owner-scoped、provider-neutral） | `worker_id`, `owner_id`, `name`, `description`, `status`(enabled/disabled), `runtime`, `capabilities_json`, `task_types_json`, `tool_permissions_json`, `model_policy_json`, `prompt_template`, `current_version`, timestamps | UNIQUE `(owner_id,name)`、`(owner_id,status)`；status CHECK |
| `worker_versions` | 每次變更的不可變快照（派遣保留起始版本） | `worker_id`, `version`, `snapshot_json`, `created_at` | PK `(worker_id,version)`；FK → `workers` ON DELETE CASCADE |
| `worker_dispatches` | Orchestrator 派遣稽核（每次派遣一列，非每個 retry attempt） | `dispatch_id`, `task_id`, `owner_id`, `worker_id`, `worker_version`, `model_profile`, `provider`, `model`, `lease_id`, `status`(pending/queued/running/completed/failed/abandoned), `reason_json`, timestamps | `(task_id,created_at DESC)`、`(worker_id,status)`；FK → `tasks`／`workers` ON DELETE CASCADE |

- Worker 不持有模型：`model_policy_json` 只存 ladder（provider + model + 可選 pins），實際選擇由 `ModelRouter` 依 Model Profile 與資源狀態決定。
- 派遣先以 CAS 寫入 task metadata 的 `workerId`／`workerVersion`／`modelProfile`／`provider`／`model`／`taskType`／`runtime`，再進 queue；同一 Task 並行派遣只有一個 CAS 成功。
- `worker_dispatches.reason_json` 記錄路由 attempts、拒絕原因、load contended、評估的 `nextAction`；不寫 prompt 或金鑰。
- 刪除 Worker 會連帶刪除版本與派遣稽核；Task 刪除連帶刪除其派遣列。
- Backup：`CORE_TABLES` 增列三張 P4 表；正式庫 P4 套用後 version 5、21 核心表、integrity ok、FK 0。

### 4.5 P4.1 入口統一（無 schema 變更）

- 不新增資料表或欄位；入口旗標只存在環境變數：`TASK_ENTRY_CHAT`／`TASK_ENTRY_TASK`／`TASK_ENTRY_PLAN`（`off`｜`shadow`｜`on`，預設 `off`）。Task 保留 `TASK_ENGINE_DISPATCH` 作為相容 alias。
- 路由歸屬沿用 P4 欄位：`tasks.metadata_json` 的 `workerId`／`workerVersion`／`modelProfile`／`provider`／`model`／`runtime`／`taskType`，由 CAS 寫入；Plan 的稽核列寫入 `worker_dispatches`（`status='running'`、`reason_json.entry='plan'`），但不建立 `task_queue`。
- 稽核事件（`task_events`）：`entry_path_selected`（實際路徑與入口）、`entry_shadow_compared`（shadow 比較，不執行）、`entry_route_blocked`／`entry_route_failed`（Plan 路由結果）。Chat shadow 無 Task，因此不落事件，只回傳比較結果。
- 去重與冪等：`task_queue` 的 active partial unique index、Task metadata CAS、入口端的 active queue 檢查三層；legacy fallback 僅在 Task 仍 `pending` 且無 active queue 時成立。

### 4.6 P5 Gateway（`006_p5_gateway.sql`，additive only）

| 表 | 用途 | 關鍵欄位 | 約束 |
|---|---|---|---|
| `gateway_bindings` | 平台身分 → 既有 owner／project／workspace／角色 | `binding_id`, `platform`, `guild_id`, `channel_id`, `user_id`, `owner_id`, `project_id`, `workspace_id`, `role`, `enabled` | UNIQUE `(platform,guild_id,channel_id,user_id)`；role CHECK owner/viewer；`user_id='*'` 為頻道 wildcard |
| `gateway_messages` | **incoming** 來源訊息 ↔ Task ↔ 狀態訊息；P5.4.2 加 Gateway Session／Event 參照 | `gateway_message_id`, `platform`, `guild_id`, `channel_id`, `message_id`, `status_message_id`, `task_id`, `owner_id`, `gateway_session_key`, `event_key`, `last_status_at` | UNIQUE `(platform,channel_id,message_id)`；FK → `tasks` CASCADE；不存訊息全文 |
| `gateway_interactions` | 事件 Idempotency、回覆紀錄與 Gateway Session 快照 | `event_key`(PK), `platform`, `guild_id`, `channel_id`, `user_id`, `command`, `task_id`, `gateway_session_key`, `status`, `response_json` | status CHECK received/completed/failed/duplicate；FK → `tasks` SET NULL |

- `event_key` = `interaction:<id>` 或 `message:<channel>:<messageId>`；以 `INSERT … ON CONFLICT DO NOTHING` 原子 claim，重複事件不得再建 Task。
- 平台不得直接寫 Task／Worker 表；GatewayCore 只透過 `EntryDispatchService` 與既有 repositories 操作。
- 狀態回報不新增 mirrors：Worker／Model／Queue／Lease／Session／Checkpoint／Handoff 皆即時讀自既有表；顯示文字明確標示 Model Profile 不代表已載入。
- Backup：`CORE_TABLES` 增列三張 Gateway 表；006 套用後 version 6，後續 007 再升至 version 7（見 4.7）。

### 4.7 P5.2 Gateway Runtime（`007_p5_gateway_runtime.sql`，additive only）

| 表 | 用途 | 關鍵欄位 | 約束 |
|---|---|---|---|
| `gateway_sessions` | 平台 channel／user ↔ Chat session／目前 Project／Workspace | `session_key`, `platform`, `guild_id`, `channel_id`, `user_id`, `owner_id`, `project_id`, `workspace_id`, `session_id` | 複合 UNIQUE；Platform 只允許 discord／line；切換 Project 不修改既有 Task |
| `gateway_audit_log` | 管理與控制審計 | `audit_id`, `actor_id`, `action`, `target_id`, `outcome`, `detail_json`, `created_at` | outcome CHECK ok／denied／failed；Index actor／target |
| `gateway_artifacts` | Task 產出檔案中繼資料（bytes 留在 workspace） | `artifact_id`, `task_id`, `owner_id`, `project_id`, `workspace_id`, `rel_path`, `size_bytes`, `mime_type`, `purpose` | UNIQUE `(task_id, rel_path)`；FK → tasks CASCADE；不存檔案內容／金鑰 |

- 下載不經 SQLite bytes：`ArtifactPresentationService` 以 realpath containment、敏感檔阻擋與 HMAC 短效 token 驗證後才 `sendFile`。
- `gateway_sessions` 只用於對話連續性與目前 context，不是第二套 Task 狀態；Task 狀態仍以 tasks／runs／events 為準。
- 正式庫 007 已備份後套用：version 7、34 tables（27 核心＋7 FTS）、14 tasks、integrity ok、FK 0；`gateway_bindings` 仍為 0，需以 CLI／API 建立第一位 owner。
- `CORE_TABLES` 現含 27 張核心表；Gateway session／audit／artifact 均列入 backup／restore 驗證。

### 4.8 P5.4.2 Gateway／Engine Session 與訊息追蹤（`008_p5_message_trace.sql`，additive only）

| 表／欄位 | 用途 | 設計 |
|---|---|---|
| `gateway_interactions.gateway_session_key` | Event → Gateway Session 的 durable 快照 | 不新增關聯表；沿用 event\_key 的 Idempotency 與 `task_id`。舊資料以 `(platform,guild_id,channel_id,user_id)` 回填；Gateway Session 被清除後仍保留歷史 event 的 session key |
| `gateway_messages.gateway_session_key` / `event_key` | Incoming Discord／LINE 訊息 → Gateway Session → Event → Task | 一般 Chat 成功派遣後建立；`/task create` 亦寫入；舊資料以 Task 的 interaction 回填。仍只保存識別碼，不保存訊息全文 |
| `gateway_message_deliveries` | Outbound 訊息／狀態訊息／Interaction callback 的投遞帳本 | `delivery_id` PK、`delivery_key` UNIQUE（event + kind + chunk）、session／event／Task 參照、`direction`、`message_kind`、`discord_message_id`（可空）、`chunk_index`、`send_status`、`attempts`、`attempted_at`、`sent_at`、`failure_reason`；不保存內容 |

- **生命週期分離（正式決策）**：`gateway_sessions.session_id` 是 Gateway 對話鍵（`chat_*`），不是 Engine Session。Engine Session 仍由 `TaskExecutionEngine` 在每次 attempt 建立 `sess_*`，透過 `task_run_sessions` 與 TaskRun 關聯。不得把 `chat_*` 寫入 `sessions.session_id` 冒充關聯。
- **可追溯鏈**：`gateway_sessions.session_key` → `gateway_interactions.gateway_session_key` → `tasks.task_id` → `task_runs.task_id` → `task_run_sessions.run_id` → `sessions.session_id`。同一 Gateway Session 可累積多個 event／Task；同一 Task 可有多個 Run；同一 Run 可因 rollover 有多個 Engine Session；Engine Session 結束不刪除 Gateway Session。
- **失敗與重試**：Event 先以 `event_key` claim；失敗記 `failed`，若 Task 已建立則保留 `task_id` 與 source mapping，不把 Task 隱藏成孤兒。TaskRun／Engine Session 的 retry 由既有狀態機與 queue 處理，關聯不會被覆寫。
- **Message mapping 邊界**：`gateway_messages` 保持來源訊息 mapping（incoming）；`gateway_message_deliveries` 記錄 outgoing reply／status／interaction 及失敗。兩者皆以 ID 與狀態追蹤，不重複保存完整訊息。
- **Worker Version**：`task_runs.worker_version_id` 維持 nullable，不為消除 NULL 填入假值。P4 正式路徑以 `worker_dispatches.worker_version`（任務層不可變快照）為權威，並可 join `worker_versions(worker_id,version)` 取得 snapshot；TaskRun 的 `worker_id` 必須與 dispatch 一致。
- **Migration 相容性**：008 只新增欄位、索引與一張 delivery 表；舊 `gateway_interactions`／`gateway_messages` 以 Task／平台身分回填，無法安全回填的舊列保留 NULL，不猜測使用者。正式庫套用前建立 pre-migration 備份。
- **Backup**：`CORE_TABLES` 現含 28 張核心表（加入 `gateway_message_deliveries`）；008 套用後正式庫 version 8、36 tables（28 核心＋8 FTS 影子）、integrity `ok`、FK 0。

### 4.9 P5.4.3 收尾與 P5.5 Slash Command 規劃（無 schema 變更）

- P5.4.3 只做完整性稽核、正式庫備份、Gateway 重啟與 P5.5 規劃；**沒有新增 migration、欄位或表**。
- 正式庫 pre-restart 備份：`data/backups/todayai-backup-p5-4-3-pre-gateway-restart-2026-11-09T16-40-27-055Z.db`（version 8、28 核心表齊全、integrity `ok`、FK 0）。Backup Service 的 retention 同時清除最舊 P3 備份，未建立替代檔冒充。
- 2026-11-30 訊息重放驗收：兩則實際 Discord 訊息各自建立一個 `gateway_messages`、`gateway_interactions`、Task、TaskRun、Engine Session 與 outgoing delivery；共用同一個 Gateway Session，`worker_dispatches.worker_version=1`。最終 2 messages／2 deliveries，重複 key 0、孤兒 0、integrity `ok`、FK 0。這是 REST 讀回訊息後經同一 handler 重放，不是 live WebSocket ingress。
- P5.5 目前判斷不需要 migration：command 名稱／選項不落 DB；沿用 `gateway_interactions.event_key`／`response_json` 做 Idempotency 與 response；deferred ACK／follow-up 以 `gateway_message_deliveries.message_kind='interaction'` 搭配不同 `delivery_key` 記錄，不另建 interaction phase 表。若實作後確有持久化需求，才另案 additive migration。
- Slash Command 仍必須經 `GatewayCore` → `EntryDispatchService` → `WorkerOrchestrator` → `TaskExecutionEngine`；Adapter 不得直接寫 Task／Worker／Queue 表，也不得建立第二套狀態或 Task Engine。
- 正式 `.env` 現況為 `TASK_ENTRY_CHAT=on`、`TASK_ENTRY_TASK=off`、`TASK_ENTRY_PLAN=off`；P5.5 正式啟用 `/task create` 執行前，必須獨立決策是否切換 `TASK_ENTRY_TASK`，不得在文件階段偷改。

---

## 5. 資料庫交易、並發控制與過渡策略

### 5.1 SQLite 交易與 WAL 模式
- **連線初始化設定**：
  ```sql
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  ```
- **單寫多讀**：WAL 模式允許無限制的多 Reader 與單一 Writer 同時運行，杜絕讀寫鎖定衝突。

### 5.2 CAS（Compare-And-Swap）樂觀鎖機制
在更新 Checkpoint 或 Task 狀態時，執行 CAS 語法：
```sql
UPDATE checkpoints 
SET status = @newStatus, state_payload_json = @newState, version = version + 1, updated_at = datetime('now')
WHERE checkpoint_id = @id AND version = @expectedVersion;
```
若傳回 `changes === 0`，拋出 `CHECKPOINT_CONFLICT`（409），防止雙進程並發覆蓋。

### 5.3 單一寫入權威（P1.5 正式定案）

不修改既有服務介面，透過 **Repository Adapter** 讓服務改由 SQLite 持久化：
```
Route → Domain Service (taskService / workspaceService / agentCheckpointService)
      → Store Adapter (sqliteStorageAdapters.js, mapping only)
      → SQLite Repository (sqliteRepositories.js, 唯一 SQL 來源)
      → SQLite WAL (本機唯一寫入權威)
```
- **P1.5 起 `TaskService.default()`、`WorkspaceService.default()`、`AgentCheckpointService.default()` 一律使用 SQLite store**；不再依 `DATABASE_URL` 自動切換 Neon，也**沒有**記憶體 fallback（避免靜默降級成第二份資料來源）。
- 記憶體 `Map` 僅允許作為執行期 controller／快取（例如 Orchestrator 的 in-flight task 與 AbortController），不得作為跨 Session／跨 Process 的任務狀態來源。
- **不做雙寫**：同一個業務操作不會同時寫 SQLite 與 Neon。Neon 只在 P7 由 Sync Worker 消費 `sync_outbox` 後非同步推送。
- 錯誤治理：Repository/Adapter 拋出 `DomainError`（`VALIDATION_ERROR` / `NOT_FOUND` / `CONFLICT` / `PERSISTENCE_FAILED` / `RECOVERY_ERROR`），由 Route 依 `status` 轉 HTTP；不得以 `null` 或空陣列掩蓋失敗。
- 相容性：`MemoryTaskStore` / `MemoryWorkspaceStore` / `MemoryCheckpointStore` 仍存在，但只能由測試或呼叫端明確注入。
- **P2 起執行引擎亦同**：`src/services/engine/*` 不直接寫 SQL，一律經 `sqliteUnitOfWork.repositoriesFor()`（含 `repos.engine.*`）在同交易內寫入；Worker Runtime 只能透過 engine 回報結果，不得繞過 Service 寫核心表。

### 5.4 Transaction Boundary 與 Sync Outbox

核心變更與 `sync_outbox` 必須在同一個 SQLite transaction 提交（`src/db/sqliteUnitOfWork.js`）：

| 業務操作 | 同一 Transaction 內寫入 |
|---------|------------------------|
| 建立 Task | `tasks` + `task_events(task_created)` + `sync_outbox` |
| 更新 Task 狀態 | `tasks`（CAS）+ `task_events` + `sync_outbox` |
| 開始 TaskRun | `sessions`（ensure）+ `task_runs` + `task_run_sessions` + `tasks(status=running)` + event + outbox |
| 結束 TaskRun | `task_runs`（transfer status）+ event + outbox |
| 建立／更新 Checkpoint | `agent_checkpoints`（CAS version）+（有 task 時）event + outbox |
| Workspace 建立／更新 | `workspaces` + outbox |

- Outbox 具 `idempotency_key`（`entityType:entityId:operation:eventType:ordinal:payloadHash`），重複鍵以 `ON CONFLICT DO NOTHING` 去重（partial unique index）。
- `locked_at` / `locked_by` / `retry_count` / `last_error` 供 P7 Sync Worker 租約與重試使用。
- 檔案系統操作（建立 workspace 目錄、寫檔）**不在** SQLite transaction 內，也不宣稱可回滾；失敗時以「資料列已寫入但目錄缺失」的明確狀態回報，由 Workspace 驗證拒絕後續操作。

### 5.5 Backup / Restore 與 Recovery/Resume 的實際邊界

- **Backup**：`src/services/sqliteBackupService.js` 以 `VACUUM INTO` 產生一致性快照（不直接複製 WAL 主檔），備份後驗證 `integrity_check`、必要資料表、`schema_migrations` 版本；預設存放 `<db dir>/backups`（`data/backups`，已被 `.gitignore` 的 `*.db` 排除），可設定保留數量，且只清理自己命名規則內的舊備份。
- **Restore**：先驗證來源 → 先為現行 DB 產生 `pre-restore` 快照 → 關閉連線 → 取代檔案（同時清掉 `-wal`/`-shm`）→ 重新驗證 `foreign_key_check` 與核心表；任何一步失敗會把 pre-restore 快照放回，原資料不遺失。
- **Recovery**（`sqliteRecoveryService.js`，伺服器啟動時執行、可重複執行）：把失去進程的 `task_runs.running` 收斂為 `failed`（`failure_reason = interrupted_by_restart`）、把仍在 `running` 的 Task 收斂為 `blocked`、把該 Task 仍宣稱 running/waiting_approval 的 Task-bound `checkpoints` 轉為 `paused`，並寫入 `task_run_interrupted` / `recovery_blocked` / `recovery_assessed` 事件。
- **Resume 的真實範圍**：CLI/OpenCode runtime **無法**從任意步驟中途續跑。Resume 是 **run 粒度**：建立 `attempt_number + 1` 的新 TaskRun、新建／重用 Session、把 Task 由 `blocked` 轉回 `running`、寫入 `task_resumed` 事件；已完成 TaskRun 不會重跑、既有 Checkpoint 不會被覆寫。Workspace 紀錄或路徑不存在時明確拒絕並記錄 `recovery_resume_refused`。
- 完整 P2 Handoff／多 Worker 狀態機、P3 Context Snapshot、P7 Sync Worker 均**尚未**實作。

### 4.9 P5.6 Coding Workspace（`009_p5_6_workspace_repo.sql`，additive only）

| 項目 | 內容 |
|---|---|
| 變更 | `workspaces` 新增 `git_subdir TEXT`；NULL 代表 Repo 就在 workspace 根目錄，未附掛 Repo 的既有列不受影響 |
| 用途 | `workspaceRepoService` 以 `root_path + git_subdir` 決定 Git 工作目錄；`git_repository` 非 NULL（JSON）作為「已附掛 Repo」標記 |
| 邊界 | Repo 必須位於 workspace 內；attach 以 realpath 與 `git rev-parse --show-toplevel` 雙重檢查；clone 目標只能是單一安全目錄名 |
| 產出 | `gateway_artifacts`（`.comet/artifacts/<taskId>/` 的 diff、測試輸出）、`agent_checkpoints`（pre-run／finalize）、`handoffs`（`worker_to_orchestrator`，等待 operator 審核） |
| 不變 | 不改 `tasks`／`task_runs`／`task_events` schema；不新增第二套 Proposal 或 Queue 表 |
| 正式庫 | 套用前以 `SqliteBackupService` 建立 `todayai-backup-p5-6-009-workspace-repo-2026-11-30T15-35-09-012Z.db`（version 8、integrity ok）；套用後 version 9、integrity ok、FK 0 |

### 4.10 P5.7 Coding API 與 VS Code Extension（無 schema 變更）

| 端點 | 用途 | 權限 |
|---|---|---|
| `GET /api/tasks/:taskId/snapshot` | Task／Run／Session／Queue／Checkpoint／Handoff／Artifact／Events 讀模型（`gatewayStatus.buildTaskSnapshot`） | owner |
| `GET /api/tasks/:taskId/diff` | `git status` ＋ staged／unstaged diff；untracked 先 `git add -N`，輸出存為 artifact | owner |
| `POST /api/tasks/:taskId/coding/prepare` | 任務分支＋乾淨樹檢查＋pre-run checkpoint | owner |
| `POST /api/tasks/:taskId/coding/changes` | 建立 Change Proposal（repo 相對路徑自動加 `git_subdir` 前綴） | owner |
| `POST /api/tasks/:taskId/coding/tests` | `npm test` 或單一 `test/<name>.test.js`（驗證存在且不逃逸） | owner |
| `POST /api/tasks/:taskId/coding/finalize` | diff artifact＋checkpoint＋handoff＋event | owner |
| `GET /api/tasks/:taskId/artifacts`、`GET /api/handoffs?taskId=` | Artifact／Handoff 列表 | owner |
| `GET /api/workspaces/:id/repo` | 是否附掛、branch、clean、變更清單 | owner |
| `POST /api/workspaces/:id/repo/clone` | URL clone 或 **local clone**（`sourcePath` 絕對路徑、必須是 Git repo、目標在 workspace 內） | owner |
| `POST /api/workspaces/:id/repo/attach` | 附掛 workspace 內既有 repo | owner |

- Router：`src/routes/coding.js`（掛在 `authMiddleware` 之後、`tasksRouter` 之前）。owner 只來自 `req.user`。
- local clone 是唯一讀取 workspace 外路徑的 provisioning 步驟；以 `execFile('git', ['clone','--no-hardlinks','--',source,target])` 固定 argv，之後所有 git／npm 仍只經 `commandService` 且 cwd 在 workspace 內。
- Extension 只呼叫上述 API；不讀寫 SQLite、不執行 git／npm。

## 5. P5 收尾後的資料責任

- Gateway 仍是唯一 Discord 入口；Slash Command 不新增資料表，沿用 `gateway_interactions`（idempotency）與 `gateway_message_deliveries`（outbound 稽核）。
- Coding Worker 的變更一律先成為 Change Proposal；核准前 workspace 檔案不變。
- Task、Run、Session、Checkpoint、Handoff、Artifact 的權威仍在 SQLite；Neon 於 P7 才處理同步。
