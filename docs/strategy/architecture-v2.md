# Today AI Architecture v2.1 — 正式系統架構規範

> **文件角色**：Today AI 長期核心架構設計規格書（Architecture v2.1 改進版）。  
> **適用對象**：系統設計師、Cursor、OpenCode、Antigravity Agent、未來本地 Worker 及各平台接入工程師。  
> **架構原則**：Local-First、Project-Centric、Model-Agnostic、Session-Persistent、Shared Runtime、IDE/Core Decoupling。

---

## 1. 核心定位與設計哲學

Today AI 是 **Local-First、Project-Centric、Model-Agnostic、Session-Persistent 的 AI Worker 平台**。

### 1.1 IDE 與 Today AI Core 嚴格分離原則
Today AI Core 是一個**獨立常駐的本機背景服務（Local Daemon）**，不依賴任何特定 IDE 才能執行。
- **Antigravity IDE**：現階段開發與除錯環境。
- **VS Code Extension**：未來的專用外掛介面，透過標準 HTTP/SSE/WebSocket 與 Core 通訊。
- **Today AI Core Daemon**：承載任務調度、Worker 執行、記憶管理與持久化核心，完全無頭化（Headless）運作。
- **Discord Bot Gateway**：出站長連線遠端控制入口。
- **Desktop Control Panel**：獨立輕量 Web/桌面監控介面。

```
+---------------------------------------------------------------------------------------+
|                                    User Interface                                     |
|   [Antigravity IDE]   [VS Code Extension]   [Discord Gateway]   [Desktop Control]    |
+---------------------------------------------------------------------------------------+
                                           | (Standard HTTP / SSE / WS)
                                           v
+---------------------------------------------------------------------------------------+
|                              Today AI Core Daemon (Local)                             |
|                                                                                       |
|   +-----------------------+   +------------------------+   +----------------------+   |
|   |  Worker Orchestrator  |-->|      Task Manager      |-->|   Session Manager    |   |
|   +-----------------------+   +------------------------+   +----------------------+   |
|               |                           |                            |              |
|               v                           v                            v              |
|   +-----------------------+   +------------------------+   +----------------------+   |
|   |  Model Router & Policy|   | Context Budget Manager |   |   Checkpoint Engine  |   |
|   +-----------------------+   +------------------------+   +----------------------+   |
|               |                           |                            |              |
|               v                           v                            v              |
|   +-------------------------------------------------------------------------------+   |
|   |             Project-Centric Memory Engine (Global / Project / Task)           |   |
|   +-------------------------------------------------------------------------------+   |
|               |                                                        |              |
|               v                                                        v              |
|   +-----------------------+                                +----------------------+   |
|   |     Tool Executor     |                                |  SQLite Local-First  |   |
|   | (FS/Cmd/Git/MCP/Test) |                                |   (WAL + Outbox)     |   |
|   +-----------------------+                                +----------------------+   |
+---------------------------------------------------------------------------------------+
                                                                         | (Async Sync)
                                                                         v
                                                             +----------------------+
                                                             |   Neon PostgreSQL    |
                                                             |   (Remote & Backup)  |
                                                             +----------------------+
```

### 1.2 Project 與 Workspace 關係定義
在 Architecture v2.1 中，**Project 與 Workspace 為一對多（1:N）結構**：
- **Project（邏輯專案）**：
  - 代表專案的智慧本體、核心目標、架構規範與長期記憶歸屬。
  - 專案的所有決策、已知缺陷、業務規則持久化於 Project Memory 中，跨 Workspace 共享。
- **Workspace（實體工作區）**：
  - 代表具體執行環境、檔案系統絕對/相對路徑、Git 本地倉庫、當前 Checkout Branch。
  - **Local Workspace**：本機檔案目錄（例如 `D:\projects\app-main` 或 `D:\projects\app-feature`）。
  - **Virtual Workspace（未來）**：隔離之 Docker/VM/雲端暫存容器。
  - **多分支共存**：同一 Project 可同時關聯主幹 Workspace（`branch: main`）與特性分支 Workspace（`branch: feature-auth`）。
  - **防混淆機制**：Workspace 綁定明確的 `root_path` 與 `git_branch`，TaskRun 與 Context 組裝時強制記錄 Workspace ID 與當前 Commit Hash，防止不同分支檔案版本相互污染。

