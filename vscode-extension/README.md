# Project Comet — Stella (VS Code Extension 2.0)

Stella 是 Project Comet 的 IDE 入口：以聊天為主，直接建立／查看／控制 Task、審核 Worker 的變更、管理 Workspace 與 Memory。Extension 只透過 Core 的正式 HTTP API 與 session cookie 溝通；Core 可以完全獨立於 VS Code 運作。

## 功能

- **Stella Chat**：自然語言建立任務、查看進度、暫停／繼續／取消／派遣、切換 Workspace；對話與歷史持久化在 Core SQLite。新對話是草稿，首次送出才建立並切換（舊對話保留）。
- **Worker 選擇**：輸入區可選 Auto（由 Orchestrator 選擇，預設）或指定 Worker Registry 中的 Worker；Core 會驗證存在／啟用／taskType／capability 並仍執行 Model Router 與資源檢查，不符時明確回報原因。
- **Auto 派遣**：Auto 模式建立 Task 後直接交由既有 EntryDispatch 派遣，回覆「已排入佇列／排隊中／沒有可用 Worker」等實際結果。
- **Workspace 自動綁定**：開啟 Repository 後，Core 重用同來源的隔離 Workspace，或 local clone 一個新的；原始 checkout 不會被 Worker 修改。
- **Tasks**：八階段（待派遣／排隊中／執行中／等待審核／已暫停／已完成／失敗／取消）、狀態標籤、搜尋與篩選、Worker／Model／Run／Session／Queue／Checkpoint／Handoff、Artifacts、最近事件、原始 Worker 選擇；暫停／繼續／取消／派遣。
- **字體**：`comet.fontSize`（normal／large），整個 Sidebar 的訊息、任務標題、狀態與按鈕同步放大；More 分頁可切換。
- **Workers（P9，0.7.1）**：Drivers（native／ACP）與健康狀態、待核准權限請求、事件時間軸；Chat 麥克風（`comet.voice.dictate`）。版本與相容性見 [`CHANGELOG.md`](CHANGELOG.md)。
- **整合（MCP，P8，0.6.0）**：伺服器清單（transport／scope／版本／工具數／健康／風險）、掃描 Workspace manifest、install plan（顯示命令與警告，modal 確認 exact hash）、start／stop／restart／health／update／rollback／disable／enable／uninstall、憑證 fingerprint 與 password prompt（值不進 webview state）、Worker tool grant／撤銷、近期 audit 與自然語言 setup assistant。MCP 工具永遠需要 explicit grant。
- **同步與備份（P7，0.5.0）**：More 顯示 Neon 設定狀態（不顯示 URL）、待同步／處理中／失敗／已同步、最後成功與錯誤、開放衝突；可「立即同步」「重試失敗」「以本機為準重送」；備份可建立、驗證、還原（modal 確認；Core 會先建安全快照並驗證 Schema／FK／筆數）。
- **知識（Knowledge Base，0.4.0）**：來源列表與索引狀態（片段數／向量狀態）、匯入 Workspace 檔案（相對路徑）、新增手動筆記、全文搜尋結果與 citation（文件／chunk／heading／offset）、來源內容檢視、重新索引、移除（modal 確認）。文件內容只作為參考資料，不會成為指令。
- **Review**：pending Change Proposal、+/- 統計、檔案清單；以 VS Code 原生 Diff Editor 檢視，modal 確認後才核准／拒絕。
- **More**：Workspace 切換、Workers、Memory 搜尋、Checkpoint 恢復／取消、Settings（Core URL、更新間隔、Task 上限、自動綁定）、登出。
- 少量必要命令：`Comet: Open Stella`、`Connect to Core / Login`、`Set Core URL`、`Logout`、`Refresh`。

## 安裝

需求：Project Comet Core 已啟動（預設 `http://127.0.0.1:3000`）、Core 已設定登入使用者。

```bash
cd vscode-extension
npm test
npm run package          # 產生 dist/project-comet-stella-0.7.1.vsix
code --install-extension dist/project-comet-stella-0.7.1.vsix
```

或在 VS Code：Extensions → `...` → **Install from VSIX...**。

## 使用

