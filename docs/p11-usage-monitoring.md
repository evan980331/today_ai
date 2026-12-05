# P11 — Cloud App Usage Monitoring

> 本文件描述 Comet 的用量監控模組（`src/services/usage/*`、`src/routes/usage.js`、
> migration 016、Extension 1.0.0「Usage」分頁）。
> 本模組與 Computer Use（P10）保持分層：Computer Use 只提供唯讀畫面擷取能力，
> 不負責用量計算、歷史保存或 Dashboard。

## 1. 現況摘要（2026-12-05）

| 項目 | 狀態 |
|---|---|
| Provider Registry／Collector／Normalizer／Snapshot／History／Reset Schedule | 完成 |
| migration `016_p11_usage_monitoring.sql`（version 16，additive） | 完成（temp DB；正式 DB **未套用**） |
| API `/api/usage/*` | 完成（owner-scoped） |
| Extension「Usage」分頁（1.0.0） | 完成（fake host 測試） |
| Fake Provider／Computer Use 唯讀 Provider | 完成 |
| **真實 App 用量** | **尚未取得**：三個 Provider 目前皆回 `unavailable`（找不到匯出檔） |

**沒有任何一筆真實用量被寫入。** 目前資料庫中的用量只可能來自測試用的 fake
provider 或使用者自行放置的匯出檔；未放置時一律顯示 `unavailable`，不產生估計值。

## 2. 資料來源研究結果

| App | 官方本機用量介面 | 穩定可讀資料 | 採用方式 |
|---|---|---|---|
| Claude Code | 無公開文件化的本機用量 API／export 檔 | 無 | 由使用者在 App 用量畫面自行匯出 JSON 至 `data/usage-imports/claude_code.json`（`manual_import`） |
| Antigravity | 無公開文件化的本機用量 API | 無 | 同上，`data/usage-imports/antigravity.json` |
| Freebuff | 無公開文件化的本機用量 API | 無 | 同上，`data/usage-imports/freebuff.json` |

- 三個 App 都**沒有**被假設存在公開 API；Provider 不呼叫任何非官方端點。
- 不讀取密碼、Cookie、Token、瀏覽器登入資料；不繞過 App 權限；不做任何購買／付款／訂閱／帳戶修改。
- Computer Use 唯讀路線（`computer_use_readonly`）已預留：只接受 `sourceType: 'computer_use'`
  的觀測值，且仍需人工匯入，不會自行開瀏覽器登入。
- 缺檔／格式錯誤的處理：缺檔 → `unavailable`；JSON 結構錯誤 → `error`（collector health 記錄），
  不會以 0 或猜測值代替。

## 3. 分層架構

```
providers/*            → 只讀資料來源，輸出 raw observation（不做統計）
  base.createLocalFileProvider
  claudeCodeProvider / antigravityProvider / freebuffProvider
  fakeUsageProvider / computerUseReadOnlyProvider
        ↓
normalizer.js          → 欄位白名單、型別／範圍驗證、敏感字樣過濾、cycleKey
        ↓
collector.js           → 去重、retry、health、reset event、7 天 prune、daily aggregate
        ↓
repositories（usageRepositories.js）→ 唯一 SQLite 存取點（經 Unit of Work）
        ↓
snapshotService.js     → overview／models／history／health 讀模型（不估算）
        ↓
routes/usage.js        → /api/usage/*
```

Provider **不得**直接操作 SQLite、不得取得 orchestrator 或工具權限；collector 只做唯讀採集。

## 4. 統一觀測格式

| 欄位 | 說明 |
|---|---|
| `providerId` | `claude_code`／`antigravity`／`freebuff`／`fake`／`computer_use_readonly` |
| `accountLabel` | 可選；含 `@` 或 token／key／secret 字樣一律丟棄 |
| `modelId` | 模型或額度分類（Claude 為 `account`；Freebuff 為 `gpt-luna`／`deepseek-slow` 等） |
| `quotaType` | `five_hour`／`daily`／`weekly`／`monthly`／`session`／`unknown` |
| `usageValue` / `usageUnit` | 實際使用量與**自己的**單位（requests／tokens／hours／credits／percent／…） |
| `usagePercent` | 只在來源明確提供，或 `used`＋`limit` 同時具備時推導 |
| `remainingValue` / `remainingUnit` | 剩餘額度，與使用量分開 |
| `resetAt` / `resetType` | 下一次重置時間與類型（rolling／daily／weekly／fixed_interval／manual／unknown） |
| `observedAt` | 真實觀測時間（來源提供；缺失時由 collector 蓋章，不改寫歷史） |
| `sourceType` | `official_api`／`local_file`／`app_ui_readonly`／`computer_use`／`manual_import`／`fake` |
| `confidence` | `high`／`medium`／`low`／`unknown` |
| `status` | `ok`／`stale`／`unavailable`／`unsupported`／`error` |
| `cycleKey` | `quotaType|resetAt`；resetAt 改變即新週期，不覆蓋舊觀測 |

規則：

