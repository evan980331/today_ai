# Project Comet

Project Comet 是本機優先（Local-First）的 AI 協作系統；使用者面對的 AI 助理名稱是 **Stella**。
Discord Bot 顯示名稱也是 Stella；Worker、內部 ID 與技術模組保留原技術名稱，不為了改名破壞既有資料。

## 現況（2026-12-02）

- **P5 Gateway**：Discord WebSocket Gateway、Binding／Owner／Viewer 權限、Task 控制、狀態訊息編輯、Delivery 帳本。
- **P5.4.4**：單一實例鎖、Health 快照、失敗紀錄、Supervisor 有界重啟、Windows 使用者層級開機自動啟動。
- **P5.5**：Slash Commands（`/help`、`/status`、`/task create|list|show|cancel|pause|resume|redispatch`、`/worker list|status`），3 秒內 defer、完成後 edit original／follow-up。
- **P5.6**：Workspace 與 Repo（clone／attach／branch）、Coding Worker 執行前 Git 檢查、Diff／測試產出、Change Proposal、Checkpoint／Handoff。Fake Runtime 驗證流程，未執行真實模型推論。
- **P5.7**：VS Code Extension 基礎（Core HTTP API、SecretStorage、Diff／Proposal）；已由 P5.9 的 Stella Sidebar 取代命令／TreeView 入口。
- **P5.9–P5.14**：Stella Sidebar（Chat／Tasks／Review／More）、Workspace 自動綁定、Task 控制、原生 Diff、Artifact 檢視與對話持久化。
- **P5.18**：對話草稿（新對話不再被舊對話搶回）、Auto 建立即派遣、Chat 指定 Worker（Core 驗證且不繞過 Model Router／Policy）、Tasks 八階段／搜尋／完整詳情、`comet.fontSize` 字體設定；VSIX `vscode-extension/dist/project-comet-stella-0.3.0.vsix`。
- **P5.8**：Provider Interface 與 P6～P8 擴充界線已文件化（`docs/strategy/p5-8-provider-architecture.md`）；不以 UI 自動化操作既有 AI App。
- **P8**：MCP & Integration Platform（migration 013，additive）——owner／project／workspace scope 的 MCP Registry、hash 化 install plan（15 分鐘 TTL、單次核准）、AES-256-GCM credential、stdio／streamable HTTP transport、版本化 update／rollback、健康檢查、動態 ToolRegistry 與 audit；MCP 永遠 explicit grant，Worker `*` **不**授權 MCP，高風險另需核准。VS Code 0.6.0「整合」分頁可掃描／核准／啟動／設憑證／授權工具。真實 Notion／GitHub OAuth、外部 MCP 與真人 VS Code 驗收 **NOT TESTED**。詳見 [`docs/p8-mcp-platform.md`](docs/p8-mcp-platform.md)、[`docs/mcp-operations.md`](docs/mcp-operations.md)。
- **P10**：Computer Use Platform（migration 015，additive）——可插拔 Browser／Desktop Driver（fake／Playwright／Windows UIA opt-in）、嚴格 Action Schema 與結構化 Planner、Session（Pause／Resume／Cancel／Checkpoint／Crash Recovery）、Permission Guard（核准綁定 fingerprint、單次消費）、Kill Switch、domain／路徑 allow-list、Canonical `computer.*` 事件與受控 Artifact 目錄；`computer_use` runtime 由既有 Orchestrator 派遣，API 在 `/api/computer/*`。Playwright 1.65.2＋Chromium 實測 9／9、Windows UIA／真實滑鼠鍵盤 12／12、Session Sandbox 邊界（併發／deadline／配額）已測試；真人 VS Code／核准 **NOT TESTED**。VS Code 1.0.0「Computer」分頁。詳見 [`docs/p10-computer-use.md`](docs/p10-computer-use.md)、[`docs/strategy/p10-computer-use.md`](docs/strategy/p10-computer-use.md)。
- **P11**：Cloud App Usage Monitoring（migration 016，additive）——獨立 Usage Provider（`claude_code`／`antigravity`／`freebuff`）、Collector（5 分鐘、7 天保留）、Normalizer（不同單位／週期不合併）、Snapshot／History／Reset Schedule、`/api/usage/*`；VS Code 1.0.0「Usage」分頁。三個 App 無官方本機用量 API，Provider 只讀使用者手動匯出的 JSON，目前 **尚未取得真實用量**（顯示 `unavailable`）。詳見 [`docs/p11-usage-monitoring.md`](docs/p11-usage-monitoring.md)。
- **P9**：Repository、Worker & Integration Ecosystem（migration 014，additive）——Worker Driver（native／ACP stdio）、Canonical Event Stream（seq／SSE／replay）、Permission Broker（MCP 委派 P8、native／ACP 用 Worker allow-list）、Typeless／Fake STT 語音層（金鑰加密、音訊不落盤）、Repo bootstrap／分層設定、Extension 相容矩陣與 Ed25519 套件驗證。VS Code 0.7.1 新增「Workers」分頁、Chat 麥克風與 `comet.voice.dictate`。真實 ACP CLI、Typeless 金鑰、真人麥克風與 VS Code 驗收 **NOT TESTED**。詳見 [`docs/p9-worker-platform.md`](docs/p9-worker-platform.md)、[`docs/p9-voice.md`](docs/p9-voice.md)、[`docs/p9-repo-ecosystem.md`](docs/p9-repo-ecosystem.md)。
- **P7**：Neon Sync／Backup（migration 012，additive）——SQLite 仍是唯一寫入權威；outbox `pending／processing／synced／failed`、lease、冪等鍵與指數退避；Neon 只收 event／entity 快照（版本保護、衝突需明確 `local_wins`）；`VACUUM INTO` 備份含 P1–P6（含 Knowledge）完整性／FK／schema／筆數驗證，還原需確認並先建安全快照；Extension 0.5.0 More「同步與備份」。真實 Neon 連線與跨機器還原演練 **NOT TESTED**。詳見 [`docs/p7-sync-backup.md`](docs/p7-sync-backup.md)、[`docs/disaster-recovery.md`](docs/disaster-recovery.md)。
- **P6**：Knowledge Base（migration 011）——Workspace 檔案／筆記匯入、Markdown／TXT／JSON／HTML／code／PDF 文字層解析、heading／offset chunking、hash 去重與增量版本、FTS5＋CJK 全文搜尋、可替換 Embedding Provider（目前 `none`／`fake`）、Task 執行前 bounded context 注入與 Worker `knowledge.read` 政策；VS Code 0.4.0「知識」分頁可匯入／搜尋／查看／重新索引／移除。真實語意 embedding、OCR、vector DB 與 PDF 效能驗收**未完成**。詳見 [`docs/strategy/p6-knowledge-base.md`](docs/strategy/p6-knowledge-base.md) 與 [`docs/knowledge-base.md`](docs/knowledge-base.md)。

