# P10 — Computer Use Platform

> 狀態：Core／API／Extension 已完成並以 fake driver 測試；真實 Playwright 瀏覽器與 Windows 桌面輸入 **NOT TESTED**（見文末）。
> 版本：migration `015_p10_computer_use.sql`（version 15，additive）、Extension `0.8.0`。

## 1. 範圍

P10 讓 Comet 能在「可插拔 Driver」上執行受控的電腦操作：

- **Browser Driver**：Playwright adapter（選用、lazy）＋ deterministic fake。
- **Desktop Driver**：Windows adapter（PowerShell，預設關閉）＋ deterministic fake。
- **Planner**：把 Worker／Orchestrator 提供的**結構化** plan 編譯成嚴格 action 序列；不呼叫 LLM。
- **Session 與執行控制**：Pause／Resume／Cancel、Checkpoint、Crash Recovery、有限步數、Kill Switch。
- **權限**：完全沿用 P8／P9（`PermissionBroker` → Worker allow-list／MCP grant），不新增授權通道。
- **事件**：沿用 P9 Canonical Event Stream，新增 `computer.*` 事件型別。
- **Artifact**：截圖／下載／上傳只存受控目錄與資料庫中繼資料，事件只記引用。

**不是**：第二套 Task 狀態機、第二套權限系統、繞過 CAPTCHA／MFA 的工具、任意程式執行或網頁 JS 注入。

## 2. 架構

```
Worker / Orchestrator
        │  (structured plan: { driver, scope, steps[] })
        ▼
ComputerSessionService ──► Planner (strict schema, max steps)
        │                        │
        │                        ▼
        │                 actionSchema (risk / target / fingerprint)
        ▼
ComputerPermissionGuard ──► P9 PermissionBroker ──► Worker allow-list / P8 MCP
        │                        │
        │  allow / pending / deny│  (approval bound to sha256 fingerprint)
        ▼                        ▼
ComputerDriverRegistry ──► browser (playwright | fake)
        │                 └─► desktop (windows | fake)
        ▼
ArtifactStore (workspace-controlled dir)  +  CanonicalEventStream (computer.*)
        │
        ▼
SQLite: computer_sessions / computer_actions / computer_checkpoints /
        computer_artifacts / computer_kill_switches
```

檔案：

| 檔案 | 職責 |
|---|---|
| `src/services/computer/actionSchema.js` | Action 白名單、欄位上限、URL 驗證、risk 分類、domain allow-list、fingerprint |
| `src/services/computer/planner.js` | 結構化 plan → 嚴格 action 清單（步數上限） |
| `src/services/computer/driverRegistry.js` | Driver 註冊／查詢／health；每個 session 取得獨立實例 |
| `src/services/computer/drivers/*` | fake browser／desktop、Playwright、Windows PowerShell adapter |
| `src/services/computer/permissionGuard.js` | 政策 + `PermissionBroker` 委派、approval 驗證 |
| `src/services/computer/sessionService.js` | 生命週期、執行迴圈、retry／timeout、checkpoint、recovery |
| `src/services/computer/killSwitch.js` | 全域（環境變數）與 per-owner kill switch |
| `src/services/computer/artifactStore.js` | 路徑／symlink／大小／類型守衛 |
| `src/services/computer/computerUseRuntime.js` | `computer_use` runtime adapter（`RuntimeRegistry`） |
| `src/routes/computer.js` | `/api/computer/*` |
| `scripts/computer-use-win.ps1` | Windows adapter 的 PowerShell 端 |

## 3. Driver Interface

```js
{
  name: 'fake_browser',         // ^[a-z][a-z0-9_]{1,63}$
  kind: 'browser' | 'desktop',
  capabilities: { navigate: true, click: true, ... },
  async probe() -> { available, version, reason, driver },
  status() -> { url, tabs, focused, cursor, ... },   // 唯讀狀態
  async execute(action) -> {
    ok: boolean,
    code: string|null,          // COMPUTER_TIMEOUT / COMPUTER_STATE_LOST / ...
    retryable: boolean,
    state: object|null,         // 供 expectation 與 checkpoint 使用
    data?: { artifact: { buffer, filename, contentType } }
  },
  async close(),
  fork?() -> driver             // 有新 session 時建立獨立實例
}
```

