# P9 Repo Bootstrap、專案設定與 Extension 驗證

> 只寫入 Workspace 沙箱；不 clone、不執行 npm install、不改既有檔案。不做 Extension 市集或發佈 PKI。

## Repo bootstrap

`src/services/repo/`：

- `templateRegistry.js`：3 個內建模板
  - `agent-ready`：`AGENTS.md`、`.comet/config.json`、read-only CI check。
  - `node-service`：dependency-free service 與 `node:test`。
  - `vscode-extension`：最小 manifest 與 activation entry。
- `bootstrapService.js`：`plan → exact hash 核准 → apply → rollback`。

流程：

1. `POST /api/repos/bootstrap/plan`：渲染模板、逐檔 sha256、檢查既有檔案（含 symlink）為 conflict、計算 `planHash`、TTL 15 分鐘。
2. `POST /api/repos/bootstraps/:id/apply`：必須帶完全相同的 `approvalHash`；再次檢查衝突；在 workspace root 內以 temp＋rename 寫入（0600），失敗回滾本次已建立檔案。
3. `POST /api/repos/bootstraps/:id/rollback`：只刪除內容 sha256 仍與 plan 相符的檔案；使用者修改過的檔案列為 skipped。

限制：路徑必須是安全相對路徑、最多 50 檔／512 KiB；plan 只能使用一次；不同 owner 看不到彼此的 plan。

## 分層專案設定

`ProjectConfigService`：

```
builtin defaults
  < persisted owner/workspace version（project_configs）
  < repository `.comet/config.json`
```

- `GET /api/repos/config?workspaceId=`：回傳 effective config 與各層來源。
- `POST /api/repos/config`：驗證後建立新版本（version 遞增）。
- `GET /api/repos/config/versions`、`POST /api/repos/config/activate`：可回滾版本。
- `POST /api/repos/config/migrate`：讀取 `comet.config.json`／`.comet.json` 並回傳建議，**不寫檔**。
- 任何 key 名稱含 secret／token／password／api key／credential／authorization 一律拒絕；檔案上限 100 KiB。

## Extension 相容性與套件驗證

`src/services/extensions/`：

| Extension | Core API | Schema | 狀態 |
|---|---|---|---|
| 0.7.x | 1.0 | 14 | current（voice／workers／permissions／events／repo） |
| 0.6.x | 1.0 | 13 | deprecated |
| 0.5.x | 1.0 | 12 | unsupported |

- `GET /api/extensions/compatibility?version=&coreApi=`：明確回傳 compatible／reason，不相容不靜默降級。
- `POST /api/extensions/verify-package`：sha256 digest ＋ optional detached Ed25519 signature／public key。
  - 未配置公鑰 → `unsigned`，**不是** verified。
  - 公鑰格式錯誤 → `untrusted`；簽章不符 → `invalid`。
- 不含市集、發佈者 PKI、自動下載或安裝。

## 測試

- plan hash 不符拒絕、衝突不覆寫、rollback 保留使用者修改、TTL 過期、owner 隔離。
- 設定分層、版本啟用、secret key 拒絕。
- 相容矩陣、unsigned 不 trusted、Ed25519 有效／竄改／壞公鑰。