---

## 2. 六層架構模型（Six-Layer Architecture）

Architecture v2.1 採用模組化單體（Modular Monolith）設計，邏輯上劃分為六層：

```mermaid
graph TD
    subgraph Layer1["Layer 1: Interface Layer (獨立介面)"]
        L1_IDE["IDE Extension API (VS Code / Antigravity)"]
        L1_Discord["Discord Bot Gateway (WebSocket 出站)"]
        L1_Line["LINE Bridge (Relay App)"]
        L1_Desktop["Desktop Control Panel API"]
    end

    subgraph Layer2["Layer 2: Orchestration Layer (調度與狀態機)"]
        L2_Orch["Worker Orchestrator"]
        L2_Task["Task State Machine (Task / TaskRun)"]
        L2_Session["Session Manager (Interactive Lifecycle)"]
        L2_Handoff["Handoff Manager (Cross-Worker Package)"]
        L2_Queue["Priority Task Queue & Lease Engine"]
    end

    subgraph Layer3["Layer 3: Intelligence Layer (模型與動態策略)"]
        L3_Profile["Model Profile Registry (Capabilities & Tiers)"]
        L3_Router["Model Policy Router (Fallback & Cost)"]
        L3_Context["Context Budget Manager (6-Step Degradation)"]
        L3_Prompt["Prompt Manager (Layered & Versioned)"]
        L3_Registry["Worker Registry (Role & Tools)"]
    end

    subgraph Layer4["Layer 4: Memory Layer (專案記憶與知識檢索)"]
        L4_MemEngine["Project-Centric Memory Engine (3 Scopes)"]
        L4_Index["Project Code Indexer & Symbol Table"]
        L4_Retrieval["Hybrid Retrieval (FTS5 + Vector)"]
        L4_Gov["Memory Governance (Validation & CAS)"]
    end

    subgraph Layer5["Layer 5: Execution Layer (受控執行與安全閘)"]
        L5_ToolExec["Tool Executor (Permission Gate)"]
        L5_Native["FS Sandbox / Terminal / Git / TestRunner"]
        L5_Proposal["Change Proposal Engine (Fingerprint Lock)"]
        L5_MCP["MCP Gateway (GitHub / Gmail / Tools)"]
        L5_Computer["Computer Use (Playwright / VM)"]
    end

    subgraph Layer6["Layer 6: Persistence Layer (本地優先存儲)"]
        L6_SQLite["SQLite WAL (Primary Local DB)"]
        L6_Files["Local Workspace & Artifact Store"]
        L6_Outbox["Sync Outbox Engine (Append-Only)"]
        L6_Neon["Neon PostgreSQL (Remote Cold Backup)"]
    end

    Layer1 --> Layer2
    Layer2 --> Layer3
    Layer2 --> Layer4
    Layer2 --> Layer5
    Layer3 --> Layer4
    Layer5 --> Layer6
    Layer4 --> Layer6
    Layer2 --> Layer6
    L6_SQLite -.->|Asynchronous Sync| L6_Neon
```

### 2.1 Layer 1 — Interface Layer（介面通訊層）
- **責任**：多入口請求標準化、認證檢核、事件雙向串流推送。
- **介面去依賴**：Core Daemon 提供統一的 REST / SSE 端點（未來擴充 WebSocket），任何介面僅作為客戶端，無權直接繞過 Orchestrator 修改系統狀態。

### 2.2 Layer 2 — Orchestration Layer（調度編排層）
- **責任**：Task / TaskRun / Session 實體解耦、狀態機流轉、CAS Checkpoint 恢復、跨 Worker Handoff 交接。
- **實體職責分離**：
  - `Task`：客觀工作目標，擁有跨 Session 甚至跨日期的獨立生命週期。
  - `TaskRun`：單一 Worker 對 Task 的一次具體執行嘗試（包含重試次數、模型配置、耗費 Token）。
  - `Session`：人機或系統對話連線環境（支援連線掛起、暫停與重新綁定）。

