# Changelog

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
