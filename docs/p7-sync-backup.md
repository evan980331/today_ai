# P7 — Neon Sync / Backup / Recovery

> 狀態：**Core／API／Extension／測試完成（2026-12-02）**。真實 Neon 連線與跨機器還原演練 **NOT TESTED**（本環境沒有隔離 Neon 憑證，全部以 `MockNeonProvider` 與獨立 temp SQLite 驗證）。
>
> 核心原則：**SQLite WAL 是唯一寫入權威**；Neon 只是非同步鏡像與異地備份，永遠不是第二個主資料庫。

## 1. 架構

```text
Task / Chat / Worker / Knowledge
        │  (同一個 SQLite 交易)
        ▼
  業務表 + sync_outbox ──────────────► SQLite（權威）
                                   │
                     SyncService（背景/手動，可選）
                     claim → provider.apply → 逐事件 commit
                                   │
                                   ▼
                         NeonSyncProvider（async）
                     comet_sync_events / comet_sync_entities
```

- 同步只讀取**已 commit** 的 outbox，不在網路 I/O 外層持有 SQLite 寫入交易。
- 同步失敗只改 outbox 狀態；Task、Chat、Worker、Knowledge 寫入不受影響。
- 沒有任何 pull／write-back 路徑：Neon 不會覆蓋 SQLite。

## 2. 資料模型（Migration 012，additive）

`012_p7_sync_backup.sql` 重建 `sync_outbox`（保留所有既有列與 id）並新增：

| 表 | 用途 |
|---|---|
| `sync_outbox` | `pending`／`processing`／`synced`／`failed`、`retry_count`、`next_attempt_at`、lease（`locked_at`／`locked_by`）、`entity_version`、`synced_at`、`idempotency_key` |
| `sync_runs` | 每次同步的 claimed／synced／failed／duplicates／conflicts、狀態與錯誤 |
| `sync_conflicts` | 版本衝突、本機快照、遠端版本、resolution（`local_wins`／`deferred`） |
| `backup_records` | 備份／還原稽核、trigger、integrity、migration version、table counts、錯誤 |

Neon 端由 provider 首次使用時建立（`CREATE TABLE IF NOT EXISTS`）：

- `comet_sync_events(event_key PRIMARY KEY, entity_type, entity_id, operation, entity_version, payload JSONB, created_at)`
- `comet_sync_entities(entity_type, entity_id, operation, entity_version, payload JSONB, last_event_key, updated_at, PRIMARY KEY(entity_type, entity_id))`

## 3. Outbox 與同步語意

- **冪等**：`idempotency_key` 有 partial unique index；provider 以 `event_key` 去重。程序在 provider 成功後、本機 mark-synced 前崩潰，只會重播，不會重複套用。
- **Claim**：`UPDATE ... WHERE status='pending'` 原子搶占；`processing` 逾 lease 會回到 `pending`，不消耗重試次數。
- **退避**：`5s × 2^(attempt-1)`，上限 1 小時；預設 8 次後 `failed`（可設定）。
- **部分失敗**：provider 逐事件回傳結果，成功的立即 `synced`，失敗的各自排程重試。
- **舊事件**：若同一 entity 已有更新的 `synced` 事件，較舊的重試直接標記 synced（superseded），避免覆蓋較新快照或製造假衝突。
- **衝突**：provider 回報 `remote_version_newer` → 寫 `sync_conflicts`、事件 `failed`、本機資料不動。`local_wins` 會加 `_force` 並使用新 idempotency key 重送；`deferred` 只關閉衝突、保留事件待人工。

## 4. 備份與還原

- `SqliteBackupService.createBackup()` 使用 `VACUUM INTO`，對 live WAL 資料庫產生一致快照。
- 驗證：`PRAGMA integrity_check`、核心表存在、schema version 不新於程式、`foreign_key_check`、每張核心表筆數（含 P6 Knowledge）。
- `BackupManager` 額外保存 `backup_records`、retention 清理與 `pruned` 標記；只刪除自己命名的 `todayai-backup-*.db`。
- 還原：需 `confirm: "RESTORE"`、先建 `pre-restore` 安全快照、關閉連線、移除 `-wal`／`-shm`、替換檔案；還原後重新比對 schema version、FK、row counts。任何驗證失敗會把安全快照放回。
- 自動備份：Core 啟動後每 `P7_BACKUP_INTERVAL_MS`（預設 24h，最小 60s）執行一次；失敗重試一次並記錄 `backup_records.failed`。`P7_BACKUP_ENABLED=false` 可關閉。

## 5. 環境變數

| 變數 | 預設 | 說明 |
|---|---|---|
| `DATABASE_URL` | 無 | Neon 連線字串；未設定時同步 `not_configured`，本機功能完整 |
| `P7_SYNC_ENABLED` | `false` | `true` 才啟動背景同步 timer |
| `P7_SYNC_INTERVAL_MS` | `60000` | 背景同步間隔（5s–1h） |
| `P7_BACKUP_ENABLED` | 啟用 | `false` 關閉自動備份 |
| `P7_BACKUP_INTERVAL_MS` | `86400000` | 自動備份間隔 |

秘密只從環境讀取；API 只回傳 `{ name, configured, enabled }`，不輸出連線字串或憑證。

## 6. API

全部掛在 `/api`、需要登入 session；owner 不使用 client 參數。

| Method | Path | 說明 |
|---|---|---|
| GET | `/api/sync/status` | provider 設定狀態、outbox counts、last success／error、cursor、open conflicts、backup summary |
| POST | `/api/sync/run` | 執行一批同步（`{limit}` 可選）；回傳 claimed／synced／duplicates／failed／conflicts |
| GET | `/api/sync/runs?limit=` | 同步稽核 |
| GET | `/api/sync/conflicts` | open 衝突 |
| POST | `/api/sync/conflicts/:id/resolve` | `{resolution:"local_wins"|"deferred"}` |
| POST | `/api/sync/retry-failed` | 手動 requeue 失敗事件 |
| GET | `/api/sync/backups?limit=` | 備份清單＋summary |
| POST | `/api/sync/backups` | 立即備份（`trigger: "manual"`） |
| POST | `/api/sync/backups/:name/verify` | 完整性／FK／版本／筆數 |
| POST | `/api/sync/backups/:name/restore` | 需 `{confirm:"RESTORE"}`；會先建安全快照 |

備份名稱格式：`^todayai-backup-[A-Za-z0-9._-]+\.db$`；不接受路徑分隔或 `..`。

## 7. Extension

More →「同步與備份」：

- Neon 設定狀態（不顯示 URL）、自動／手動、待同步／處理中／失敗／已同步、最後成功與錯誤、衝突數。
- 「立即同步」「重試失敗」「重新整理」。
- 衝突卡：本機／遠端版本，「以本機為準重送」（明確操作，不自動覆蓋）。
- 備份：最近備份／保留數量、最後失敗原因；「立即備份」、每筆「驗證」「還原」（modal 確認）。

## 8. 明確限制

- 真實 Neon 未連線驗證；`NeonSyncProvider` 的 SQL 契約只有介面與 Mock 測試，**不可宣稱異地備援已完成驗收**。
- 同步是 **entity snapshot 鏡像**，不是完整正規化 schema 複本；binary／workspace 檔案內容不在 outbox。
- Outbox 目前覆蓋 P1.5 task/run/event 寫入；Knowledge／Memory 等資料的完整性由 backup 保證，逐事件鏡像尚未接入所有服務。
- 未做跨機器同時寫入（架構上禁止）；未做 Neon → SQLite 還原（Neon 不是權威）。
- 未量測大量 outbox（>10 萬）或長時間斷線的效能。
