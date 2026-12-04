# P5.5 Discord Slash Command 實作計畫

狀態：**已實作（2026-11-30），Mock 專項 10／10；真實 Discord Slash 驗收待人工操作**。以下保留原規劃，實作對照見 `PLAN.md` §19.2。  
前置：P5.4.2 已完成；P5.4.3 已完成實際訊息重放驗收，live WebSocket ingress 尚待下一次自然訊息確認。  
目標：在不建立第二套 Task Engine、不讓 Discord Adapter 直接寫 DB 的前提下，補齊可正式使用的 Slash Command、3 秒內 ACK、權限矩陣、狀態回報與測試。

---

## 1. 現況盤點

| 元件 | 現況 | P5.5 缺口 |
|---|---|---|
| Application Command 註冊 | 尚無註冊腳本；現有 `/task`、`/project` 等是 WebSocket 文字指令解析 | 需要一次性的 bulk command 註冊與 payload 測試；不得在每次啟動重複註冊 |
| Discord Interaction ACK | `discordGateway._onInteraction()` 先 `handleEvent()`，完成後才送 type 4 callback | Chat／Task 可能超過 3 秒；需先 defer，再 edit original／follow-up |
| Discord REST Transport | 有 `sendMessage`、`editMessage`、`sendInteractionCallback` | 缺 `deferInteraction`、`editOriginalInteractionResponse`、`followupMessage` |
| Gateway Interaction Router | `GatewayCore.handleEvent()` 已做授權、Idempotency、命令分派 | 需把 Slash 選項正規化為既有 action，不新增第二套 router 語義 |
| Command Handler | `parseCommand()` 支援多數文字指令 | `/task show`、`/worker status`、全域 `/status` 尚未對齊；需補 alias／新 action |
| TaskExecutionEngine | 已有 TaskRun、Session、Checkpoint、Retry、Cancel、Recovery | 不修改；Slash 只能經 EntryDispatch 呼叫 |
| EntryDispatchService | Chat／Task／Plan 統一入口；`TASK_ENTRY_TASK` 仍為 `off` | P5.5 驗收時需明確決定 Task 入口是否切 `on`；不得在規劃階段偷改 Feature Flag |
| Task Repository / Queue | SQLite 為唯一權威；CAS、lease、partial unique index 已存在 | 不新增 queue；Slash 控制沿用 `_pause`／`_resume`／`_cancel`／`_redispatch` |
| Status Watcher | `gateway_messages` mapping＋`StatusPublisher`＋`recoverStatusWatchers()` | Slash 建立 Task 後要沿用同一 mapping／watcher，不另做輪詢 |
| Proposal Service | 既有 `changeProposalService`；Approve／Reject 已接 GatewayCore | 按鈕需先 defer update，再 edit original；不得直接呼叫 DB |
| Artifact Service | 既有 HMAC 短效下載、realpath／敏感檔檢查 | `/task show` 顯示既有 artifact metadata；不新增公開下載路徑 |
| Owner／Viewer | Binding 為唯一授權來源；viewer 唯讀 | 每個新 command 都必須列權限矩陣與拒絕測試 |
| Interaction Idempotency | `gateway_interactions.event_key` 原子 claim | Deferred ACK 後仍必須 claim；重複 interaction 不得執行第二次 |
| 正式 Gateway 入口 | `scripts/gateway-run.js`（P5.4.3 新增） | 不在此腳本啟動 Express／LINE／背景 Worker；Command 只需 GatewayCore |

---

## 2. 命令設計

Discord Application Command 名稱只能是小寫、無空白的 root name；下列「目標指令」以 root command＋subcommand 實作，而不是把 `/task create` 當成一個含空白的 command name。

### 2.1 根命令與子命令