1. 點 Activity Bar 的 **Project Comet** 圖示開啟 Stella。
2. 輸入 Core URL、使用者名稱、密碼（只送到本機 Core；cookie 存在 SecretStorage）。
3. 開啟要工作的 Repository；Stella 會自動綁定隔離 Workspace（可在 More 切換或重新綁定）。
4. 在 Chat 輸入「建立任務：修正 README 的安裝說明」；Auto 模式會建立 Task 並立即交給 Orchestrator（回覆會顯示派遣結果）。如需指定 Worker，先用輸入區上方選單選擇（預設 Auto）。
5. Tasks 分頁看階段（待派遣／排隊中／執行中…）、Worker／Run／Session／Queue 與詳情；可暫停／繼續／取消。
6. Review 分頁出現 Proposal 時，先「查看 Diff」開原生 Diff Editor，再「核准並套用」或「拒絕」。
7. 在 Tasks 的 Artifacts 開啟 Worker 產出；More 可搜尋 Memory 與恢復 Checkpoint。
8. 「知識」分頁：輸入 Workspace 相對路徑匯入檔案，或新增筆記；用搜尋框找片段，結果可「查看來源」；來源可重新索引或移除。Task 執行時 Core 會自動依 prompt 檢索（需 Worker 具備 `knowledge.read`）。

## 設定

| 設定 | 預設 | 說明 |
|---|---|---|
| `comet.coreUrl` | `http://127.0.0.1:3000` | Core 位址 |
| `comet.taskLimit` | `20` | 顯示的 Task 數量 |
| `comet.refreshIntervalSeconds` | `15` | 自動更新間隔（0 關閉） |
| `comet.autoBindRepository` | `true` | 開啟 Repository 時自動綁定 Workspace |
| `comet.fontSize` | `normal` | Sidebar 字級：`normal`（13px 基準）或 `large`（15.5px 基準） |

## 開發與測試

```bash
cd vscode-extension
npm test                  # 64 項：API client（含 P8 路徑）、state、message 白名單、sidebar CSP、controller、diff provider、P5.18 UI、P6 Knowledge、P7 Sync／Backup、P8 MCP 整合 UI／權限／憑證
```

Webview UI harness（不需要 VS Code，使用真實 `media/` 模組與 mock `acquireVsCodeApi`）：

```bash
npm run ui:harness        # 於 repo 根目錄
# http://127.0.0.1:4173/test/ui/harness.html
```

## 安全邊界

- 不讀寫 SQLite、不執行 git／npm、不啟動 Worker 或模型。
- 不保存密碼；只保存 Core 發出的 session cookie。
- Webview 使用 nonce CSP、只允許本地 `media/` 資源、明確訊息白名單與欄位驗證；所有資料以 `textContent` 插入。MCP 憑證值由 VS Code password prompt 直接送 Core，不進 webview state。
- Proposal 核准、Checkpoint 恢復、取消都需要 VS Code modal 確認；核准仍經 Core 的權限／過期／指紋／審計檢查。
- 401 會清除 cookie 並回到登入；Core 重啟後重新整理即可恢復。

## 已知限制

- Change Proposal 暫時存在 Core 進程內（TTL）；Core 重啟後 Review 清單消失。Chat 對話已持久化。
- Chat 回覆是 deterministic 意圖結果，不是 LLM 生成；真實模型對話屬後續 Provider 階段。
- 未在 VS Code UI 內以真人帳密完成登入／點擊驗收；已用 fake host 與 Chromium harness 驗證同一 webview／controller 程式。
- Knowledge 搜尋預設為全文（FTS5）；Core 目前只有 `none`／`fake` embedding provider，沒有真實語意模型。掃描 PDF（無文字層）與目錄匯入 UI 尚未支援。
- 同步需要 Core 的 `DATABASE_URL` 與 `P7_SYNC_ENABLED=true`；未設定時只顯示本機模式。真實 Neon 連線、跨機器還原與 VS Code 真人點擊皆未驗收。
- MCP 真實 Notion／GitHub OAuth、外部 MCP server 與跨機器未驗收；外部 server 以目前使用者權限執行，不是 sandbox。
- 匯入檔案的路徑是 Core 隔離 Workspace 的相對路徑，不是原始 checkout 的絕對路徑。
