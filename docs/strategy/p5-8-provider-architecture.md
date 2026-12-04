# P5.8 Provider 架構（可替換的模型／Runtime 介面）

狀態：**架構定義完成；未新增 Provider、未呼叫真實模型**（2026-11-30）
相關：`p5-8-provider-computer-use-research.md`（條款與 Computer Use 研究）、`roadmap.md` P6～P8。

---

## 1. 目標與界線

- Worker 只依賴介面，不依賴特定供應商。
- Provider 選擇、成本與能力由 **Model Router + Model Profile** 決定；Task 只描述需求。
- 正式執行分三類：**Cloud API**、**Local Runtime**、**App UI／Computer Use（僅研究、不接入）**。
- 任何 Provider 都必須能被 Fake Runtime 取代，且稽核欄位一致（provider／model／usage／reason）。

## 2. Provider Interface（正式契約）

```js
{
  name: string,                 // 'openai' | 'anthropic' | 'ollama' | 'fake' | ...
  version: string,
  capabilities: {
    streaming: boolean,
    structuredEvents: boolean,
    tools: boolean,
    vision: boolean,
    cancellation: boolean,
    checkpointing: boolean,
    loadsModels: boolean,       // 會佔用 VRAM／需要 lease
    contextLimit: number,       // tokens
    outputLimit: number         // tokens
  },
  cost: {                       // 靜態估計；實際以 usage 為準
    currency: 'USD',
    inputPer1k: number,
    outputPer1k: number,
    notes?: string
  },
  async probe(): Promise<{ available: boolean, version: string|null, reason: string|null }>,
  async run(ctx): Promise<{
    outcome: 'completed'|'failed'|'cancelled'|'handoff',
    result: any, events?: Event[], error?: ProviderError|null,
    usage?: { inputTokens, outputTokens, totalTokens },
    memoryCandidates?: any[]
  }>,
  async stop(): Promise<void>
}
```

`ctx`（由 TaskExecutionEngine 提供，Provider 不得自行擴充權限）：

| 欄位 | 說明 |
|---|---|
| `task`、`runId`、`sessionId` | 身分與稽核；Provider 不可修改 owner |
| `prompt` / `messages` | 已由 Context Planner 依 `contextLimit` 預算裁切 |
| `signal` | AbortSignal；必須支援取消（HTTP、CLI、程序中斷） |
| `onEvent` | 結構化事件（started／token／tool／finished） |
| `timeoutMs` | 由 Router／Profile 決定，Provider 不得忽略 |
| `tools` | 只含已授權工具名稱；實際權限由 ToolRegistry 再檢查 |

### 2.1 能力描述（Capability Profile）

Provider 以能力集合參與路由，而不是靠名稱：

| 能力 | 用途 |
|---|---|
| `chat`、`coding`、`plan`、`review`、`vision` | 與 Worker `taskTypes` 對齊 |
| `tools`、`streaming`、`structuredEvents` | 決定是否可進 Tool Loop／即時 UI |
| `contextLimit`、`outputLimit` | Router 的 preflight（估計 token 超過即跳過） |
| `loadsModels`、`unloadable` | 只有本機 runtime 需要 lease／VRAM 協調 |

### 2.2 逾時

| 層級 | 預設 | 行為 |
|---|---|---|
| 單次 Provider 呼叫 | Profile `timeoutMs`（建議 120s，雲端 60s） | AbortSignal → `PROVIDER_TIMEOUT`（retryable） |
| 單一 Task run | Engine `timeoutMs` | 取消 Provider、記 `task_run_finished: timeout`、可 redispatch |
| 工具執行 | Tool 自身 timeout | 不影響 Provider；工具錯誤回饋給模型 |

### 2.3 重試與錯誤恢復

| 錯誤分類 | 例子 | 重試 | 恢復 |
|---|---|---|---|
| `retryable` | 429、5xx、連線中斷、timeout | 指數退避（1s→30s，最多 3 次，含 jitter） | 保持 lease；同一 Task 重送 |
| `non_retryable` | 400、401、模型不存在、內容政策 | 不重試 | 標記 failed，交由 operator／redispatch |
| `resource` | VRAM 不足、模型載入失敗 | 進 queue | Lifecycle 排隊，不消耗 attempt |
| `cancelled` | 使用者取消、Task cancel | 不重試 | 記錄 cancelled，釋放 lease |

Router ladder 只用「可用且能力符合」的 Profile；全部耗盡時依 `onExhausted`（`fail`／`queue`／`handoff`）處理，不暗中切換到未授權 Provider。

### 2.4 Context 與成本

- `contextLimit` 由 Profile 宣告；Context Planner 依「系統提示＋Task＋Memory＋工具輸出」預算裁切，超出時先摘要 Memory、再截斷工具輸出。
- 每次 dispatch 記錄 `provider`、`model`、`estimatedTokens`、`usage`；成本 = `input/1000*inputPer1k + output/1000*outputPer1k`。
- 成本上限由 Profile `maxCostPer1k` 與每日預算檢查；超限時 Router 跳過該 Profile（不呼叫）。
- 不把 prompt／回覆全文寫入稽核（只記 token、耗時、結果狀態）。

## 3. 三類實作

| 類別 | 介面重點 | 現況 |
|---|---|---|
| Cloud API | HTTPS＋API key、streaming、usage、request-id | 只有 router／profile 與稽核；**未送出真實請求** |
| Local Runtime | 程序／server 管理、VRAM lease、模型載入解除 | `loadsModels` 路徑與 Lifecycle 已存在；**未啟動 Ollama／未下載模型** |
| App UI／Computer Use | 截圖／輸入／OCR | **只研究**；不作為模型來源（條款風險見研究文件） |

App UI 自動化即使可行，也不符合「可稽核、可重現、條款允許」三條件，因此**不列入 Provider**；未來 P8 僅能作為受控工具，且需使用者逐步授權、白名單與 Kill Switch。

## 4. 與 P6～P8 的接口

- **P6 Knowledge Base**：Provider 無關；檢索結果以 Memory／Context 注入，仍受 `contextLimit` 預算。嵌入模型若為本機 runtime，必須以 `loadsModels:true` 參與 Lifecycle。
- **P7 Neon Sync**：只同步資料，不改變 Provider；同步失敗不得阻塞 Task；Provider 的 usage／成本欄位需可同步（不含 prompt 全文）。
- **P10 Computer Use**（原 P8；2026-12-02 Roadmap 重整後順延）：以 Tool 形式註冊（`computer.use` capability），由 ToolRegistry 授權；Provider 仍是 Cloud API／Local Runtime。預設關閉。

## 5. 驗收與未完成

| 項目 | 結果 |
|---|---|
| 現有 Fake Runtime 契約 | `runtimeAdapter.createFakeRuntime()` 已符合 `run`／`probe`／`stop`／events；Worker dispatch 記錄 provider／model |
| Provider 介面文件化 | 本文件（能力、逾時、重試、錯誤、context、成本） |
| 未完成 | 真實 Cloud Provider adapter、真實 Local Runtime adapter、成本仪表板、P6～P8 實作 |
| NOT TESTED | 任何真實模型推論、Ollama／GPU、Computer Use |
