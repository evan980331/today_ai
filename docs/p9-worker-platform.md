# P9 Worker 平台：Driver、ACP、事件流與權限（2026-12-03）

> 狀態誠實原則：本文件描述已實作並以 temp DB／Node mock 測試的部分；真實外部 Agent CLI 與真人操作屬 **NOT TESTED**。

## 架構

```
Comet Web / VS Code / API
   │ 文字、音訊、核准
   ▼
TaskService → WorkerOrchestrator → ModelRouter
                    │                 └─ WorkerRegistry + DriverRegistry
                    │                        ├─ native runtime
                    │                        └─ ACP stdio（JSON-RPC 2.0 / NDJSON）
                    ▼
            TaskExecutionEngine（Task/Run/Checkpoint 權威）
                    │
        CanonicalEventStream（正規化 → seq → SQLite → SSE → replay）
                    │
            PermissionBroker ── P8 MCP PermissionManager／native allow-list
                    │
            UI 事件時間軸＋待核准卡片
```

不變量：

- Comet 仍是唯一 Orchestrator；ACP 只執行，不寫 Task／DB、不派遣其他 Worker。
- 所有工具呼叫經 Permission Broker；MCP 仍由 P8 唯一授權。
- SQLite 是唯一權威；事件流是 append-only 審計＋即時 UI，不是第二個 Task 狀態機。

## Migration 014（additive）

`src/db/migrations/014_p9_ecosystem.sql`，version 14：

| 表 | 用途 |
|---|---|
| `worker_driver_bindings` | Worker 的 native／ACP driver、command、args、envKeys、config |
| `worker_driver_health` | probe 結果（status、latency、protocol、agent） |
| `event_streams` | 每個 Task/Run 的 stream、`last_seq` |
| `canonical_events` | envelope、`UNIQUE(stream_id, seq)` |
| `permission_requests` | 待核准請求、risk、expiry；不建第二套 grant |
| `voice_provider_configs` / `voice_credentials` / `voice_sessions` | 語音設定、密文金鑰、session |
| `acp_sessions` | ACP session 審計 |
| `repo_bootstraps` / `repo_bootstrap_files` | plan、hash、rendered content、TTL |
| `project_configs` | 分層設定版本 |
| `extension_packages` | 套件 digest／簽章狀態 |

## Canonical Event Stream

Envelope：`{eventId, streamId, seq, type, taskId, runId, workerId, dispatchId, data, createdAt}`。

- 型別白名單：`run.*`、`dispatch.*`、`message.*`、`reasoning.delta`、`tool.*`、`permission.*`、`plan.updated`、`usage.updated`、`agent.*`、`log`。
- `seq` 由同一個 SQLite transaction 配置，重連用 `Last-Event-ID`／`since` 精確 replay。
- payload redaction（authorization／api key／password／secret／token／cookie）、字串上限 8,000、payload 上限 16 KiB，超出只保留 truncated preview。
- 訂閱者上限 50；單一 listener 失敗不影響 append。
- API：`GET /api/orchestrator/events?taskId=&since=`（SSE、heartbeat）、`GET /api/orchestrator/tasks/:taskId/events?since=`（JSON snapshot）。

## Worker Driver Registry

- `WorkerRegistry.register({ driver })`／`update({ driver })` 驗證並寫 binding；ACP worker 的 `runtime` 固定為 `acp`，driver 變更會 bump worker version。
- native binding 不接受 command；ACP 只允許 `stdio` driver 與 allowlist  executable（node、npx、uvx、python、claude、codex、gemini、cursor-agent、opencode）。
- `probe()` 對 native 直接回 offline 可用；ACP 啟動程序做 `initialize` handshake 後關閉，結果寫 health。
- API：`GET /api/orchestrator/drivers`、`POST /workers/:id/probe`、`GET /workers/:id/health`。

## ACP stdio adapter

- `AcpClient`：argv 陣列、`shell:false`、`windowsHide`、最小環境（只帶 `envKeys` 指定的 key）、2 MiB line 上限、request timeout、stderr bounded／redacted、只終止自己的 process tree。
- `AcpRuntime`：`initialize`（protocol 1）→ `session/new` → `session/prompt`；處理 `session/update`（message／thought chunk、tool call、plan、usage）與 `session/request_permission`；abort 送 `session/cancel`。
- 錯誤分類：timeout／crash 可重試，policy／protocol failure 不重試。
- 測試以 `test/fixtures/mock-acp-agent.js` 驗證，真實 Claude／Codex／Gemini CLI **NOT TESTED**。

## Permission Broker

`PermissionBroker.authorize()` 回傳 `{allowed, reason, requestId, pending?}`；政策拒絕不 throw。

1. MCP（有 `serverId`）→ 直接委派 P8 `PermissionManager.authorize`，保留 explicit grant 與 high-risk approval。
2. native／ACP → Worker `toolPermissions` allow-list；read 可依政策自動，write／high 建 pending。
3. `permission_requests` 只存請求；`remember` 核准才回寫 Worker `toolPermissions` 或 P8 grant。
4. TTL 到期的請求視為拒絕（fail-closed），並發 `permission.resolved`。

API：`GET /api/orchestrator/permissions?status=`、`POST /:id/approve`、`POST /:id/deny`。

## 分析 Worker

`src/services/analysis/` 提供 heuristic 寫作風險分析（句型重複、被動比例、過度連接詞等），輸出明示「訊號非證明」。外部 ML／`ai_detector` CLI 只列研究，不引入 Python 或模型執行。

## 驗證與限制

- P9 專項 42／42（events 5、drivers 5、ACP 7、permissions 6、voice／repo／extensions 13、API 6）。
- 受影響回歸 322／322；Extension 64／64；`npm run build` OK。
- 真實 ACP CLI、真人 VS Code、正式 DB migration 014 **NOT TESTED**。
