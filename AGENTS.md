# Today AI — Agent 指引

本檔給 Cursor、OpenCode、Antigravity Agent、未來本地 Worker 與其他編碼 Agent。  
**Architecture v2 正式架構藍圖、Roadmap、資料模型與執行規範**請參閱：

→ 策略文件索引：[`docs/strategy/README.md`](docs/strategy/README.md)  
→ 正式核心架構規範：[`docs/strategy/architecture-v2.md`](docs/strategy/architecture-v2.md)  
→ 資料架構與 ER 規範：[`docs/strategy/data-architecture.md`](docs/strategy/data-architecture.md)  
→ Worker 執行與交接架構：[`docs/strategy/worker-execution-architecture.md`](docs/strategy/worker-execution-architecture.md)  
→ 記憶與 Context 管理架構：[`docs/strategy/memory-context-architecture.md`](docs/strategy/memory-context-architecture.md)  
→ 正式 Roadmap (P0～P11)：[`docs/strategy/roadmap.md`](docs/strategy/roadmap.md)  
→ 決策紀錄：[`docs/strategy/decision-log.md`](docs/strategy/decision-log.md)  
→ P8 MCP 平台（策略）：[`docs/strategy/p8-mcp-platform.md`](docs/strategy/p8-mcp-platform.md)  
→ P8 MCP 實作與限制：[`docs/p8-mcp-platform.md`](docs/p8-mcp-platform.md)  
→ MCP 操作手冊：[`docs/mcp-operations.md`](docs/mcp-operations.md)  
→ P9 Worker／ACP／事件流／權限：[`docs/p9-worker-platform.md`](docs/p9-worker-platform.md)  
→ P9 語音（Typeless／Fake STT）：[`docs/p9-voice.md`](docs/p9-voice.md)  
→ P9 Repo bootstrap／設定／Extension 驗證：[`docs/p9-repo-ecosystem.md`](docs/p9-repo-ecosystem.md)  
→ P9 策略與來源表：[`docs/strategy/p9-ecosystem.md`](docs/strategy/p9-ecosystem.md)  
→ P10 Computer Use（UIA／Playwright／Sandbox／限制）：[`docs/p10-computer-use.md`](docs/p10-computer-use.md)  
→ P11 用量監控（Claude Code／Antigravity／Freebuff）：[`docs/p11-usage-monitoring.md`](docs/p11-usage-monitoring.md)

目前衝刺與模組現況（不要覆蓋成長期規劃副本）：

- [`PLAN.md`](PLAN.md) — Local-First 重建與 M3 計畫（P8 §13、P9 §14、P10 §15、P11 §16）
- [`STATUS_REPORT.md`](STATUS_REPORT.md) — 實作與測試紀錄（P8–P11 狀態與 NOT TESTED）

P8 安全不變量：MCP 永遠 opt-in；install plan 未帶 exact hash 不得安裝；MCP tool 需 explicit grant（Worker `*` 不適用）；secret 不得進 repo／DB 明文／log／Extension state；外部 MCP server 不是 sandbox。

P9 安全不變量：Comet 是唯一 Orchestrator，ACP 只執行；Permission Broker 不建第二套 grant；語音音訊不落盤、Typeless 金鑰只在 Core；Repo bootstrap 需 exact hash、不覆寫、只寫 workspace；`unsigned` 套件不得視為 trusted。

## 開始工作前

1. **閱讀架構文件**：若任務涉及架構、新功能、Roadmap、資料庫或遠端通道，必須先閱讀 `docs/strategy/` 中的相關規格書與 decision-log。
2. **遵守狀態誠實原則**：對照「已驗證／已實作但未完整驗收／規劃中／待研究」。**不得把規劃中的功能標成已完成。**
3. **決策更新追蹤**：實作完成或重大決策變更後，在 `decision-log.md` 新增一筆 ADR，並更新 `roadmap.md` 對應階段狀態。
4. **單一事實來源**：不要在多個檔案複製整份規劃。本檔與 `PLAN.md` 只保留關鍵連結與規則摘要。

## 必須遵守的 Architecture v2 核心原則

- **Architecture v2 是本專案正式長期架構**：所有新模組設計均需符合六層架構分工。
- **Project-Centric Memory**：專案記憶屬於 Project，不屬於 Worker；Worker 跨 Session 共享專案脈絡，但需受權限與版本衝突控制；嚴禁 Worker 私自維持不透明長期私有記憶。
- **Task 與 Session 嚴格分離**：Task 是工作本體，Session 是執行連線過程；Session 結束或中斷不得導致 Task 失敗，需能藉由 Checkpoint 完全復原。
- **Context 動態組裝**：上下文必須按 Token 預算組裝，禁止無限制累積歷史；超出時依六階協議降級，並產生可審計的 Context Snapshot。
- **所有重要操作可追溯**：Task 執行過程必須產出 `task_events`，記憶寫入必須攜帶來源追蹤（Provenance）。
- **Local-First 持久化**：本機主庫為 **SQLite (WAL)**（P1 建立），**Neon PostgreSQL** 專職遠端非同步同步與備份。
- **通訊與入口**：**Discord** 為未來主要遠端入口，**LINE Adapter 保留**（共用同一個 Orchestrator）。
- **執行沙盒與權限**：工具執行層強制受控（Filesystem 沙盒、指令白名單、Proposal 審核閘門），不得僅靠 Prompt 約束。
- **API Keys 絕不上雲**：不得將 API Keys 明文寫入資料庫或同步到 Neon，不得提交 `.env`。

## 本 repo 目前不是什麼（現況界線）

- 不是已完成的 Discord 遠端控制（尚無 discord 模組）。
- SQLite 主庫已由 P1 建立（WAL）；Neon 只作 P7 遠端同步，不是第二個本機寫入權威。
- 不是 Windows 全桌面控制（目前僅具工作區沙盒與指令白名單）。
- 不是已自動同步到 ChatGPT 的知識庫（需人工手動將 `docs/strategy/` 加入 ChatGPT Project）。

## 未來 Worker 如何載入記憶

- 根目錄本檔（`AGENTS.md`）是入口；`src/services/codeContextService.js` 已將 `AGENTS.md` 列為重要索引檔案。
- OpenCode 工作區或本地 Worker 啟動時，應跟隨本檔索引導向 `docs/strategy/`。
- **尚未**實作獨立的 Worker 啟動載入器或背景同步程式。不要假設 Worker 會自動注入長期規劃全文。

## 實作限制

除非任務明確要求：不要為了文件規格重構業務邏輯；不要無授權 commit／push；不要把 MOCK 測試當成真實 LINE／Discord／PG 驗收；**嚴禁在架構規劃階段擅自開始 P1 程式碼開發**。
