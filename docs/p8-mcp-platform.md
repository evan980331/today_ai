# P8 — MCP & Integration Platform

> 狀態：**Core／API／Extension／測試／文件已實作並以 temp DB／mock MCP 驗證。**
> 真實 Notion／GitHub OAuth、外部 MCP server、跨機器與真人 VS Code 點擊 **NOT TESTED**。
> SQLite 仍是唯一權威；P8 是 additive，未重寫 P1–P7。

## 目標與邊界

P8 把「每個 Repo 手動補 MCP 設定、憑證與工具權限」變成可重複、可審核的流程：Registry、Installer、Credential、工具權限、生命週期／健康、API 與 VS Code「整合」分頁。

- MCP 永遠 opt-in；Core 重啟不會自動啟動任何外部 server。
- 外部 server 以目前 OS 使用者權限執行，**不是 sandbox**；install plan 必須先顯示命令、URL host、依賴、風險與未釘版本警告。
- 不 clone 遠端 repo、不執行 `npm install`；只讀 workspace 內的 manifest 與 bounded README。
- 不把 credential 寫入 repo、DB 明文、log 或 Extension webview state。

## Schema（migration 013）

`src/db/migrations/013_p8_mcp.sql` 只新增資料表，不改既有表：

| 資料表 | 用途 |
|---|---|
| `mcp_servers` | server 定義、scope、狀態、active config、風險、健康摘要 |
| `mcp_server_versions` | 每次 install／update／failed candidate 的不可變 config 快照 |
| `mcp_credentials` | AES-256-GCM 密文、fingerprint、kind、scopes、到期時間 |
| `mcp_tools` | `tools/list` 正規化結果、`mcp.<suffix>.<tool>`、risk、schema hash、enabled |
| `mcp_permissions` | Worker × server × tool 的 explicit grant、maxRisk |
| `mcp_tool_audit` | allow／deny 稽核；不含參數、結果或 secret；uninstall 後保留 |
| `mcp_health_checks` | ping 延遲、狀態、error code |
| `mcp_install_plans` | analyze 產生的計畫、hash、TTL、狀態 |
| `mcp_lifecycle_events` | start／stop／update／rollback／uninstall／recover 事件 |

Scope 為 `owner`／`project`／`workspace`，以 `scope_key` 隔離；owner 一律由 session 注入，client 傳 `ownerId` 會被拒絕。Workspace scope 會驗證 workspace ownership。

## Registry 與 Installer

`RegistryService` 提供 owner-scoped list／view／status／tools／audit／health／permissions；server 公開視圖不含 credential 值。

`ManifestAnalyzer` 支援：

- `comet.integrations.json`（正規格式）
- `.mcp.json`（既有 MCP 設定轉換，不執行）
- 手動 manifest

靜態分析會拒絕 literal secret、shell 包裝、路徑 traversal、私網／非 loopback HTTP URL；對未釘版本、first-run 下載、網路目的地與高風險命令產生警告。README 只產生「建議」，永不自動執行。

流程：

1. `analyze` 讀 manifest／workspace，產生一或多個 install plan。
2. Plan 有 `sourceHash`、`manifestHash`、`approvalHash`、15 分鐘 TTL；TTL 過期或已使用即拒絕。
3. `install` 必須帶 `approve:true` 與**完全相同**的 `approvalHash`；單次使用。
4. 安裝只建立 registry／version，不啟動外部程式；`start` 是另一個明確動作。
5. Update 先以 candidate config 啟動成功，才 supersede 舊版；失敗會嘗試回舊版並記 `rolled_back`。

## Credential

- 主金鑰優先 `MCP_SECRET_KEY`（64 hex 或 32-byte base64），否則 `data/mcp-secrets.key`（0600，已 gitignore）。
- DB 只存 `v1:iv:tag:ciphertext` 與 SHA-256 前 16 碼 fingerprint。
- API 只回 key／kind／fingerprint／scopes／expiresAt；沒有讀回 secret 的端點。
- `CredentialManager` 只在啟動 server 時解密，注入最小 env／HTTP headers。
- OAuth2：authorization code + PKCE + state；state 綁 owner、單次使用、10 分鐘 TTL；token bundle 加密儲存。Callback 走既有登入 session。
- 沒有真實 OAuth provider 憑證，因此 authorization／refresh 的真實流程 **NOT TESTED**；mock token server 僅驗證 state、交換與加密路徑。

## Transport 與工具

`StdioTransport`：