- Driver **不**做權限判斷、不寫 DB、不決定 risk。
- 內建 fake driver 名稱保留，重複註冊會被拒絕（`COMPUTER_DRIVER_DUPLICATE`）。
- Registry 的 `instanceFor(name)` 讓每個 session 取得獨立 driver，避免共享瀏覽器／視窗控制代碼。

### Playwright adapter（選用）

- `require('playwright')` 只在 `probe()`／`init()` 時 lazy 載入；未安裝時 health 回 `playwright_not_installed`，**不自動下載瀏覽器**。
- 手動安裝（僅在需要真實瀏覽器時）：

  ```bash
  npm i -D playwright
  npx playwright install chromium
  ```

- 定位策略：`selector` → `role`＋`name` → `text`；timeout／download／tab 操作皆走 Playwright API。
- 2026-12-05 以 `playwright@1.65.2`＋`chromium-1255` 實跑（`--no-save` 安裝，未進 `package.json`）：
  navigation／locator（selector、role、text）／click／type／select／scroll／screenshot／
  tabs（open／switch／close）／download／upload 全部通過；driver `browser.read` 可讀回頁面文字。
- Download 只寫入 per-session `downloads` 目錄，upload 只接受 allow-list 內且存在的檔案；
  路徑逃逸與不存在檔案被拒。
- Timeout、retry、browser crash（`crashed` 標記，之後動作 fail-closed）、session cleanup 皆實測；
  關閉 session 後 Chromium 子程序不殘留（以程序樹比對驗證）。

### Windows Desktop adapter（預設關閉）

- 需要同時滿足 `allowRealInput: true` 與 `consentToken`（≥8 字元）；否則 `execute()` 直接回 `COMPUTER_REAL_INPUT_DISABLED`，**不啟動任何程序**。
- 非 Windows 平台 probe 回 `unsupported_platform`。
- PowerShell 以 `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File scripts/computer-use-win.ps1` 執行，stdin 傳 JSON、stdout 收 JSON。
- 能力分層：UIA（`uia_tree`／`uia_find`／`uia_invoke`／`uia_set_value`）與實際輸入
  （`mouse_move`／`click`／`drag`／`type`／`key`／`scroll`）是不同 action；兩者都經同一
  Permission Broker 與 Kill Switch。
- UIA 定位優先使用 AutomationId／Name／ControlType／ClassName；legacy provider 只回
  `Pane` 時仍可以 `className`（`EDIT`／`BUTTON`）定位，寫入走 `WM_SETTEXT`、按鈕走
  `BM_CLICK`（訊息送往元素自己的 hwnd，不會落到其他視窗）。
- 焦點保護：每個輸入 action 先 `SetForegroundWindow` 並驗證前景視窗標題，`windowTitle`
  為必填；焦點不符回 `COMPUTER_FOCUS_MISMATCH`，不送輸入。
- 程序以 per-monitor DPI aware 啟動（`SetProcessDpiAwarenessContext`），避免 UIA 物理像素
  與 `SetCursorPos` 虛擬像素不一致而點錯位置。
- 只列舉目前 session 的視窗；不跨 session、不提高權限；每次呼叫都是獨立、短生命週期子程序。
- 2026-12-05 實機驗收（本機測試視窗，`scripts/p10-win-live-check.js`）：window enumeration、
  focus、UIA find、set value、invoke、真實滑鼠 click、真實 key、真實 type、read-back、
  screenshot、focus guard **12／12 通過**。

## 4. Action Schema

| Action | kind | 預設 risk | 必要欄位 |
|---|---|---|---|
| `browser.navigate` | browser | read | `url`（http/https、不得含帳密） |
| `browser.click` | browser | write | `selector`／`role`＋`name`／`text` 之一 |
| `browser.type` | browser | write | `text`；`selector` 或 role/name |
| `browser.select` | browser | write | `selector`, `value` |
| `browser.scroll` | browser | read | `deltaX`／`deltaY`／`selector` |
| `browser.wait` | browser | read | `ms`（≤30s）或 `selector` |
| `browser.key` | browser | write | `key` |
| `browser.screenshot` | browser | read | — |
| `browser.download` | browser | **high** | `selector`／`url`；session 必須設定 `downloadDir` |
| `browser.upload` | browser | **high** | `selector`, `path`（必須在 `uploadDirs` 內） |
| `browser.tab.open` / `close` / `switch` | browser | write／read | `url`／`index` |
| `desktop.focus_window` | desktop | write | `title` |
| `desktop.screenshot` | desktop | read | — |
| `desktop.move` / `click` / `drag` | desktop | write | 座標 |
| `desktop.type` / `key` / `scroll` | desktop | write | `text`／`key`／`delta` |

