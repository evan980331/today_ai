# LINE Bridge — PostgreSQL 整合測試指南（M2 §四）

本文件說明如何以**隔離的測試資料庫**執行 LINE Bridge 的 PostgreSQL 整合測試。

> **安全規則**：`LINE_BRIDGE_TEST_DATABASE_URL` 必須指向**專用的測試資料庫**，不得指向正式 Neon 生產庫。測試絕不寫入正式資料。

## 一、為什麼需要

`test/lineBridge.test.js`、`test/lineBridge-v11.test.js`、`test/lineContract.test.js`、`test/lineConnectorLifecycle.test.js` 使用**記憶體佇列**（`MemoryLineStore`）與 MOCK OpenCode，驗證邏輯與契約，但**不驗證真實 SQL 語法與 PostgreSQL 併發行為**。

PostgreSQL 整合測試驗證：
- 原子領取（`FOR UPDATE SKIP LOCKED`）在真實資料庫的正確性
- 兩個 Connector 併發領取不取得同一列
- 租約更新與過期恢復
- 重複 `webhookEventId` 去重（`UNIQUE` + `ON CONFLICT`）
- 任務完成與 Push 狀態轉移

## 二、準備隔離測試資料庫

### 選項 A：Neon 免費測試專案（建議）
1. 於 Neon Console 建立一個**新的、獨立的**專案（例如 `today-ai-line-test`）。
2. 取得其 connection string（pooler endpoint）。
3. 設定環境變數：
   ```
   LINE_BRIDGE_TEST_DATABASE_URL=postgresql://<user>:<pass>@<test-pooler-host>/neondb?sslmode=require
   ```

### 選項 B：本機 PostgreSQL（CI 適用）
1. 建立專用資料庫與角色：
   ```sql
   CREATE ROLE line_bridge_test LOGIN PASSWORD 'test-password';
   CREATE DATABASE line_bridge_test OWNER line_bridge_test;
   ```
2. 設定：
   ```
   LINE_BRIDGE_TEST_DATABASE_URL=postgresql://line_bridge_test:test-password@127.0.0.1:5432/line_bridge_test
   ```

### 選項 C：Docker（可重現）
```powershell
docker run -d --name line-bridge-pg-test `
  -e POSTGRES_USER=line_bridge_test `
  -e POSTGRES_PASSWORD=test-password `
  -e POSTGRES_DB=line_bridge_test `
  -p 55432:5432 postgres:16
```
```
LINE_BRIDGE_TEST_DATABASE_URL=postgresql://line_bridge_test:test-password@127.0.0.1:55432/line_bridge_test
```

## 三、執行測試

```powershell
# 確認環境變數已設定（不要寫入 .env，避免秘密外洩）
$env:LINE_BRIDGE_TEST_DATABASE_URL = "postgresql://..."

# 執行整合測試
node --test test/lineBridgePostgres.test.js
```

測試會：
1. 連線至測試資料庫。
2. 執行 `db.initDb()` 建立 `line_messages`、`line_connectors` 等表。
3. 執行 6 項整合測試（原子領取、併發、續租、恢復、去重、狀態轉移）。
4. `after()` 清理測試資料（`DELETE FROM line_messages`、`line_connectors`）。

## 四、清理

測試結束會自動清理測試資料。若要手動清理測試資料庫：
```sql
DROP TABLE IF EXISTS line_messages;
DROP TABLE IF EXISTS line_connectors;
-- 若為專用測試庫，可直接刪除整個資料庫
DROP DATABASE line_bridge_test;
```

## 五、未執行時的行為

若 `LINE_BRIDGE_TEST_DATABASE_URL` 未設定，`test/lineBridgePostgres.test.js` 會以 **`it.skip`** 明確標記為**未執行（skipped）**，不會被記為通過，也不會對任何資料庫寫入。

## 六、驗證狀態

| 項目 | 狀態 |
|------|------|
| 測試程式 | ✅ 已實作（`test/lineBridgePostgres.test.js`） |
| 真實 PostgreSQL 整合測試通過 | ❌ 本環境未設定測試資料庫，**未執行**（skip） |
| 正式 Neon 寫入 | ❌ 從未寫入 |
