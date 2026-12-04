# P5.7 VS Code Extension（已實作）

狀態：**完成實作、測試、安裝**（2026-11-30）
目錄：`vscode-extension/`　VSIX：`vscode-extension/dist/project-comet-stella-0.1.0.vsix`
限制：Fake Runtime 驗收；未執行真實模型推論。真人登入與互動需由使用者完成。

---

## 1. 架構邊界

```
VS Code Extension ──HTTP(cookie session)──► Project Comet Core (Express)
                                                   │
                                        SQLite（唯一寫入權威）
                                         Worker / Proposal / Checkpoint / Artifact
```

- Core 完全獨立：未安裝 Extension、Extension 未連線時 Core 功能不變。
- Extension **不**讀寫 SQLite、**不**執行 git／npm、**不**啟動 Worker／模型。
- 所有 owner 判定都在 Core：Extension 只帶自己的 session cookie。
- Extension 不保存密碼；只把 Core 發出的 `todayai_session` cookie 存在 VS Code SecretStorage。

## 2. 功能與資料來源

| # | 功能 | 實作 | 來源 API |
|---|---|---|---|
| 1 | 連線與狀態顯示 | 狀態列 `$(rocket) Stella: <user>`／`$(debug-disconnect)`；`comet.connect` | `GET /api/health`、`POST /api/auth/login`、`GET /api/auth/me` |
| 2 | Task 建立／管理 | `comet.createTask`（標題、內容、Workspace、可立即派遣） | `POST /api/tasks`、`POST /api/tasks/:id/dispatch`、`GET /api/tasks` |
| 3 | Stella／Worker 狀態 | Workers 側欄（名稱、runtime、版本、taskTypes） | `GET /api/orchestrator/workers` |
| 4 | Progress／Session／執行紀錄 | Task 子節點＋詳情 Webview（Run／Session／Queue／最近事件） | `GET /api/tasks/:id/snapshot` |
| 5 | Project Memory | 側欄列表與關鍵字搜尋 | `GET /api/memories`、`POST /api/memories/retrieve` |
| 6 | Checkpoint／Handoff | 側欄 Checkpoints；Task 詳情與 `comet.showCheckpoint` | `GET /api/checkpoints`、snapshot、`GET /api/handoffs?taskId=` |
| 7 | Git Diff／Proposal | `comet.showDiff` 以 diff 文件開啟；Proposal 節點 | `GET /api/tasks/:id/diff`、`GET /api/change-proposals/:id` |
| 8 | Approve／Reject | 樹節點、命令與 Webview 按鈕 | `POST /api/change-proposals/:id/apply|reject` |
| 9 | Worker Artifact | `comet.showArtifacts`、詳情列表 | `GET /api/tasks/:id/artifacts` |
| 10 | 選擇 Workspace | `comet.selectWorkspace`（顯示 branch／clean 狀態） | `GET /api/workspaces`、`GET /api/workspaces/:id/repo` |
| 11 | 斷線／重啟／恢復 | 網路錯誤明確提示；401 清除 cookie 並引導重新登入；15 秒輪詢恢復 | 全部 |
| 12 | 狀態區分 | `running`／`pending|blocked|handoff|paused`／`completed`／`failed|cancelled` 對應不同 icon 與顏色 | snapshot／task status |

## 3. 原始碼結構

| 檔案 | 內容 |
|---|---|
| `src/api.js` | `CoreClient`（fetch、cookie、逾時、`ApiError{status,code}`）；純 JS，可獨立測試 |
| `src/state.js` | 狀態分類、Task 子節點模型、Webview HTML（含 HTML escape、CSP） |
| `src/extension.js` | activate／TreeDataProvider／Webview／命令／SecretStorage／輪詢 |
| `test/api.test.js` | 12→6 項 API client 契約（login cookie、錯誤碼、逾時、端點路徑） |
| `test/state.test.js` | 6 項狀態分類、子節點、Proposal 去重、Webview escape |
| `../scripts/build-vsix.js` | 無網路打包 VSIX（OPC manifest＋`extension/`），解壓驗證 |

## 4. 安裝與使用

```bash
cd vscode-extension
npm test
npm run package
code --install-extension dist/project-comet-stella-0.1.0.vsix
```

1. `npm start` 啟動 Core（預設 3000）。
2. VS Code 執行 `Comet: Connect to Core / Login`。
3. `Comet: Select Workspace` → `Comet: New Task` → 展開 Task 檢視進度。
4. Proposal 出現後以節點或命令 Approve／Reject（只影響該 Workspace）。

設定：`comet.coreUrl`、`comet.taskLimit`、`comet.refreshIntervalSeconds`。

## 5. 驗收

| 項目 | 結果 |
|---|---|
| Extension 專項 | `cd vscode-extension && npm test`：tests 12／pass 12／fail 0 |
| Coding API 契約 | `node --test test/p5-7-coding-api.test.js`：tests 6／pass 6／fail 0（真實 Express＋temp SQLite＋temp Git repo；owner 隔離、prepare／proposal／approve／tests／diff／finalize／handoff、clone、400/404） |
| 打包 | `node scripts/build-vsix.js`：15962 bytes、12 commands、2 views，解壓含 `extension.vsixmanifest`、`[Content_Types].xml`、`extension/package.json`、`extension/src/extension.js` |
| 安裝 | `code --install-extension … --force` → `Extension 'project-comet-stella-0.1.0.vsix' was successfully installed`；`code --list-extensions` 可見 `project-comet.project-comet-stella@0.1.0` |
| NOT TESTED | 在 VS Code UI 內實際登入、點擊每個命令、Webview 按鈕的真人操作；需要使用者自己的 Core 帳密與執行中的 Core。Approval 經 HTTP route 的成功路徑在 temp DB 下無法完成（tool 層 workspace store 綁定預設 DB），已以同一 Proposal Service 驗證並記錄。 |

## 6. 已知限制

- Core 重啟後記憶體中的 Change Proposal 會消失（`changeProposalService` 為 TTL in-memory）；Extension 會顯示空狀態。需要跨重啟審核時，應在 Core 啟動時保留或改為持久化（未實作）。
- 沒有 bundler／typecheck；以 Node `--check` 與 node:test 驗證。
- Memory 端點在無 Neon 時為 Core 進程內儲存（既有設計），重啟後清空。
