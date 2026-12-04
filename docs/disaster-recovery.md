# Disaster Recovery Runbook — SQLite 主庫（P7）

> 適用：本機 `data/todayai_local.db`（SQLite WAL）毀損、誤刪、遷移失敗或需要回到先前的已驗證版本。
>
> **不要在正式資料庫上「測試還原」。** 所有還原流程先在複製的 DB／temp 目錄演練；測試套件使用獨立 temp DB，不接觸 `data/`。

## 0. 先確認結束狀態

1. 停止 Core、Gateway、Connector／Worker，避免還原期間仍有寫入。
2. 確認 `data/todayai_local.db`、`-wal`、`-shm` 的狀態；不要手動刪除 `-wal` 當成修復。
3. 找出要使用的備份（檔名含時間戳）：

```bash
node scripts/p7-backup.js list
```

4. 對候選備份做完整性檢查：

```bash
node scripts/p7-backup.js verify todayai-backup-....db
```

預期：`integrity: "ok"`、`foreignKeyViolations: 0`、`migrationVersion` 不新於目前程式、`tables` 數量符合。

## 1. 建立目前狀態的安全備份

即使目前 DB 看起來壞掉，也先保留現場：

```bash
node scripts/p7-backup.js create pre-recovery
```

若 DB 無法開啟，改用檔案層複製（Core 已停止）：

```bash
cp data/todayai_local.db "data/todayai_local.db.broken-$(date +%Y%m%d-%H%M%S)"
```

不要覆蓋或刪除任何既有備份。

## 2. 還原指定版本

```bash
node scripts/p7-backup.js restore todayai-backup-....db --confirm RESTORE
```

流程會：

1. 再次驗證來源（integrity、核心表、schema version、FK）。
2. 在 `data/backups/` 建立 `pre-restore` 安全快照。
3. 關閉本服務連線、移除目標 `-wal`／`-shm`、以暫存檔原子替換。
4. 重新開啟並驗證：schema version、`foreign_key_check`、全部核心表筆數（P1–P6，含 Knowledge）。
5. 將備份標記為 `restored`；任何一步失敗會放回 pre-restore 快照。

也可在 VS Code：More →「同步與備份」→ 備份「還原」→ modal 確認。UI 與 CLI 走同一服務。

## 3. 還原後驗收

```bash
node scripts/p7-backup.js list
node -e "const {openDatabase}=require('./src/db/sqliteDb');const db=openDatabase();console.log(db.pragma('integrity_check'),db.pragma('foreign_key_check'));console.log(db.prepare('SELECT MAX(version) v FROM schema_migrations').get());db.close()"
```

檢查：

- Core 啟動後 `/api/health` 正常、Task／Chat／Worker 可讀寫。
- `/api/sync/status` 的 outbox 沒有意外大量 `failed`；必要時按「重試失敗」。
- Knowledge 搜尋仍可命中（`/api/knowledge/search`）。
- 備份紀錄 `backup_records` 顯示最新 `ready`／`restored`。

## 4. 若還原後才發現版本不對

1. 不要繼續寫入；立即停止 Core。
2. 使用步驟 2 產生的 `todayai-backup-pre-restore-*.db` 再執行一次 restore。
3. 若安全快照也遺失，才考慮上一個 `ready` 備份；每次都以 `verify` 先檢查。

## 5. 備份保留與自動化

- 預設保留最新 5 份（`SqliteBackupService` retention）；`backup_records` 會把被清理的版本標為 `pruned`。
- 自動備份預設每 24 小時一次（Core 啟動後計時）；`P7_BACKUP_ENABLED=false` 可停用，`P7_BACKUP_INTERVAL_MS` 調整間隔（最小 60s）。
- 自動備份失敗會重試一次，失敗原因寫入 `backup_records` 並顯示在 Extension。

## 6. 異地（Neon）注意事項

- Neon 是**非同步鏡像**，不是可直接切換的主庫；本 runbook 的還原來源只能是 SQLite 備份檔。
- 真實 Neon 連線尚未驗收；即使設定 `DATABASE_URL`，也不得把 Neon 當成唯一備份。
- 不要把 `DATABASE_URL`、備份檔或 `.env` 貼到 issue／聊天／log。

## 7. 演練紀錄

每次演練請記錄：日期、備份名稱、migration version、integrity／FK／row counts、花費時間、還原後抽查的 Task／Knowledge 數量、操作者。演練請使用複製的 DB 或 temp 目錄，結束後刪除演練副本。