共同規則：

- 未知 action 或未知欄位一律拒絕（`COMPUTER_ACTION_UNKNOWN` / `COMPUTER_ACTION_FIELD_UNKNOWN`）。
- 字串長度、座標範圍、`timeoutMs`（100–60000）、`retries`（0–2）皆有上限。
- **Risk 升級**：target／text／selector／title／url 命中 `pay|purchase|checkout|transfer|delete|publish|deploy|send|submit|login|password|token|credit card|captcha|mfa...` → `high`。
  - 因此「點 Submit」「輸入 password」「下載檔案」都需要另一個明確核准。
- `expect` 支援 `{ urlIncludes, titleIncludes, focusedIncludes }`，driver 回傳後驗證；不符即 `COMPUTER_EXPECTATION_FAILED`。

## 5. 權限模型

1. `ComputerPermissionGuard` 先檢查：
   - Kill Switch（環境變數或 per-owner）；
   - Browser URL 的 domain allow-list（預設拒絕；`*.example.com` 支援子網域）；
   - `browser.upload` 路徑必須在 `uploadDirs`；`browser.download` 需要 `downloadDir`。
2. 通過後呼叫 `PermissionBroker.authorize`：
   - `toolName: 'computer_use'`，`riskLevel` 為 read／write／high；
   - Worker 的 `toolPermissions` 必須包含 `computer_use`；
   - read 且 Worker 未要求核准 → 自動允許；write／high → 建立 pending request。
3. Pending 時：
   - action 標記 `awaiting_approval`，session 進入 `awaiting_approval`；
   - `approval_fingerprint = sha256(driver | type | target | args | scope)`；
   - 核准後 `consumed_at` 以 SQL CAS 設定，**單次使用**；
   - fingerprint 不符 → `COMPUTER_APPROVAL_MISMATCH`；已過期 → `COMPUTER_APPROVAL_EXPIRED`；重播 → `COMPUTER_APPROVAL_REPLAYED`。
4. 任何拒絕都 fail-closed：不執行、不重試、session `failed`。

> 核准綁定的是「精確操作」而不是工具名稱：只要 action／target／args／scope 任一改變，就必須重新核准。remember／永久授權不會擴大 computer action 的範圍。

## 6. 事件與 Artifact

新增事件型別（沿用 P9 envelope、redaction、16 KiB payload 上限、per-stream seq、replay、subscriber 上限）：

```
computer.session.created|started|paused|resumed|completed|failed|cancelled
computer.action.requested|approved|denied|started|completed|failed
```

- 事件 payload 只放 `sessionId`、`actionId`、`seq`、`type`、`target`、`risk`、`requestId`、`durationMs`、錯誤碼。
- **截圖 bytes 不進事件**：只存 artifact 引用；payload 中的 `token`／`authorization` 等 key 會被 redaction 成 `[REDACTED]`。
- Artifact 存放於 `data/computer-artifacts`（可用 `artifactsBaseDir` 覆寫），DB 只記 `rel_path`／`sha256`／`bytes`／`content_type`／來源。
- 守衛：
  - 相對路徑、不得 `..`、不得絕對路徑或磁碟機代號；
  - 解析後的**真實父目錄**必須仍在 base 內（symlink escape → `COMPUTER_ARTIFACT_PATH_SYMLINK`）；
  - 檔名由系統產生、`wx` 開啟（不覆寫）、權限 `0600`；
  - 副檔名白名單（png/jpg/jpeg/webp/pdf/txt/json/csv）、上限 8 MiB。

## 7. Session 生命週期

```
created ──start──► running ──pause──► paused ──resume──► running
   │                 │  ▲                                    │
   │                 │  └────────── awaiting_approval ◄──────┘ (write/high action)
   │                 │                     │ approve
   │                 └────── completed / failed / cancelled ◄┘
```