| 目標 | 實際註冊結構 | 選項 | 行為 |
|---|---|---|---|
| `/help` | `help` | 無 | 顯示目前可用命令、權限與版本；唯讀 |
| `/status` | `status` | 無 | Owner 範圍的 Gateway／Task／Queue 摘要；唯讀 |
| `/task create` | `task create` | `text`（string，必填，1–8000） | 建立 Task，經 `EntryDispatch.dispatchTask()`；預設 `wait:false`，不阻塞 Interaction |
| `/task list` | `task list` | 無 | 列出 owner 最近 Tasks（沿用 `_list`） |
| `/task show` | `task show` | `task_id`（string，必填） | 顯示 Task snapshot；`show` 為 `status` 的正式 alias |
| `/task cancel` | `task cancel` | `task_id`（string，必填） | Owner-only；既有 `_cancel` |
| `/task pause` | `task pause` | `task_id`（string，必填） | Owner-only；既有 `_pause` |
| `/task resume` | `task resume` | `task_id`（string，必填） | Owner-only；既有 `_resume` |
| `/task redispatch` | `task redispatch` | `task_id`（string，必填） | Owner-only；建立新 Task，既有 `_redispatch` |
| `/worker list` | `worker list` | 無 | 顯示 Worker registry 與最近 dispatch；唯讀 |
| `/worker status` | `worker status` | `worker_id`（string，必填） | 顯示單一 Worker 的版本、runtime、能力、最近 dispatch；唯讀 |

### 2.2 不在本階段註冊

- `/chat`：一般訊息已是 Chat 入口，不新增第二條路徑。
- `/task logs`、`/task artifacts`、`/approve`、`/reject`：底層已存在，但不在本次目標清單；待 command surface 穩定後再評估。
- Thread 自動建立／自動 binding：仍需在該 thread channel 明確建立 binding，避免把 Guild 權限誤當 Task 權限。
- 任意 shell／filesystem command：不得以 Slash 直接暴露 Terminal；所有工作仍由受控 Worker 執行。

### 2.3 `parseCommand` 對齊

在 `gatewayCore.parseCommand()` 增加：

- `task show <id>` → `{action:'status', taskId}`
- `worker list` → `{action:'workers'}`
- `worker status <id>` → `{action:'workerStatus', workerId}`
- 根 `status`（無 task id）→ `{action:'overview'}`；`task status <id>` 仍維持 `{action:'status', taskId}`
- `task create` 的 `options.text` 已在 `parseDiscordInteraction()` 映射為 `prompt`；保留此契約

不在 Adapter 解析 Task 狀態或直接讀 DB；Adapter 只把 interaction 轉成 command／options。

---

## 3. 權限矩陣

授權來源仍是 `gateway_bindings`，不是 Discord 的 Administrator 權限，也不是 command 的 `default_member_permissions`。Discord command 權限只作為 UI 提示，**不是**安全邊界。

| 操作 | Owner binding | Viewer binding | 未綁定使用者／頻道 | 其他 Guild／Channel | 其他 Project／Owner |
|---|---|---|---|---|---|
| `/help` | 允許 | 允許 | 拒絕 403 | 拒絕 | 不適用 |
| `/status` | 允許（自己的 owner 範圍） | 允許（唯讀） | 拒絕 | 拒絕 | 只看到自己的 owner 範圍 |
| `/task list` | 允許 | 允許 | 拒絕 | 拒絕 | 不跨 owner |
| `/task show` | 允許 | 允許 | 拒絕 | 拒絕 | 404／403，不洩漏存在性 |
| `/task create` | 允許 | 拒絕 403 | 拒絕 | 拒絕 | 只能使用 binding 的 Project／Workspace |
| `/task pause` | 允許 | 拒絕 | 拒絕 | 拒絕 | 只能控制自己的 Task |
| `/task resume` | 允許 | 拒絕 | 拒絕 | 拒絕 | 只能控制自己的 Task |
| `/task cancel` | 允許 | 拒絕 | 拒絕 | 拒絕 | 只能控制自己的 Task |
| `/task redispatch` | 允許 | 拒絕 | 拒絕 | 拒絕 | 只能 redispatch 自己的 Task |
| `/worker list` | 允許 | 允許（唯讀） | 拒絕 | 拒絕 | 只讀 owner 的 Worker |
| `/worker status` | 允許 | 允許（唯讀） | 拒絕 | 拒絕 | 只讀 owner 的 Worker |
| Proposal Approve／Reject 按鈕 | 允許 | 拒絕 | 拒絕 | 拒絕 | 沿用 Proposal 的 Project／Workspace 檢查 |

