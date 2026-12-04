# Today AI Architecture v2.1 — Worker 執行架構與全生命週期設計

> **文件角色**：Worker 執行模型、Task / TaskRun / Session 三元分離、例外恢復與交接（Handoff）工程規格書（v2.1 校正版）。  
> **核心場景**：多次執行重試、Session 斷線恢復、Token 預算交接、子任務依賴、極端異常復原。

---

## 1. Task、TaskRun 與 Session 三元實體解耦架構

在 Architecture v2.1 中，嚴格分離「目標」、「執行嘗試」與「互動會話」：

```
+-----------------------------------------------------------------------------------+
|                                  Task (工作目標)                                  |
|   狀態：pending -> running -> blocked -> handoff -> completed | failed | cancelled|
|   (跨天、跨 Session 獨立客觀存在，持久化於 SQLite tasks)                          |
+-----------------------------------------------------------------------------------+
                   |                                       |
                   | 1:N 產生執行嘗試                      | 關聯進行中對話
                   v                                       v
+-----------------------------------+   +-------------------------------------------+
|       TaskRun (執行嘗試個體)       |   |             Session (連線會話)            |
|   狀態：running -> completed      |   |   狀態：created -> active -> paused       |
|         -> failed | aborted       |   |         -> interrupted -> completed       |
|   (記錄 attempt, model, tokens)   |   |   (管理與 IDE / Discord / LINE 之長連線)  |
+-----------------------------------+   +-------------------------------------------+
                   |                                       |
                   +-------------------+-------------------+
                                       |
                                       v
+-----------------------------------------------------------------------------------+
|                       Checkpoint & Handoff (狀態恢復與交接)                       |
|   - Checkpoints: CAS 樂觀鎖執行暫存，支援斷線/當機後無損 Resume                   |
|   - Handoffs: 跨 Worker 或跨 Session 之標準化交接封包 (Handoff Package)          |
+-----------------------------------------------------------------------------------+
```

### 1.1 實體生命週期狀態機定義

#### A. Task State Machine（任務目標狀態機）
```
[pending] ───> [running] ───> [completed]
    │              │
    │              ├───> [blocked] ───(unblock)───> [running]
    │              │
    │              ├───> [handoff] ───(accepted)──> [running]
    │              │
    │              └───> [failed] (達最大重試次數)
    │
    └──────────────────> [cancelled] (使用者手動終止)
```
- `pending`：任務已建立，排隊等待排程分配。
- `running`：已有 Worker 正在透過至少一個 TaskRun 推進任務。
- `blocked`：遭遇外部阻礙（例如等待使用者審核 Change Proposal、等待前置依賴任務完成）。
- `handoff`：當前 Worker 耗盡預算或角色切換，處於已打包等待接手狀態。
- `completed`：全部驗收測試通過，產出最終結果摘要。
- `failed`：所有重試嘗試皆告失敗且無法自修復。
- `cancelled`：使用者發出終止信號，放棄目標。

#### B. TaskRun State Machine（單次執行嘗試狀態機）
```
[running] ───> [completed]
    │
    ├───> [failed] ───(可觸發 Task 產生 Run #2)
    ├───> [aborted] (使用者取消或信號中斷)
    └───> [timeout] (逾時強制停止)
```
- 一個 Task 允許多次 TaskRun（例如 Run #1 遭遇 Model API 500 錯誤標記為 failed，TaskManager 自動建立 Run #2 進行重試）。

#### C. Session State Machine（連線會話狀態機）
```
[created] ───> [active] ───> [completed]
    │              │
    │              ├───> [paused] ──────(resume)───> [active]
    │              └───> [interrupted] ─(recover)──> [active]
```
- `created`：使用者或通道建立連線，掛載工作區。
- `active`：正在與 Model 串流互動或調用本地工具。
- `paused`：使用者關閉前端 UI、切換分頁或主動掛起。
- `interrupted`：非預期行程中斷（進程當機、斷電、斷網）。
- `completed`：會話結束，資源正常釋放。

---

## 2. 核心執行與恢復情境設計

### 2.1 Worker 重試流程（Retry）
1. TaskRun 執行期間拋出無法恢復之異常（如網絡中斷、語法錯誤重試超限）。
2. Tool Executor 捕捉錯誤，將當前 TaskRun 標記為 `failed`，寫入 `task_events`。
3. TaskManager 檢查 Task 設定之最大重試次數（預設 3 次）：
   - 若未達上限：Task 保持 `running`，建立 `attempt_number + 1` 之全新 TaskRun，並將上一次的失敗教訓注入新 Run 的 Context。
   - 若達上限：Task 轉為 `failed`，發送告警通知。

### 2.2 Session 中斷與 Task 恢復（Resume）
1. 使用者在執行長任務時關閉瀏覽器或重啟 IDE：
   - 舊 Session 觸發 `beforeunload` 或 Socket 斷開，狀態更新為 `paused`。
   - Task 仍然在背景排程器中維持 `running`，工具執行結果持續落入 `task_events` 與 `checkpoints`。
2. 使用者稍後重新開啟 IDE 或由 Discord 發出 `/task status`：
   - SessionManager 建立新 Session，透過 `taskId` 檢索當前有效之 Checkpoint（版本匹配 CAS）。
   - 一鍵綁定並恢復 SSE 串流，完全無縫重現工作現場。

### 2.3 跨 Worker 交接（Handoff）
1. Research Worker 完成代碼庫缺陷排查，產生分析報告與修復建議。
2. Context 預算達到上限或需要專業 Coding 角色介入：
   - Research Worker 呼叫 `HandoffManager.createHandoff()`。
   - 打包 `HandoffPackage`（包含問題摘要、鎖定之檔案路徑、未通過之測試腳本）。
   - Task 狀態轉為 `handoff`。