- 每個 action 完成後寫 `computer_checkpoints`（`next_index`、`completed_seq`、`resumable`、driver state）。
- Driver 呼叫有硬 timeout（預設 15s，action 可覆寫 100–60000ms）；失敗依 `retryable` 重試，上限 2 次。
- Crash Recovery：
  - `resumable = true`（例如 `COMPUTER_TIMEOUT`、`COMPUTER_DRIVER_CRASHED`）→ `POST /sessions/:id/recover` 從 checkpoint 續跑；
  - `resumable = false`（`COMPUTER_STATE_LOST`）→ 拒絕，回 `COMPUTER_STATE_LOST`；
  - `completed`／`cancelled` → `COMPUTER_SESSION_TERMINAL`。
- 步數上限：`maxSteps` 預設 40、硬上限 200；超過即 `COMPUTER_PLAN_TOO_LARGE`。

## 8. API

全部需登入（沿用既有 `authMiddleware`），owner 固定為 `req.user.username`，回應格式沿用 P9 `{ error, code }`。

| Method | Path | 說明 |
|---|---|---|
| GET | `/api/computer/drivers` | driver 清單 + health（含 unavailable reason） |
| GET | `/api/computer/sessions?status=&limit=` | 自己的工作階段 |
| POST | `/api/computer/sessions` | `{ taskId, workerId, driver?, plan, scope?, runId?, start? }` |
| GET | `/api/computer/sessions/:id` | session + actions + artifacts + checkpoint + killSwitch |
| GET | `/api/computer/sessions/:id/actions` | action 時間軸 |
| POST | `/api/computer/sessions/:id/start` | 啟動（建立事件 stream） |
| POST | `/api/computer/sessions/:id/pause` | 暫停（下一個 action 前生效） |
| POST | `/api/computer/sessions/:id/resume` | 續跑 |
| POST | `/api/computer/sessions/:id/cancel` | 取消並關閉 driver |
| POST | `/api/computer/sessions/:id/recover` | checkpoint 續跑 |
| POST | `/api/computer/actions/:id/approve` | 核准**這一個** action 並續跑 |
| POST | `/api/computer/actions/:id/deny` | 拒絕並失敗 session |
| GET | `/api/computer/artifacts/:id?content=1` | 中繼資料；`content=1` 才回 base64 |
| GET / POST | `/api/computer/kill-switch` | 查詢／啟動／解除（`{ engaged: false }`） |

錯誤碼（節錄）：`COMPUTER_TASK_NOT_FOUND`、`COMPUTER_DRIVER_NOT_FOUND`、`COMPUTER_ACTION_UNKNOWN`、`COMPUTER_DOMAIN_NOT_ALLOWED`、`COMPUTER_PATH_NOT_ALLOWED`、`COMPUTER_APPROVAL_PENDING`、`COMPUTER_APPROVAL_MISMATCH`、`COMPUTER_KILL_SWITCH`、`COMPUTER_SESSION_STATE`。

## 9. 整合 Comet

- `computer_use` 已加入 `WorkerDriverRegistry.BUILTINS`，Worker 可用 `runtime: 'computer_use'` 宣告。
- `WorkerOrchestrator` 的 `RuntimeRegistry` 註冊 `createComputerUseRuntime({ db })`；派遣沿用既有 `dispatch()` 流程，**不新增 dispatcher**。
- Runtime 需要 `task.metadata.computerPlan`（或 `ctx.computerPlan`）：

  ```json
  {
    "computerPlan": {
      "driver": "fake_browser",
      "scope": { "domains": ["example.com"] },
      "steps": [
        { "type": "browser.navigate", "url": "https://example.com/" },
        { "type": "browser.screenshot" }
      ]
    }
  }
  ```

- 沒有 plan 時 runtime 回 `COMPUTER_PLAN_REQUIRED`（不會自行猜測操作）。
- Session 只記錄自己對該 Task 的進度，Task 狀態仍由 P2 execution engine 擁有；computer service 不直接開 SQLite 或寫 Task 狀態。

## 10. VS Code Extension 1.0.0

