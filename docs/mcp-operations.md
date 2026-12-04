# MCP 操作手冊（P8）

本手冊說明如何用 Core API 與 VS Code「整合」分頁管理 MCP server。所有操作都需要已登入的 session；owner 由 session 決定。

## 1. 準備 manifest

Workspace 根目錄放 `comet.integrations.json`：

```json
{
  "version": 1,
  "servers": [
    {
      "name": "Notion",
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@notionhq/notion-mcp-server@1.0.0"],
      "env": { "NOTION_TOKEN": "${credential:NOTION_TOKEN}" },
      "credentials": [
        { "key": "NOTION_TOKEN", "kind": "api_key", "required": true }
      ],
      "capabilities": ["read", "write"]
    }
  ]
}
```

也支援既有 `.mcp.json`。不要放 literal token；用 `${credential:KEY}`，憑證由 Core 加密保存。

## 2. 掃描與核准

VS Code：開「整合」→「掃描 Workspace」→ 檢查計畫中的命令、URL、警告 →「核准並安裝」。

API：

```bash
# 掃描目前 workspace（body 的 workspaceId 由 Extension 提供）
curl -s -b cookie.txt -H 'content-type: application/json' \
  -X POST http://127.0.0.1:3000/api/mcp/analyze \
  -d '{"workspaceId":"ws_...","scope":{"scopeType":"workspace"}}'

# 用回傳的 planId + approvalHash 安裝；start:true 才會啟動
curl -s -b cookie.txt -H 'content-type: application/json' \
  -X POST http://127.0.0.1:3000/api/mcp/plans/mcpp_.../install \
  -d '{"approve":true,"approvalHash":"<64 hex>","start":true}'
```

`approvalHash` 必須與檢視過的計畫完全一致；計畫 15 分鐘過期且只能使用一次。若缺少憑證，安裝會成功但啟動回 `requiresCredentials`。

## 3. 設定憑證

Extension：server「詳細」→「設定憑證」→ 選擇 key → 密碼輸入框。值只送到本機 Core。

API：

```bash
curl -s -b cookie.txt -H 'content-type: application/json' \
  -X POST http://127.0.0.1:3000/api/mcp/servers/mcps_.../credentials \
  -d '{"key":"NOTION_TOKEN","kind":"api_key","value":"..."}'
```

回應只有 fingerprint；沒有讀回 secret 的端點。輪替用 `POST .../credentials/:credentialId/rotate`，刪除用 `DELETE`。

OAuth：`POST /api/mcp/servers/:id/oauth/start` 回 `authorizationUrl`；在瀏覽器完成後 callback 走目前 session。沒有 provider 憑證時不要假裝成功。

## 4. 啟動與健康

```bash
POST /api/mcp/servers/:id/start
POST /api/mcp/servers/:id/stop
POST /api/mcp/servers/:id/restart
POST /api/mcp/servers/:id/health
```

只有 `running` 且本 process 持有 transport 的 server 能健康檢查。Stop 會終止該 server 的 process tree 並移除動態工具；不影響既有 Task。

Core 重啟後，原本 `starting`／`updating`／`uninstalling` 會變 `error`，工具停用，**不會自動啟動**；請人工確認後再 start。

## 5. 工具授權

MCP 工具預設拒絕。Worker 的 `toolPermissions:['*']` 不代表 MCP 授權。

1. 先 `start`，工具出現在「工具」清單。
2. Extension「授權工具給 Worker」選 Worker 與 tool；或 `POST /api/mcp/permissions`：

```json
{ "workerId": "worker_...", "serverId": "mcps_...", "toolName": "echo", "maxRisk": "read" }
```

3. 高風險工具（`high`）除 grant 外，呼叫端必須帶 `approval.status:"approved"`。
4. 呼叫：`POST /api/mcp/tools/:toolId/call`，body 需 `workerId` 與 `args`。

被拒絕與成功都會寫 audit；audit 不含參數或結果。

## 6. 更新與 rollback

1. 修改 workspace manifest。
2. `POST /api/mcp/servers/:id/update/analyze`（body 可帶 `workspaceId`）。
3. 檢視回傳 plan，`POST /api/mcp/plans/:planId/update`，body `{approve:true, approvalHash}`。
4. 更新會先啟動 candidate；成功才啟用新版本。失敗回舊版並回 `MCP_UPDATE_ROLLED_BACK`；若舊版也起不來則 `MCP_UPDATE_FAILED`。
5. Rollback：`POST /servers/:id/rollback`，body `{version, approve:true}`。

## 7. 停用與移除

- Disable：停止並停用工具，保留設定；Enable 只恢復為 stopped，仍需 start。
- Uninstall：`DELETE /api/mcp/servers/:id`，body `{"confirm":"UNINSTALL"}`。會刪除憑證、工具與授權，**保留 audit**；不影響既有 Task。

## 8. 疑難排解

| 現象 | 處理 |
|---|---|
| `MCP_CREDENTIALS_REQUIRED` | 先設定缺少的 credential key，再 start。 |
| `MCP_PLAN_HASH_MISMATCH` | manifest 已變更；重新 analyze，不要手動改 hash。 |
| `MCP_PERMISSION_REQUIRED` | 對該 Worker／server／tool 建立 explicit grant。 |
| `MCP_APPROVAL_REQUIRED` | 高風險工具需要人工核准的 execution context。 |
| `MCP_NOT_RUNNING` | 先 start；Core 重啟後不會自動啟動。 |
| `MCP_TIMEOUT` | server 無回應；檢查 stderr（已 redact）與命令。 |
| `MCP_RESULT_TOO_LARGE` | 工具輸出超過 1 MiB；不要用 MCP 回傳大型檔案。 |

## 9. 安全提醒

- 外部 server 以目前使用者權限執行，**不是 sandbox**。
- `npx -y` 可能首次下載並執行程式；install plan 會顯示未釘版本警告。
- 不要把 secret 放進 manifest、log、issue 或 chat。
- 金鑰檔 `data/mcp-secrets.key` 不可提交；遺失金鑰會使既有密文無法解密，需重新輸入憑證。
