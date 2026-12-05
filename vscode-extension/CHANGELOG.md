# Changelog

## 1.0.0 — 2026-12-05

P10 Computer Use + P11 Cloud App Usage Monitoring 正式發布（Extension 1.0.0）。

- Computer 分頁（沿用 0.8.0 功能）：Driver 健康、Session 清單、Action 時間軸、待核准、Pause／Resume／Cancel、Crash Recovery、Screenshot／Artifact 預覽、Kill Switch。
- Usage 分頁：Claude Code／Antigravity／Freebuff 的 Provider 狀態、每模型／週期額度、重置倒數、七天歷史、手動 Refresh、來源與可信度。
- Core 端完成本機實機驗收：Playwright 9／9、Windows UIA／真實輸入 12／12；Extension 仍為 fake host 測試，真人 VS Code 安裝點擊 **NOT TESTED**。
- Usage Monitoring 尚未自動取得任何 App 真實用量；Provider 需使用者依 `docs/p11-usage-monitoring.md` 匯入本機 JSON，缺資料顯示 `unavailable`。
- Computer Use 為 application-level sandbox（併發／deadline／步數／artifact 配額），**不具 OS-level sandbox**。

## 0.9.0 — 2026-12-04

P11 Cloud App Usage Monitoring（Claude Code／Antigravity／Freebuff）。

- 新增 Usage 分頁：三個 App 的 Provider 狀態、每個模型／週期的額度、重置倒數、最後採集時間、來源與可信度。
- 七天歷史：每日彙總（依單位分開）、重置事件、採集失敗紀錄；不同單位與週期不相加。
- 手動重新採集（全部或單一 Provider）只觸發 Core 的唯讀 collector，不執行任何 App 操作。
- Provider 可獨立啟用／停用；訊息 allowlist 新增 `usage/refresh`、`usage/provider`，provider id 以固定格式驗證。
- 無可用來源時顯示 unavailable；Fake 測試資料標示 fake，不會混入正式用量。
- 版本 0.9.0（P10 + P11 階段；P10 Computer 分頁沿用 0.8.0 內容）。

## 0.8.0 — 2026-12-04

P10 Computer Use Platform。

- 新增 Computer 分頁：Driver 健康狀態、工作階段清單、Action 時間軸、待核准操作、Pause／Resume／Cancel、Crash Recovery、Screenshot／Artifact 預覽與安全警告。
- 核准對話框明示「綁定精確操作、單次使用」；核准沿用 Core 的 P9 Permission Broker，不新增授權通道。
- Kill Switch 需 modal 確認才會啟動；全域環境變數狀態由 Core 回報。
- Webview 訊息 allowlist 新增 `computer/*`，session／action／artifact id 以固定格式驗證；非圖片 Artifact 不會被下載到 webview。
- 版本 0.8.0（P10 階段）。

## 0.7.1 — 2026-12-04

P9 正式發布打包。功能與 0.7.0 相同，重新打包以對齊 P9 commit 與版本紀錄。

- Workers 分頁：Driver（native／ACP）清單與切換、健康狀態、ACP session、待核准權限請求、事件時間軸。
- Chat 麥克風與 `comet.voice.dictate`（`Ctrl+Alt+V`／`Cmd+Alt+V`）；音訊只經 Extension host 以 raw HTTP 送 Core，不進 webview state。
- 訊息 allowlist 與長度上限；憑證仍只走 VS Code password prompt。

## 0.7.0 — 2026-12-03

- 新增 Workers 分頁（P9），Chat 麥克風按鈕與語音快捷鍵。

## 0.6.0 — 2026-12-02

- 新增整合（MCP）分頁（P8）：伺服器清單、manifest 掃描、install plan 與 hash 確認、生命週期、憑證、Worker tool grant、audit、setup assistant。

## 0.5.0 — 2026-12-01

- More 新增同步與備份（P7）：狀態、立即同步、重試、備份建立／驗證／還原。

## 0.4.0 — 2026-11-30

- 新增知識分頁（P6）：匯入、搜尋、citation、重新索引、移除。

## 0.3.0 — 2026-11-30

- P5.18：對話草稿、Auto 建立即派遣、Chat 指定 Worker、Tasks 八階段與詳情、`comet.fontSize`。
