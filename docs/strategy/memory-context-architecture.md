# Today AI Architecture v2.1 — 記憶與上下文管理架構規範

> **文件角色**：Project-Centric Memory、Execution State 實體分離、動態 Context 組裝與 Token 預算調度規格書（v2.1 校正版）。  
> **核心目標**：杜絕無限堆疊聊天歷史，實現高精準度、具來源可溯性（Provenance）的專案記憶與可復原快照（Snapshot）。

---

## 1. 記憶與即時執行狀態（Execution State）分離設計

在 Architecture v2.1 中，**長期記憶（Long-term Memory）**與**即時執行狀態（Execution State）**必須在實體與生命週期層面嚴格分離：

```
+---------------------------------------------------------------------------------+
|                        長期專案記憶 (Project-Centric Memory)                     |
|                                                                                 |
|   1. Global Memory: 跨專案通用規則、使用者程式風格、授權外部依賴                |
|   2. Project Memory: 專案核心架構、已定決策日誌、資料庫約束、已知缺陷歷程       |
|   3. Task Memory: 任務總結、驗收結果、重要修復教訓 (完成後可晉升 Project 層)   |
|                                                                                 |
|   => 持久化於 SQLite memories 表，具備來源追蹤、版本審計與驗證狀態              |
+---------------------------------------------------------------------------------+
                                       ▲
                                       │ 精煉、提取與回寫
                                       │ 
+---------------------------------------------------------------------------------+
|                       即時執行狀態 (Transient Execution State)                  |
|                                                                                 |
|   1. Session State: 當前連線狀態、即時對話緩衝區 (會話結束後清除)               |
|   2. Tool Outputs: 檔案讀取、編譯、Git Diff 等原始字串 (大檔存放檔案系統)       |
|   3. Context Snapshot: 當次推理使用的組合快照 (審計專用，不直接用於檢索)       |
|   4. Checkpoint / Handoff: 中斷復原與跨 Worker 傳遞之暫存封包                   |
|                                                                                 |
|   => 存放於記憶體、checkpoints 表與本機檔案系統，不污染長期檢索索引             |
+---------------------------------------------------------------------------------+
```

---

## 2. 記憶治理模型：來源追蹤、版本與三態驗證

為防止 AI 幻覺或過時規則污染專案記憶庫，建立嚴格的治理狀態機：

```
                    [ 寫入產生 (Worker / User) ]
                                 │
                                 ▼
                         +---------------+
                         |   candidate   | (候選狀態：由 Worker 提議產出)
                         +---------------+
                           │           │
           (測試通過 / 人工確認) │           │ (與現狀矛盾 / 檢驗失敗)
                           ▼           ▼
                   +---------------+ +---------------+
                   |   verified    | |   contested   | (爭議狀態：檢索權重降低)
                   +---------------+ +---------------+
                           │
                 (專案重構 / 規則廢棄)
                           ▼
                   +---------------+
                   |  deprecated   | (已廢棄：檢索排除，僅作歷史稽核)
                   +---------------+
```

### 2.1 驗證狀態（Validation Status）定義
1. **`candidate`（候選）**：
   - Worker 在完成任務或代碼審查時提議的新事實或規則。
   - 預設信心度中等（Confidence: 0.6），僅在特定上下文召回。
2. **`verified`（已驗證）**：
   - 經由單元測試通過、使用者 Explicit 確認或多次重複印證之事實。
   - 享有最高檢索優先權（Confidence: 1.0），優先注入 Prompt。
3. **`contested`（爭議中）**：
   - 當新執行的代碼檢查或測試輸出與既有記憶相斥時，系統自動將舊記憶標記為爭議中。
   - 在未由人工或審查 Worker 仲裁前，降低檢索權重（Confidence: 0.2）。
4. **`deprecated`（已廢棄）**：
   - 專案架構演進後不再適用之歷史決策（如「專案已自 Vue 遷移至 React」後，原 Vue 規則標為廢棄）。
   - 完全自檢索索引中排除，保留於審計日誌與版本鏈供歷史追溯。

### 2.2 來源追蹤（Source Provenance）
每筆記憶在寫入 `memories` 表時，必須在 `memory_sources` 關聯至少一項來源標記：
- `source_type`: `task_run` | `user_explicit` | `git_commit` | `document`。
- `source_id_ref`: 具體的 `run_id`、`commit_hash` 或 `doc_id`。
- **杜絕無源記憶**：任何無法追溯來源的記憶不得晉升為 `verified`。