拒絕時回固定 code（`GATEWAY_UNAUTHORIZED`、`GATEWAY_FORBIDDEN`、`GATEWAY_TASK_NOT_FOUND`），不把 SQL、Token、路徑或內部 stack 寫進 Discord。

---

## 4. Interaction ACK 流程（3 秒限制）

### 4.1 Slash Command

```text
INTERACTION_CREATE (type 2)
  → parse channel/user/command/options
  → 立即 POST deferred channel message（type 5）       ← 必須在 3 秒內
  → GatewayCore.handleEvent()（授權、claim、執行）
  → PATCH /webhooks/{application_id}/{token}/messages/@original
     成功：type 4 的最終內容／Embed／按鈕
     失敗：可見的錯誤 code＋短訊息
```

規則：

- ACK 前不得做 DB 查詢、Task 建立、模型呼叫或 queue 操作。
- Defer 失敗時 **fail closed**：不執行業務操作；記錄 delivery `failed`；使用者看到 callback 失敗，不建立半套 Task。
- `application_id` 由 READY 的 application id 或 `DISCORD_APPLICATION_ID` 取得；不得把 interaction token 寫入 DB／log。
- 一般 Chat 仍由 `MESSAGE_CREATE` 處理；不強制改成 Slash，以免破壞既有行為。

### 4.2 Component（Proposal 按鈕）

```text
INTERACTION_CREATE (type 3)
  → 立即 POST deferred update（type 6）
  → GatewayCore 執行 approve／reject／view
  → PATCH original message（結果／狀態）
```

- Approve／Reject 仍必須經 `GatewayCore._approve/_reject` 與 Proposal Service；不得由 Adapter 直接改 DB。
- 重複點擊同一 interaction id：先 claim；若 duplicate，回既有 response，不再套用 Proposal。

### 4.3 HTTP Interactions

`POST /api/discord/interactions` 目前同步處理；P5.5 需改成：

1. 驗簽後先回 type 5 deferred（HTTP 200）。
2. 背景執行 GatewayCore。
3. 以 webhook follow-up 回結果。

若執行環境不保證背景工作存活（例如 serverless），必須明確回 503／不執行，不得假裝已排入。

---

## 5. Task 操作流程

```text
Slash Command
  → Discord Adapter（只解析＋ACK）
  → GatewayCore（授權、event claim、command action）
  → EntryDispatch.dispatchTask()（唯一派遣入口）
  → WorkerOrchestrator（Worker／Model／資源）
  → TaskExecutionEngine（Run／Session／Checkpoint）
  → gateway_messages / gateway_message_deliveries（狀態與投遞）
```

- `/task create`：使用 binding 的 Project／Workspace；建立 Task 後 `wait:false`，立即回「已建立／已排入」；terminal 狀態由既有 StatusPublisher／watcher 更新。
- `/task pause`：沿用 attempt 邊界規則；in-flight／leased 回 409，不強制殺 Worker。
- `/task resume`：僅 `paused` 可恢复；經 `dispatchTask` 重新排入，不直接操作 queue。
- `/task cancel`：既有狀態機；保留資料與 checkpoint；不得刪 Task。
- `/task redispatch`：建立新 Task，記錄 `redispatchedFrom`；不重跑原 Task。
- `/task show`：只讀 snapshot；顯示 Run／Session／Queue／Lease／Checkpoint／Artifact metadata；明確標示 Model Profile 不代表已載入。
- `/status`：owner 範圍的 Task 狀態計數、active queue、Gateway health 摘要；不建立 mirror table。

