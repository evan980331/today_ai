# 策略文件 — P8 MCP & Integration Platform

> 本文件是 P8 的**實作後架構與決策摘要**。操作步驟見 [`../mcp-operations.md`](../mcp-operations.md)；實作細節與限制見 [`../p8-mcp-platform.md`](../p8-mcp-platform.md)。

## 為何在 P8 做 MCP 平台

P4 已有 Worker 工具權限與核准閘門，P7 已有可追蹤的備份／同步。真正阻礙跨 Repo 使用的是：每個 Connector 各自讀設定、憑證只靠 process env、沒有安裝計畫／版本／rollback／健康與工具風險治理。

P8 的定位不是「更多 Connector」，而是**一個可審核的整合控制平面**：

- 單一 registry，Project／Workspace scope，owner 由 session 決定。
- 安裝是一個有 hash、有 TTL、可拒絕的計畫，不是直接執行 repo 指令。
- 憑證只進 Core secret store；工具永遠 explicit grant；高風險另需核准。
- 更新先啟動 candidate，失敗回舊版；移除不影響既有 Task。

## 六層架構對應

| 層 | P8 元件 |
|---|---|
| Interface | `/api/mcp/*`、VS Code「整合」分頁、setup assistant |
| Orchestration | `InstallerService`（analyze／plan／update）、`LifecycleService`（狀態機） |
| Intelligence | `ManifestAnalyzer` 靜態分析、`setupAssistant` 規則式建議（不呼叫模型） |
| Execution | `McpRuntime`、stdio／streamable HTTP transport、`McpToolCatalog` |
| Memory | SQLite P8 表；無跨 server 私有記憶 |
| Persistence | `mcp_*` repositories；audit 保留、credential 密文 |

## 關鍵決策

1. **SQLite 唯一權威**：server、version、credential、tool、permission、audit、health、plan、event 全部落地 SQLite；runtime transport 只在記憶體。
2. **MCP opt-in**：install 不啟動；Core 重啟不自動啟動；`P8_MCP_HEALTH_ENABLED` 只控制背景 ping。
3. **Credential envelope**：AES-256-GCM；master key 來自 env 或 0600 key file；DB 只存密文與 fingerprint。這不是 OS keychain，文件中明確標示。
4. **Plan approval**：`sha256(sourceHash:manifestHash)`；TTL 15 分鐘；單次使用；client 不可只送 planId。
5. **版本化更新**：install 建立 version 1；update 先建 candidate、啟動成功才 activate；失敗保留 active 舊版並 best-effort 重啟。
6. **工具命名與註冊**：`mcp.<server suffix>.<sanitized tool>`；以 adapter 註冊到既有 ToolRegistry；stop／update／uninstall／shutdown 移除，native tools 不變。
7. **權限不繼承 wildcard**：MCP grant 是獨立表；`toolPermissions:['*']` 只涵蓋 native tools。這是 P8 最重要的安全不變量。
8. **Audit 不含敏感內容**：只記 owner／server／tool／worker／decision／reason／risk／approval／status／latency／error code；uninstall 後保留。
9. **Installer 不執行 repo 指令**：只讀 manifest 與 bounded README；不使用 `npm install`、不 clone。stdio 啟動命令由 manifest 宣告，first-run 下載在 plan 中以警告呈現並由使用者核准。

## 與 P1–P7 的關係

- 不改 P1 schema／Task 狀態機；migration 013 只新增表。
- 沿用 P1.5 UoW 與 repository 模式。
- 沿用 P2 `defineTool`／approval 與 ToolRegistry；只新增 `unregister` 與 `workerId` context。
- 沿用 P4 Worker／Model Router；不改變 wildcard 對 native tools 的意義。
- 沿用 P7 狀態／稽核與備份；P8 表納入後續備份完整性。
- 不修改 `.env`，不把 secret 寫入 repo。

## 驗收與未完成

已以 temp DB、mock MCP stdio／HTTP server、fake OAuth token server 驗證：migration additive、plan hash、owner isolation、加密／輪替、transport timeout／crash／oversized、install／start／stop／update／rollback／disable／uninstall／recovery、explicit grant／高風險核准／audit、API 與 Extension。

**NOT TESTED**：真實 Notion／GitHub OAuth、外部 MCP server、跨機器、真人 VS Code 登入與點擊。不得以 mock 結果宣稱這些已驗收。

## 後續（P9–P11）

- P9：把 P8 manifest／install 流程做成 Repo bootstrap 與 Extension 生態，補版本相容矩陣與簽章。
- P10：Computer Use 只能作為受 P8 權限／核准治理的 tool，不是模型來源。
- P11：Autonomous Agent 必須沿用 P8 的 explicit grant、audit 與 rollback，不得自行擴權。