### 2.3 版本控制（CAS Versioning）
- 記憶每次內容更新（`content` 變更），必須遵循 CAS（Compare-And-Swap）樂觀鎖：
  ```sql
  UPDATE memories 
  SET content = @newContent, version = version + 1, updated_at = datetime('now')
  WHERE memory_id = @id AND version = @expectedVersion;
  ```
- 每次版本變更同時於 `memory_versions` 追加一筆歷史記錄，支援隨時回滾至前一版記憶。

---

## 3. Context Budget 動態裝配流水線與六階降級協議

摒棄簡單的情境全量追加，改採以 **Token 預算為上限的動態裝配流水線**：

```
目標模型 Token 上限 (例如: 32K / 128K / 200K)
                      │
                      ▼
+─────────────────────────────────────────────────────────+
| 1. System & Worker Base Prompt (固定優先權，約 10%)      |
+─────────────────────────────────────────────────────────+
| 2. Current Task Goal & Acceptance Criteria (高優先，10%) |
+─────────────────────────────────────────────────────────+
| 3. High-Confidence Project Memories (精選，約 20%)       |
+─────────────────────────────────────────────────────────+
| 4. Relevant Code Chunks & File Snapshots (核心，30%)    |
+─────────────────────────────────────────────────────────+
| 5. Recent Session Conversation & Tool Output (動態，20%)|
+─────────────────────────────────────────────────────────+
| 6. Safety Buffer & Generation Margin (預留生成空間，10%) |
+─────────────────────────────────────────────────────────+
```

### 3.1 六階降級協議（Six-Step Degradation Protocol）

當任務總上下文預估超過模型安全閥值（通常為 Context Window 的 80%）時，依序執行：

1. **Step 1：裁剪歷史工具輸出（Trim Tool Outputs）**
   - 將大型 `filesystem_read`、`git_diff` 或編譯日誌替換為結構化摘要（如 `[檔案已讀取，共 500 行，此處省略 450 行詳細內容]`）。
2. **Step 2：精準化專案記憶檢索（Filter Low-Score Memories）**
   - 提高 Hybrid Search 閾值，排除相關度評分小於 0.75 的邊緣記憶項目，僅保留 `verified` 記憶。
3. **Step 3：會話歷史滑動摘要（Compress Conversation）**
   - 將 3 輪之前的對話歷史壓縮為單一「進度摘要（Progress Summary）」。
4. **Step 4：任務拆解（Split Task）**
   - 若單次執行的代碼範圍過大，Orchestrator 觸發子任務拆分（例如將「全面重構」拆為「介面提取」與「逐一更換實作」）。
5. **Step 5：建立 Handoff Package**
   - 結算當前進度並存入 Checkpoint，結束當前 Session，將工作封包移交下一個乾淨 Session。
6. **Step 6：切換更大 Context Window 模型**
   - 若上述步驟皆不可行且任務具不可分割性，由 Model Router 動態升級至超長上下文模型（例如切換至支援 1M/2M Token 之旗艦雲端模型）。

---

## 4. Context Snapshot 審計與完全重建能力

為保證所有 AI 產出結果皆具可審計性與完全重現能力，每一次 Worker 執行個體（`task_runs`）均保存一份 `context_snapshots`：

```json
{
  "snapshotId": "snap_c8b9201f94e2",
  "runId": "run_938174aa",
  "taskId": "task_283746a9b8c1",
  "modelProfileId": "gemini-1.5-pro",
  "tokenBudget": 32000,
  "tokensUsed": 18450,
  "systemPromptVersion": "sys_v2.1_coding",
  "elements": [
    { "type": "global_rule", "id": "mem_001", "tokens": 120 },
    { "type": "project_decision", "id": "mem_204", "tokens": 340 },
    { "type": "file_slice", "path": "src/crawler.js", "range": "L1-L85", "sha256": "4e8a...bf12", "tokens": 850 },
    { "type": "tool_result", "tool": "testrunner", "exitCode": 1, "tokens": 210 }
  ],
  "createdAt": "2026-11-01T09:15:30Z"
}
```

透過此快照，開發者或審查 Agent 可在事後精準查核：**「當初 Worker 是基於哪一個版本的專案規範、哪一行檔案內容、哪一份測試輸出，做出該項修改決策」**。