3. Orchestrator 指派 Coding Worker：
   - Coding Worker 接受交接，Task 狀態回到 `running`。
   - Coding Worker 直接以 Handoff Package 作為起點，節省 70% 重新搜尋與重組 Context 的時間。

### 2.4 子任務依賴管理（Subtask Dependencies）
- 透過 `task_dependencies` 資料表定義 `finish_to_start` 關聯。
- Orchestrator 排程器在指派 Task 前，先檢查前置任務是否全數進入 `completed`。
- 若任一前置任務 `failed` 或 `cancelled`，依賴任務自動進入 `blocked` 狀態，阻止錯誤級聯擴散。

---

## 3. 端到端實戰驗證（admission-ai 爬蟲修復案例）

```mermaid
sequenceDiagram
    autonumber
    actor User as 使用者 (IDE/Discord)
    participant Orch as Worker Orchestrator
    participant TaskMgr as Task Manager
    participant Mem as Memory Engine
    participant Ctx as Context Budget Mgr
    participant Router as Model Router
    participant R_Worker as Research Worker
    participant C_Worker as Coding Worker
    participant Tool as Tool Executor
    participant Proposal as Change Proposal Engine

    User->>Orch: 提交請求「檢查 admission-ai 招生爬蟲缺漏並修復」
    Orch->>TaskMgr: 建立主任務 (Task #101)
    Orch->>Mem: 檢索 admission-ai 專案架構與爬蟲歷史決策
    Mem-->>Orch: 回傳 Project Memory (架構、反爬規則、已知缺漏紀錄)
    
    Note over Orch: 拆分：Task #101-1 (Research) -> Task #101-2 (Coding)
    Orch->>TaskMgr: 建立子任務 #101-1 與 #101-2 (依賴 #101-1)
    
    Orch->>R_Worker: 指派 Task #101-1 (建立 Run #1)
    R_Worker->>Ctx: 組裝上下文 (Prompt + Task + Memories)
    R_Worker->>Router: 請求推理模型 (Local / Fast Cloud)
    R_Worker->>Tool: 執行代碼檢視 (filesystem_read)
    Tool-->>R_Worker: 發現缺失欄位 `exam_quota` 且未處理分頁
    R_Worker->>TaskMgr: 完成 #101-1，產生 Handoff Package
    
    Orch->>C_Worker: 指派 Task #101-2 (建立 Run #1，承接 Handoff)
    C_Worker->>Ctx: 組裝修復上下文 (Handoff 報告 + 原始碼)
    C_Worker->>Proposal: 鎖定原始碼並產出補丁提議 (Change Proposal)
    Proposal-->>User: 發送核准請求 (Diff Card)
    User->>Proposal: 點擊核准 (Approval: Approved)
    Proposal->>Tool: 原子寫入檔案並自動執行測試 (Test Runner)
    Tool-->>C_Worker: 測試全數通過
    
    C_Worker->>Mem: 寫入新 Project Memory：「招生爬蟲已補齊 exam_quota」
    C_Worker->>TaskMgr: 完成 #101-2 與主任務 #101
    TaskMgr->>User: 回報任務完成報告與交接歷程
```

---

## 4. 九大極端場景防護矩陣（Edge Cases & Recovery Matrix）

| 極端場景 | 系統防護機制與恢復流程 |
|---------|---------------------|
| **1. Worker 中途失敗** | 捕捉 Exception，當前 TaskRun 設為 `failed`。Task 判定重試次數，未超限則自動發起新 Run，超限則轉 `blocked` 並保存 Checkpoint。 |
| **2. 模型 API 失效** | Model Router 捕捉 5xx/429/ETIMEDOUT，觸發三階降級：指數退避重試 -> 切換備用 Model Profile (如 Cloud -> Local vLLM) -> 暫停任務。 |
| **3. Context 超限** | Context Budget Manager 依六階降級協議依序裁剪：裁剪工具大輸出 -> 提高記憶閥值 -> 摘要歷史 -> 觸發 Handoff 跨 Session -> 切換大視窗模型。 |
| **4. Session 被關閉** | Session 狀態更新為 `paused`，釋放 HTTP 資源，但後台 Task 依排程繼續推進，狀態完整寫入 Checkpoint，隨時可一鍵 Resume。 |
| **5. 電腦無預警重啟** | 服務重啟時自動掃描狀態為 `running` 的 Task 與 Checkpoint。未完成之 Change Proposal 自動 Rollback，釋放檔案排他鎖，等待重新接管。 |
| **6. 雙 Worker 衝突** | 檔案修改強制經過 `ChangeProposalEngine` 取得排他指紋鎖。Worker B 若觸碰 Worker A 鎖定檔案，立即拋出 `FILE_LOCKED_BY_TASK` 並轉入 `blocked`。 |
| **7. 前置任務失敗** | `task_dependencies` 強制檢查前置任務狀態。若前置任務失敗，所有後續依賴任務自動進入 `blocked`，杜絕錯誤狀態蔓延。 |
| **8. 產生幻覺記憶** | 每筆 Memory 強制包含 `memory_sources`（指向具體 task_id 與 commit）。若發現錯誤，可將其 validation_status 標為 `contested` 或 `deprecated`。 |
| **9. 使用者取消任務** | 發出 `AbortController.abort()`，Tool Executor 收到信號中斷底層進程，執行中之未確認暫存檔全部還原，Task 標記為 `cancelled`。 |