## VS Code Extension

```bash
cd vscode-extension && npm test
npm run package        # 產生 dist/project-comet-stella-0.7.1.vsix
code --install-extension dist/project-comet-stella-0.7.1.vsix
```

安裝後點 Activity Bar 的 Project Comet 圖示，或執行 `Comet: Open Stella`；在 Sidebar 輸入 Core URL（預設 `http://127.0.0.1:3000`）與帳密。Core 必須先以 `npm start` 啟動。詳見 [`vscode-extension/README.md`](vscode-extension/README.md)、[`docs/strategy/p5-9-vscode-ux.md`](docs/strategy/p5-9-vscode-ux.md) 與 [`docs/strategy/p5-18-ux-worker-selection.md`](docs/strategy/p5-18-ux-worker-selection.md)。

正式架構與 Roadmap（P0–P12）請從 [`docs/strategy/README.md`](docs/strategy/README.md) 進入。P8 為 MCP／整合平台；P9 Repo／Worker／語音生態已實作（外部 CLI／真人操作 NOT TESTED）；P10 Computer Use 已實作並完成本機實機驗收（真人 VS Code NOT TESTED）；P11 Cloud App Usage Monitoring 已實作但尚無真實 App 用量；P12 Autonomous Agent 尚未實作。

## 啟動

```bash
npm install
npm run gateway            # 只啟動 Discord Gateway（不含 Express／LINE／Worker／模型）
npm run gateway:supervisor # 同上，加上異常退出重啟
npm run gateway:status     # 唯讀健康檢查（lock／health file／failure log）
npm start                  # 舊有 Express 介面
```

Slash Command 註冊（一次性；bulk overwrite 可重複執行）：

```bash
npm run discord:register
```

Windows 開機自動啟動（目前使用者、不需系統管理員）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/gateway-autostart.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/gateway-autostart.ps1 -Status
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/gateway-autostart.ps1 -Unregister
```

## 邊界

- 不在 repo 內保存或輸出 Token／Secret／API Key。
- 本機主庫為 SQLite（`data/todayai_local.db`，WAL）；Neon 只作遠端同步（P7）。
- 未驗證的能力不會標成完成；`STATUS_REPORT.md` 區分已驗證／未測試。