### Feature Flag 前置

- 目前正式 `.env`：`TASK_ENTRY_CHAT=on`、`TASK_ENTRY_TASK=off`、`TASK_ENTRY_PLAN=off`。
- P5.5 的自動化測試可在注入的 `env` 使用 `TASK_ENTRY_TASK=on` 驗證建立與控制。
- 正式啟用 `/task create` 執行前，必須獨立決定是否把 `TASK_ENTRY_TASK` 切為 `on`；不在本規劃或 P5.4.3 擅自變更。
- `off` 時 `/task create` 仍可建立 Task，但必須如實回報「未執行／入口停用」，不得偽裝成 completed。

---

## 6. 狀態回報與 Delivery

- Slash 建立的 Task 寫入 `gateway_messages`：`message_id` 使用 interaction id，`event_key` 使用 `discord:interaction:<id>`，`gateway_session_key` 由 binding scope 計算。
- StatusPublisher 仍以每個 Task 一條狀態訊息為原則；slash 的 deferred response／follow-up 與 Task 狀態訊息分開。
- `gateway_message_deliveries`：
  - `message_kind='interaction'` 記錄 initial deferred callback 與 follow-up；以 `delivery_key` 的 `:ack`／`:followup:0` 區分階段。
  - `message_kind='status'` 記錄 Task 狀態 edit。
  - `discord_message_id`、`chunk_index`、`send_status`、`attempts`、`failure_reason` 如實記錄。
- 不新增 schema：現有 `interaction` kind 已足以表達 callback／follow-up；若未來需要獨立 phase 欄位，再以 additive migration 另案處理。
- 傳送失敗不得改 Task 狀態；使用者可用 `/task show` 查詢真實狀態。

---

## 7. 錯誤處理

| 情境 | 回應 |
|---|---|
| 未綁定／錯誤 Guild／Channel | `GATEWAY_UNAUTHORIZED`，不建立任何資料 |
| Viewer 執行寫入命令 | `GATEWAY_FORBIDDEN`，不建立 Task／不改狀態 |
| Task 不存在或不屬於 owner | `GATEWAY_TASK_NOT_FOUND`（避免跨 owner 存在性洩漏） |
| 非法狀態轉換（已完成再 cancel 等） | `GATEWAY_TASK_TERMINAL`／`GATEWAY_NOT_PAUSED` 等既有 code |
| Pause in-flight／leased | `GATEWAY_PAUSE_IN_FLIGHT`／`GATEWAY_PAUSE_LEASED`，不強制中斷 |
| Redispatch 仍有 active queue | `GATEWAY_TASK_ACTIVE` |
| Chat／Task 入口停用 | `GATEWAY_CHAT_UNAVAILABLE`／如實的 entry 狀態，不偽裝成功 |
| Defer／Follow-up transport 失敗 | 記錄 delivery failed；不建立半套業務資料；必要時回 503 |
| 重複 interaction | `duplicate:true`，回既有 response；不重跑 Task／Proposal |

---

## 8. 測試矩陣