- 新增「Computer」分頁：Kill Switch、Driver 健康、工作階段清單、目前 session、待核准操作、Action 時間軸、Artifacts、安全提醒。
- 1.0.0 另新增獨立的「Usage」分頁（P11），與 Computer 分頁互不依賴。
- 核准需 modal 確認（明示「綁定精確操作、單次使用」）；Kill Switch 啟動需 modal 確認。
- 圖片 Artifact 以 `data:` URL 在 sidebar overlay 預覽；非圖片只顯示中繼資料，不會下載內容到 webview。
- webview 訊息 allowlist 新增 `computer/*`；`csess_`／`cact_`／`cart_` id 以固定格式驗證並丟棄多餘欄位（含 `ownerId`）。
- Webview 只與 Core HTTP API 溝通，從不直接控制桌面。

## 11. 設定

| 設定 | 位置 | 預設 | 說明 |
|---|---|---|---|
| `COMET_COMPUTER_KILL_SWITCH` | 環境變數 | 未設定 | `1/true/yes/on` 即全域停止，API 無法解除 |
| `artifactsBaseDir` | `createComputerServices()` | `data/computer-artifacts` | Artifact 根目錄 |
| `allowRealInput` | `WindowsDesktopDriver` | `false` | 必須為 `true` 才可能驅動真實輸入 |
| `consentToken` | `WindowsDesktopDriver` | `null` | ≥8 字元；缺少即 fail-closed |
| Playwright | `npm i -D playwright` | 未安裝 | 未安裝時 health 明示 `playwright_not_installed` |

Session `scope`：

```json
{
  "domains": ["example.com", "*.docs.example.com"],
  "allowAllDomains": false,
  "uploadDirs": ["D:/work/inbox"],
  "downloadDir": "D:/work/downloads",
  "approvalTtlMs": 300000
}
```

`allowAllDomains: true` 是明示的放寬，預設關閉。

## 12. Threat Model（節錄）

| 威脅 | 對策 |
|---|---|
| Prompt injection（網頁／OCR／DOM／截圖文字） | 一律視為資料；schema 只接受結構化 action；不執行頁面文字；risk 升級與核准 |
| 權限提升／繞道 | 所有 action 經 `PermissionBroker`；Worker allow-list 必須含 `computer_use`；沒有第二套 grant |
| 重播核准 | fingerprint 綁定 action＋target＋args＋scope；`consumed_at` SQL CAS；fingerprint 不符即拒 |
| 無限迴圈／成本 | `maxSteps` 40（硬上限 200）、timeout、retry ≤2、pause／cancel |
| 任意檔案寫入 | Artifact 產生檔名、`wx`、base 內 realpath 檢查、symlink 拒絕、大小／類型白名單 |
| 資料外洩 | 事件 redaction、screenshot 只存引用、`GET /artifacts` 預設不回內容、所有查詢 owner-scoped |
| 背景失控 | Kill Switch（全域＋per-owner）、session `kill_switch` 標記、cancel 關閉 driver |
| 惡意 driver | Registry 名稱驗證、重複拒絕、driver 不得寫 DB（介面僅 execute/probe/close） |
| CAPTCHA／MFA 繞過 | 不提供繞過機制；登入／MFA 相關操作為 high risk，需人工判斷 |

## 13. 測試指南與統計

指令：

```bash
node --test test/p10-*.test.js                    # 67 tests
node --test test/p9-*.test.js test/p8-*.test.js   # 111 tests（含版本斷言 16）
node --test test/p1_5-*.test.js test/p2-*.test.js test/p3-*.test.js \
  test/p4-*.test.js test/p5-18-worker-selection.test.js   # 275 tests
cd vscode-extension && npm test                   # 76 tests
npm run build                                     # build-check OK
cd vscode-extension && npm run package            # 1.0.0 VSIX
COMET_P10_LIVE=1 node --test test/p10-playwright-live.test.js   # 9 tests，真實 Chromium
node scripts/p10-win-live-check.js                # 真實 Windows 視窗／UIA／輸入
```

覆蓋（fake driver，hermetic）：