1. 不同 App／模型／單位／週期**永不相加**；Dashboard 以「provider × model × quotaType」分組。
2. `resetAt` 缺失時只用固定視窗長度推導*排程*（5 小時／每日／每週／每月），不推導用量。
3. 讀值超過 30 分鐘未更新 → 顯示 `stale`，不假裝即時。
4. 舊週期資料保留在 history，新的 reset 產生新 `cycleKey` 與 reset event。

## 5. 採集頻率與保存

- Collector 內建 **5 分鐘**間隔（`collector.start()`／`stop()`，timer `unref`）；同一 provider 兩次手動 refresh 至少間隔 **4 分鐘**（避免過度操作 App）。
- **目前 API 不自動啟動背景排程**：資料由 Extension／`POST /providers/:id/refresh` 手動觸發；若要定期採集，需由部署端呼叫 `collector.start()`（見 §10）。
- 只在讀值變更時寫新 snapshot；`observed_at` 保留原始時間。
- Daily aggregate 以每日為單位保存 `usageValue ?? usagePercent`，並標記單位。
- **7 天**保留：snapshots／daily aggregates／reset events／model usage records；
  collector health 與 provider 設定、模型目錄不受 7 天限制。
- Prune 在每次採集後執行；測試以可注入時鐘驗證邊界。

## 6. API

| Method | Path | 說明 |
|---|---|---|
| GET | `/api/usage/overview` | 三個 App 狀態、目前額度、`resetInMs`、最後採集、來源／可信度 |
| GET | `/api/usage/providers` | Provider 目錄、啟用狀態、health、`catalogVerified` |
| GET | `/api/usage/history?days=7` | 每日彙總與重置事件（上限 7 天） |
| GET | `/api/usage/models` | 每個 provider × model × quotaType 的最新觀測 |
| GET | `/api/usage/health` | collector 健康、連續失敗次數、最後錯誤碼 |
| POST | `/api/usage/providers/:providerId/refresh` | 手動採集（唯讀、無 App 副作用、有最小間隔） |

所有端點沿用既有 owner scope 與錯誤格式；refresh 只讀本機匯出檔，不執行任何 App 操作。

## 7. Extension 1.0.0「Usage」分頁

- 三個 provider 卡片：狀態、額度、`resetInMs` 倒數、資料來源、可信度。
- 模型列表：Freebuff 每個模型獨立顯示（含 `detail.cooldownHours`／`remainingTimeLabel`）。
- 七天歷史：每日使用量與重置事件（不同單位分開呈現）。
- 手動 Refresh（單一 provider 或全部），錯誤與 `unavailable` 如實顯示。
- 訊息 allowlist：`usage/refresh`、`usage/provider`；payload 只允許固定欄位。

## 8. 測試

```bash
node --test test/p11-*.test.js          # 5 suites
cd vscode-extension && npm test         # 含 p11-usage-ui、messages 樣本
```

| 檔案 | 覆蓋 |
|---|---|
| `p11-normalizer.test.js` | 欄位白名單／單位／quotaType／cycleKey／percent 推導／敏感 accountLabel／非法值 |
| `p11-providers.test.js` | 三 provider 獨立執行、缺檔 `unavailable`、shape error、catalog、Computer Use 唯讀 provider、fake provider |
| `p11-collector.test.js` | 去重、retry、health、reset event、7 天 prune、最小間隔、每日彙總 |
| `p11-snapshots.test.js` | overview／models／history／health、stale 30 分鐘、resetInMs、不跨單位相加 |
| `p11-api.test.js` | 401、owner scope、refresh 間隔、錯誤碼、provider 啟停 |
| `vscode-extension/test/p11-usage-ui.test.js` | 分頁渲染、refresh、provider 切換、錯誤狀態 |

## 9. 需要使用者授權的最小步驟

1. 打開該 App 的官方用量畫面。
2. 依畫面數字自行存成 JSON（範例）：

```json
{
  "observedAt": "2026-12-05T09:00:00Z",
  "sourceNote": "manual export from app usage screen",
  "quotas": [
    { "quotaType": "weekly", "used": 42, "limit": 100, "unit": "percent", "resetAt": "2026-12-08T00:00:00Z" },
    { "quotaType": "five_hour", "used": 3, "limit": 20, "unit": "percent", "resetAt": "2026-12-05T13:00:00Z" }
  ]
}
```

3. 存到 `data/usage-imports/<provider>.json`（`claude_code.json`／`antigravity.json`／`freebuff.json`）。
4. 在 Extension 按 Refresh，確認 `sourceType`、`confidence`、`observedAt` 與 App 畫面一致。

> 未完成上述步驟前，Dashboard 會顯示 `unavailable`；這是預期行為，不是錯誤。

## 10. 限制

- 無官方 API，也沒有穩定的本機資料庫格式；因此不做自動背景讀取 App 私有檔。
- 沒有真實用量資料，`usagePercent` 不會被估算；不同模型與週期不共用額度。
- 7 天以外的歷史會刪除；provider 設定與模型目錄永久保留。
- 正式 `data/todayai_local.db` 未套用 migration 016；未 commit／push。