| 編號 | 測試 | 型態 |
|---|---|---|
| 1 | Command payload 名稱／子命令／選項與目標表一致；重複註冊 idempotent | 純 payload snapshot，不打 Discord |
| 2 | Slash 先 defer，慢 Core（>3s）仍先完成 ACK；最終 edit original | Mock transport＋fake clock |
| 3 | Defer 失敗時不建立 Task／不改 Proposal；delivery 記 failed | Mock transport failure |
| 4 | 重複 interaction id 只執行一次；第二次回 duplicate | Temp SQLite |
| 5 | Owner 可 create／pause／resume／cancel／redispatch；viewer 全拒絕 | Temp SQLite |
| 6 | 未綁定使用者／其他 Guild／Channel／Project 隔離 | Temp SQLite |
| 7 | `/task show` 顯示 Run／Session／Queue／Lease／Checkpoint／Artifact；不洩漏其他 owner | Temp SQLite |
| 8 | `/status`、`/worker list`、`/worker status` 只讀，不建 Task／queue | Temp SQLite |
| 9 | `/task create` 在 `TASK_ENTRY_TASK=on` 經 EntryDispatch／Engine；`off` 如實回報未執行 | Fake Runtime |
| 10 | 既有 Proposal 按鈕：defer update、owner-only、duplicate 不重複 apply | Fake Proposal Service |
| 11 | StatusPublisher／delivery ledger：ack、follow-up、status、失敗與 attempts | Mock transport |
| 12 | 重啟後以 `gateway_messages` 恢復 watcher；Slash Task 可續看狀態 | Temp SQLite |
| 13 | HTTP Interactions 也先 defer，不超過 3 秒；PING／驗簽不回歸 | Express route test |
| 14 | Adapter 不直接呼叫 repositories／engine；spy 驗證只經 GatewayCore | Unit test |
| 15 | 現有 P5／P5.2／P5.4.2／P4.1 回歸全過 | Regression |

禁止用「只有 HTTP 200」或「有 defer」單獨宣稱完成；必須驗證 Task 資料、delivery 狀態、權限與 duplicate。

---

## 9. Migration 需求

**目前評估：不需要 migration。**

- Command 名稱、選項、ACK 狀態不進 DB。
- 既有 `gateway_interactions.event_key`／`response_json` 足以做 Idempotency 與最終 response。
- 既有 `gateway_message_deliveries.message_kind='interaction'` 可表達 defer／follow-up，以 `delivery_key` 區分階段。
- 既有 `gateway_messages`／`gateway_sessions` 足以串 Task 與 watcher。
- 若實作時發現必須持久化 application command registry 或 interaction phase，才另案 additive migration；不得為方便而重建既有表。

---

## 10. 分批實作順序

1. **P5.5-A：Transport 與 ACK**  
   `deferInteraction`、`editOriginalInteractionResponse`、`followupMessage`；3 秒內 defer；失敗 fail closed；delivery ledger。  
   驗收：測試 2、3、11、13。

2. **P5.5-B：Command Registry 與 Parser**  
   bulk register 腳本、payload snapshot、`task show`／`worker status`／`status` alias；不執行業務。  
   驗收：測試 1。

3. **P5.5-C：Interaction Router 與權限**  
   把 command 正規化為既有 GatewayCore action；owner／viewer／binding 邊界；duplicate。  
   驗收：測試 4、5、6、14。

4. **P5.5-D：唯讀命令**  
   `/help`、`/status`、`/task list`、`/task show`、`/worker list`、`/worker status`。  
   驗收：測試 7、8。

5. **P5.5-E：Task 控制**  
   create／pause／resume／cancel／redispatch；沿用 EntryDispatch、狀態機、queue 與 watcher。  
   驗收：測試 9、12。

6. **P5.5-F：Proposal／Artifact 與正式驗收**  
   defer update、approve／reject、artifact metadata；啟用 `TASK_ENTRY_TASK` 的獨立決策；Discord 人工驗收。  
   驗收：測試 10、12、13、15＋人工。

每批都必須先通過該批專項，再跑 P1.5～P5.4.2 聯合回歸；不得以降低斷言或跳過權限測試換取綠燈。

---

## 11. 明確不在 P5.5 的範圍

- 不在本階段實作完整 P5.5，只完成此計畫與 P5.4.3 自動化收尾。
- 不建立第二套 Task Engine、Queue、Status Store 或 Memory。
- 不讓 Discord Adapter 直接寫 SQLite。
- 不把 Administrator 權限當成授權捷徑。
- 不新增任意 Terminal 執行命令。
- 不啟用 Ollama／模型／GPU／Streaming／背景 Worker。
- 不修改 Discord Token、Public Key、Artifact Secret，不重跑 Bootstrap。
- 不 commit／push。