| 檔案 | 覆蓋 |
|---|---|
| `p10-drivers.test.js` | registry／duplicate／health／fake browser／fake desktop／fault injection／Windows consent／Playwright 未安裝 |
| `p10-actions.test.js` | schema／未知 action／欄位上限／URL／risk 升級／domain allow-list／fingerprint／planner 步數 |
| `p10-permissions-security.test.js` | read 自動允許／write 待核准／單次使用／拒絕／過期／fingerprint 不符／domain 拒絕／kill switch／prompt injection／上傳路徑／path traversal／symlink escape |
| `p10-session-events.test.js` | 完整 session／pause＋resume／cancel／timeout＋retry／crash recovery（resumable 與 state lost）／expectation／redaction＋replay／migration additive |
| `p10-api.test.js` | 401／drivers／read-only 立即完成／write 兩段核准／owner 隔離／4xx code／kill switch API |
| `p10-orchestrator.test.js` | `computer_use` builtin／RuntimeRegistry／Orchestrator 註冊／runtime 完成／缺 plan／owner 拒絕 |
| `p10-sandbox.test.js` | 併發上限／步數預算／deadline／artifact 配額／per-session 目錄／driver 與暫存目錄清理／stale sweep／sandbox 視圖不洩漏路徑 |
| `p10-uia.test.js` | UIA action 驗證與 risk／未 opt-in 不啟程序／缺 `windowTitle` 不啟程序／consent＋timeout 傳遞／base64→artifact／錯誤透傳／fork／fake desktop UIA |
| `p10-playwright-live.test.js` | 真實 Chromium（需 `COMET_P10_LIVE=1`）：navigate／locator／click／type／select／scroll／screenshot／tabs／download／upload／timeout／crash／cleanup |
| `vscode-extension/test/p10-computer-ui.test.js` | 訊息 allowlist／refresh slice／modal 核准／控制／kill switch／artifact 預覽 |

結果：P10 67／67、P8+P9 111／111、核心回歸 275／275、Extension 76／76、`build-check OK`；
Playwright live 9／9、Windows live 12／12。

## 14. NOT TESTED／限制

- **真實外部網站**：Playwright 驗收只用本機 fixture 網站（`test/fixtures/p10-site`），未對真實第三方網站操作。
- **其他使用者的桌面**：只在目前 session 的測試視窗操作；未跨 session、未在多螢幕／縮放比例混合的環境驗收。
- **真人 VS Code**：未在真實 VS Code 安裝 1.0.0 VSIX 點擊；UI 測試使用 fake host/client。
- **真人核准流程**：以程式呼叫 `PermissionBroker.approve` 模擬操作者。
- **真實模型／Planner LLM**：不存在；plan 必須由呼叫端提供結構化步驟。
- **跨平台桌面**：只有 Windows adapter；macOS／Linux 未實作。
- **正式 DB**：`data/todayai_local.db` 未套用 migration 015／016（依指示），也未以正式資料演練。
- **未 commit／push**。

## 15. Session Sandbox 與資源限制（P10.3，2026-12-05）

`src/services/computer/sessionSandbox.js` 定義可測試的隔離邊界；interface 明確標示
`osSandbox: false`，**不宣稱**具備 OS 層 sandbox／VM。

| 限制 | 預設 | 行為 |
|---|---|---|
| 併發 session／owner | 3 | 超過回 `COMPUTER_SESSION_LIMIT`（429），不建立 row |
| 單 session 步數 | 200（plan 預設 40） | 建立時即拒絕超額 plan（`COMPUTER_SESSION_STEPS_EXCEEDED`） |
| 單 session 存活時間 | 15 分鐘 | 到期回 `COMPUTER_SESSION_TIMEOUT`；`sweepStale(ownerId)` 可掃描殘留 running |
| 每 session artifact bytes | 32 MiB | 超過回 `COMPUTER_ARTIFACT_QUOTA`，不寫檔 |
| 暫存目錄 | `tmp/computer/<sessionId>` | 只給該 session 的 driver（下載／上傳），結束即刪除 |
| Artifact 路徑 | `data/computer-artifacts/sessions/<sessionId>/` | per-session 子目錄，仍經 realpath symlink 檢查 |

- Driver 以 `fork()` 取得 per-session 實例；session 結束（含失敗／取消）一律 `close()` 並清除暫存目錄。
- CPU／Memory 沒有 OS cgroup 強制力：目前是步數、時間、輸出大小與併發數的邊界；此限制已寫入 API 的 `sandbox` 視圖。
- Crash recovery 只恢復 checkpoint 指標；driver 狀態遺失時回 `COMPUTER_STATE_LOST`，不重放輸入。