- `spawn` 陣列參數、`shell:false`、`windowsHide:true`。
- 不繼承完整 parent env；只傳安全 OS 鍵與 manifest 明確注入的 credential。
- 2 MiB line 上限、bounded stderr（redact）、per-request timeout、只殺自己的 process tree（Windows `taskkill /T /F`）。
- `build-check` 只新增此檔到 spawn allow-list。

`StreamableHttpTransport`：`fetch`、JSON／SSE、`Mcp-Session-Id`；只允許 `https` 或 loopback `http`。

Server 啟動後 `initialize` → `tools/list`（最多 20 頁 pagination），寫入 `mcp_tools` 並以 adapter 動態註冊到既有 ToolRegistry，名稱 `mcp.<server suffix>.<tool>`（≤64）。Stop／update／uninstall／shutdown 會 `unregister`；native tools 不受影響。

MCP 輸出視為不可信資料，限制 1 MiB，只回傳資料，不變成指令。

## 權限與稽核

- 風險：`read`／`write`／`high`。`readOnlyHint` 可降為 read；destructive／open-world／delete／send／execute 等升為 high。
- **MCP 工具永遠需要 explicit grant**；Worker `toolPermissions:['*']` 只涵蓋 native tools，不授權任何 MCP 工具。
- `high` 風險另需 execution context 的 `approval.status === 'approved'`。
- 每次 allow／deny 寫 `mcp_tool_audit`；不含 tool 參數、結果內容或 secret。
- 未授權呼叫回 403（`MCP_PERMISSION_REQUIRED`／`MCP_RISK_NOT_GRANTED`／`MCP_APPROVAL_REQUIRED`）。

## Lifecycle 與 Health

狀態：`installed`／`stopped`／`starting`／`running`／`updating`／`disabled`／`error`／`uninstalling`。

- `install → start → stop → update → rollback → disable → enable → uninstall` 都有 owner 邊界與 lifecycle event。
- `disable` 會停止 runtime、unregister tools 並停用 `mcp_tools`；`enable` 只恢復為 stopped，仍需明確 `start`。
- `uninstall` 需 `confirm:"UNINSTALL"`；刪除 server／versions／tools／credentials／permissions，保留 audit。
- 啟動時 `recoverInterrupted()` 把 `starting`／`updating`／`uninstalling` 收斂為 `error` 並停用工具，**不自動啟動**。
- Health 用 `ping`（5 秒上限），記錄 latency／error；連續失敗標 `degraded`／`unhealthy`。背景檢查只針對本 process 已 running 的 server，`P8_MCP_HEALTH_ENABLED=true` 才啟用。

## API

Mount 在 `/api/mcp`，全部需登入且 owner-scoped。主要端點：

- `GET /status`、`GET /servers`、`GET /servers/:id`、`GET /servers/:id/tools|health|lifecycle`
- `POST /discover`、`POST /analyze`、`GET /plans/:id`、`POST /plans/:id/install`
- `POST /servers/:id/update/analyze`、`POST /plans/:id/update`
- `POST /servers/:id/start|stop|restart|enable|disable|health|rollback`
- `DELETE /servers/:id`（需 `confirm:"UNINSTALL"`）
- `GET|POST /servers/:id/credentials`、`POST .../:credentialId/rotate`、`DELETE .../:credentialId`
- `POST /servers/:id/oauth/start`、`GET /oauth/callback`
- `GET|POST /permissions`、`DELETE /permissions/:id`
- `POST /tools/:toolId/call`（需 `workerId`；MCP grant 另行檢查）
- `GET /audit`、`POST /assistant`

500 回應不包含 command、path 或 secret；client 傳 owner 欄位回 400。

## Extension 0.6.0

新增「整合」分頁：

- server 清單：transport／scope／版本／工具數／健康、start／stop／health／disable／enable／update／rollback／uninstall。
- 掃描 Workspace manifest，顯示 install plan 命令、警告與 README 建議，需 modal 確認後才送 exact hash。
- 憑證只顯示 fingerprint；輸入走 VS Code `showInputBox({password:true})` 直接送 Core，不進 webview state。
- Worker tool grant（明確選 Worker 與 tool）、撤銷、近期 audit。
- 自然語言 setup assistant：只提供建議，不自動執行。

## 已知限制

- 真實 Notion／GitHub OAuth、外部 MCP server、跨機器同步與真人 VS Code 點擊 **NOT TESTED**。
- 不是 OS keychain；同 OS 使用者可讀 key file。外部 MCP server 不是 sandbox。
- 未做完整 MCP schema 驗證、resource／prompt 能力、sampling、notifications 的業務處理；只處理 initialize／tools。
- Stdio server 的 first-run 下載仍可能執行外部程式，必須在 plan 顯示並由使用者核准。
- 背景 health 不會自動重啟 server。
