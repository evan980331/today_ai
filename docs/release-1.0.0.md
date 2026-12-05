# Project Comet — Stella 1.0.0 Release Notes

- 發布日期：2026-12-05
- 範圍：P10 Computer Use Platform、P11 Cloud App Usage Monitoring、Stella VS Code Extension 1.0.0
- Migration：`015_p10_computer_use.sql`、`016_p11_usage_monitoring.sql`（皆 additive；**未對正式 DB 套用**）

## 1. 已實作且測試通過

### P10 Computer Use

- 可插拔 Driver：`fake_browser`／`fake_desktop`、`playwright`（lazy optional）、`windows_desktop`（雙重 opt-in）。
- 嚴格 Action Schema：browser 13 種、desktop 8 種＋UIA 4 種＋`browser.read`；未知 action／欄位、非 http(s)、含帳密 URL、超長輸入一律拒絕。
- Permission：全部經 P9 `PermissionBroker`；read 自動、write／high 待核准；核准綁定 `sha256(driver|type|target|args|scope)`、單次消費、TTL fail-closed；Kill Switch（全域＋per-owner）。
- Session：pause／resume／cancel／checkpoint／crash recovery；driver timeout（15s）＋retry ≤2。
- Artifact：受控目錄、per-session 子目錄、`wx`、realpath symlink 檢查、8 MiB、類型白名單；DB 只存中繼資料。
- Sandbox（**application-level**）：併發 3／owner、200 步、15 分鐘、32 MiB artifact／session；**不具 OS-level sandbox／VM**。
- API `/api/computer/*`、Canonical `computer.*` 事件、`computer_use` runtime 經既有 Orchestrator 派遣。
- Extension「Computer」分頁：driver 健康、session、待核准、action 時間軸、artifact 預覽、Kill Switch modal。

### P11 Cloud App Usage Monitoring

- 獨立 Provider：`claude_code`（weekly＋five_hour）、`antigravity`（weekly＋模型分類）、`freebuff`（daily＋每模型）；另有 `fake` 與 `computer_use_readonly`。
- Normalizer：欄位白名單、單位／週期不合併、`cycleKey`、敏感 `accountLabel` 過濾、percent 僅在 used＋limit 齊備時推導。
- Collector：內建 5 分鐘間隔（`start()`／`stop()`，timer unref）、手動 refresh 最小間隔 4 分鐘、去重、retry、reset event、daily aggregate、7 天 prune、health。
- Snapshot／History／Reset Schedule；`/api/usage/overview|providers|history|models|health`、`POST /api/usage/providers/:id/refresh`；owner-scoped、30 分鐘 stale。
- Extension「Usage」分頁：provider 狀態、額度、模型、重置倒數、七天歷史、手動 Refresh、來源與可信度。

## 2. Fake Runtime 驗證（測試替身，非真實 App）

- 全部 P10／P11 單元與 API 測試使用 fake driver／fake provider／暫存 SQLite；`sourceType: fake` 不會混入正式用量。
- Extension UI 測試使用 fake host／client，不是真實 VS Code。
- Fake 測試**不代表**真實 App 已整合。

## 3. 真實環境驗證（本機，2026-12-05）

| 項目 | 結果 |
|---|---|
| Playwright `1.65.2` + Chromium `1255`（`--no-save`） | **9／9 pass**：navigation／locator／click／type／select／scroll／screenshot／tabs／download／upload 路徑限制／timeout／crash／cleanup，且關閉後無殘留程序 |
| Windows UIA／真實輸入（`scripts/p10-win-live-check.js`） | **12／12 true**：list_windows／focus／UIA find／set value／invoke／真實 click／key／type／read-back／screenshot／focus guard |
| Core 測試 | P10 67／67、P11 40／40、P8＋P9 71／71、核心 275／275 |
| Extension 測試 | 76／76 |
| Build | `npm run build` → `build-check OK` |

Playwright 驗收使用本機 fixture 網站（`test/fixtures/p10-site`），未對真實第三方網站或外部帳號操作。

## 4. 尚未驗收或受限功能

- **Usage Monitoring 尚未取得任何真實用量**：Claude Code／Antigravity／Freebuff 皆無官方文件化的本機用量 API。Provider 目前回 `unavailable`，需使用者依 [`docs/p11-usage-monitoring.md`](p11-usage-monitoring.md) §9 從 App 官方用量畫面自行匯出 JSON 至 `data/usage-imports/`，再按 Refresh。**沒有自動抓取。**
- 背景定期採集未預設啟動：API 只在使用者／Extension 觸發時採集；需要排程時由部署端呼叫 `collector.start()`。
- **Computer Use 是 application-level sandbox**：併發、deadline、步數與 artifact 配額可強制；沒有 OS 層 cgroup／VM 隔離。
- 真人 VS Code 安裝 1.0.0 VSIX 點擊、真人核准流程 **NOT TESTED**（UI 測試用 fake host）。
- 真實第三方網站瀏覽、多螢幕混合 DPI、跨使用者 session 桌面、macOS／Linux desktop adapter 未驗收。
- 沒有 LLM planner：plan 必須由 Worker／Orchestrator 提供結構化步驟。
- 正式 `data/todayai_local.db` 未套用 migration 015／016。

## 5. 升級與安裝

1. Core：`npm install` → `npm run build`；migration 會在既有啟動流程以 additive 方式套用（本 Release 未對正式 DB 執行）。
2. Extension：安裝 `vscode-extension/dist/project-comet-stella-1.0.0.vsix`，重新載入 VS Code。
3. Usage：依文件匯入各 App 的用量 JSON；未匯入前顯示 `unavailable` 屬預期行為。

## 6. 已知限制

- `npm test` 全套仍包含 repo 既有的 UI／conversation 類失敗（與本 Release 無關，未修改其斷言）；本次以 P10／P11／P8／P9／核心／Extension／build 作為驗收範圍。
- 事件 payload 上限 16 KiB；screenshot 只以 artifact 引用進入事件。
