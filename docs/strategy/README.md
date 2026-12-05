# Today AI 架構策略文件索引 (Strategy Index)

本目錄保存 Today AI 專案之正式架構規格、長期 Roadmap、資料模型與架構決策紀錄。所有 Agent 與開發者必須以本索引為起點，遵循以下建議順序閱讀：

---

## 閱讀順序與文件導引

| 順序 | 文件 | 核心內容與定位 |
|:---:|------|--------------|
| **1** | [architecture-v2.md](./architecture-v2.md) | **系統頂層規格**：六層架構（Interface, Orchestration, Intelligence, Memory, Execution, Persistence）、核心哲學、模組責任與標準介面契約。 |
| **2** | [data-architecture.md](./data-architecture.md) | **資料架構規格**：SQLite WAL 本地優先模型、Neon 遠端備份拓撲、完整 ER Diagram、主要資料表 Schema、並行衝突與 CAS 鎖設計。 |
| **3** | [worker-execution-architecture.md](./worker-execution-architecture.md) | **執行與排程規格**：Task 與 Session 嚴格分離、狀態機轉移、端到端實戰案例（admission-ai 爬蟲修復）、9 大極端異常防護、跨 Worker Handoff 規範。 |
| **4** | [memory-context-architecture.md](./memory-context-architecture.md) | **記憶與 Context 規格**：Project-Centric 四層記憶、來源追蹤（Provenance）、三態驗證、Token 預算管理器、六階降級協議、Context Snapshot 快照。 |
| **5** | [roadmap.md](./roadmap.md) | **正式 Roadmap (P0～P12)**：P0–P8 已實作（P8 真實外部 OAuth／MCP 尚未驗收）；P9 Repo／Extension 生態、P10 Computer Use（本機實機驗收）、P11 Cloud App Usage Monitoring（尚無真實用量）、P12 Autonomous Agent；含各階段目標、前置條件與 DoD。 |
| **6** | [decision-log.md](./decision-log.md) | **架構決策紀錄 (ADR)**：包含 2026-10-31 早期決策與 2026-11-01 Architecture v2 正式決策之原因、影響與約束。 |
| **7** | [p6-knowledge-base.md](./p6-knowledge-base.md) | **P6 Knowledge Base**：知識／記憶／執行狀態分層、七張表的資料模型、解析與 chunking、全文／Hybrid 檢索、Task Context 注入、安全邊界、已完成／未完成與限制。 |
| **8** | [p7-sync-backup.md](./p7-sync-backup.md) | **P7 Neon Sync／Backup**：SQLite 唯一權威、outbox 狀態與重試、Neon entity 鏡像、衝突政策、備份版本與還原驗證、API／Extension、限制。 |
| **8.5** | [p8-mcp-platform.md](./p8-mcp-platform.md) | **P8 MCP & Integration Platform**：Registry／Installer／Credential／Transport／權限／生命週期／Extension 整合分頁；安全不變量與 NOT TESTED 範圍。 |
| **9** | [p5-5-discord-commands.md](./p5-5-discord-commands.md) | **P5.5 規劃**：Discord Slash Command、3 秒 defer／follow-up ACK、權限矩陣、Task 控制、測試矩陣與分批實作。 |
| **附錄** | [today-ai-long-term-plan.md](./today-ai-long-term-plan.md) | **歷史願景與外部研究全貌**：包含外部專案（Graphify、CUA、Open Interpreter 等）初步調研與歷史記錄。 |

---

## 重要入口關聯
- 倉庫根目錄 Agent 指引：[`AGENTS.md`](../../AGENTS.md)
- P6 API／Schema／操作：[`docs/knowledge-base.md`](../knowledge-base.md)
- P7 同步／備份 API 與 Schema：[`docs/p7-sync-backup.md`](../p7-sync-backup.md)
- P7 災難復原 runbook：[`docs/disaster-recovery.md`](../disaster-recovery.md)
- 當前衝刺實作紀錄：[`PLAN.md`](../../PLAN.md)
- 測試與狀態報告：[`STATUS_REPORT.md`](../../STATUS_REPORT.md)

## P5 收尾與自主工作能力（2026-11-30）

| 文件 | 內容 |
|---|---|
| [`p5-5-discord-commands.md`](p5-5-discord-commands.md) | Slash Command、3 秒 ACK、權限矩陣（已實作，Mock 驗收） |
| [`p5-7-vscode-integration.md`](p5-7-vscode-integration.md) | P5.7 VS Code Extension（命令／TreeView 版；由 P5.9 取代） |
| [`p5-9-vscode-ux.md`](p5-9-vscode-ux.md) | P5.9–P5.14 Stella IDE Experience（Chat／Workspace／Task／Review／Artifact／VSIX 0.2.0） |
| [`p5-18-ux-worker-selection.md`](p5-18-ux-worker-selection.md) | P5.18 UX Refinement & Worker Selection（草稿對話／Auto 派遣／指定 Worker 驗證／Tasks 八階段／字體／VSIX 0.3.0） |
| [`p5-8-provider-architecture.md`](p5-8-provider-architecture.md) | Provider Interface、能力／逾時／重試／context／成本與後續階段界線 |
| [`p5-8-provider-computer-use-research.md`](p5-8-provider-computer-use-research.md) | Provider 比較與 Computer Use 條款／可行性研究（文中 P8 現為 P10） |
| [`p7-sync-backup.md`](p7-sync-backup.md) | P7 SQLite→Neon 同步、衝突、備份／還原與 API（2026-12-02 完成；真實 Neon NOT TESTED） |
| [`../PLAN.md`](../../PLAN.md) §19 | P5.4.4～P5.8 實作與驗收紀錄 |
| [`../PLAN.md`](../../PLAN.md) §9 | P4～P5.18 實作入口與驗收摘要（P5.9～P5.14 細節見 `p5-9-vscode-ux.md`） |
| [`../STATUS_REPORT.md`](../../STATUS_REPORT.md) | 測試、DB、Gateway 與 NOT TESTED 明細 |