### 2.3 Layer 3 — Intelligence Layer（模型與提示詞層）
- **責任**：Model Profile 管理、動態模型路由、Token 預算調度、Prompt 版本審計。
- **解耦 Model 與 Worker**：
  - 新增 `Model Profile`（模型能力標籤、上下文長度、每千字成本）。
  - 新增 `Worker Model Policy`（Worker 不寫死單一 Model，而是配置優先模型族群與 Fallback 階梯）。
  - API Keys 嚴禁寫入資料庫，由本機環境變數或加密 Keyring 管理。

### 2.4 Layer 4 — Memory Layer（記憶與專案脈絡層）
- **責任**：Project 專案記憶、來源追蹤（Provenance）、三態驗證（candidate / verified / deprecated）、FTS5 全文檢索與語意混合檢索。
- **Memory 與 Execution State 實體分離**：
  - 長期持久化記憶僅保留高價值事實、架構決策與規則。
  - 即時執行狀態（Session State、Tool 原始輸出、Context Snapshot）獨立儲存於暫存區或專屬審計表。

### 2.5 Layer 5 — Execution Layer（執行與工具層）
- **責任**：受控環境工具調用、變更指紋比對、審核中斷點、外部 MCP 代理。
- **核心防護**：檔案系統真實路徑（Realpath）沙盒防穿越、指令白名單（無任意 shell 字串）、Proposal 兩階段核准閘門。

### 2.6 Layer 6 — Persistence Layer（持久化層）
- **責任**：本地優先資料儲存、事務隔離、檔案資產快照、同步 Outbox 與遠端備份。
- **架構原則**：單機以 SQLite WAL 模式為主庫；Neon PostgreSQL 僅作為非同步 Outbox 的遠端備份與冷同步端點。

---

## 3. 核心介面標準契約

### 3.1 TaskManager 介面契約
```typescript
interface ITaskManager {
  createTask(params: {
    projectId: string;
    workspaceId: string;
    ownerId: string;
    title: string;
    goal: string;
    priority?: 'low' | 'normal' | 'high';
    parentTaskId?: string;
  }): Promise<Task>;

  createRun(params: {
    taskId: string;
    workerId: string;
    attemptNumber: number;
    modelProfileId: string;
  }): Promise<TaskRun>;

  transitionTask(taskId: string, targetStatus: TaskStatus, payload?: {
    reason?: string;
    errorSummary?: string;
    resultSummary?: string;
  }): Promise<Task>;
}
```

### 3.2 SessionManager 介面契約
```typescript
interface ISessionManager {
  createSession(params: {
    projectId: string;
    workspaceId: string;
    taskId?: string;
    interfaceType: 'antigravity' | 'vscode' | 'discord' | 'line' | 'desktop';
  }): Promise<Session>;

  bindTaskRun(sessionId: string, runId: string): Promise<void>;
  pauseSession(sessionId: string, reason: string): Promise<Checkpoint>;
  resumeSession(sessionId: string, checkpointId: string): Promise<Session>;
  interruptSession(sessionId: string, error: Error): Promise<void>;
}
```

### 3.3 ContextBudgetManager 介面契約
```typescript
interface IContextBudgetManager {
  assembleContext(params: {
    taskId: string;
    runId: string;
    workerId: string;
    modelProfileId: string;
    tokenBudget: number;
  }): Promise<{
    systemPrompt: string;
    messages: ContextMessage[];
    snapshotId: string;
    totalEstimatedTokens: number;
  }>;
}
```

---

## 4. 關鍵設計原則與約束守則

1. **Core 獨立性**：Today AI Core 必須能在無 GUI、無瀏覽器、無特定 IDE 擴展的無頭主機上啟動並通過全套非 UI 測試。
2. **記憶專案歸屬**：記憶屬於 Project，不屬於 Worker，嚴禁 Worker 維持跨專案不透明的私有長期記憶。
3. **金鑰絕不上雲**：所有 API Keys、本機絕對路徑與機密憑證嚴禁進入 SQLite 資料表或同步至 Neon。
4. **離線優先**：Persistence Layer 在沒有 `DATABASE_URL` 時必須無縫使用 SQLite 執行所有本機核心功能。
