# P10 策略：Computer Use 為何這樣做

> 2026-12-04。對應 [`docs/p10-computer-use.md`](../p10-computer-use.md)。

## 1. 問題

「讓 Agent 操作電腦」同時帶來三個風險：權限繞道、不可逆副作用、以及把不可信內容當指令。P10 的目標不是最大化自動化，而是**在既有治理上加入一個可稽核、可中止、可替換的執行面**。

## 2. 方案評估

| 方案 | 優點 | 缺點 | 決定 |
|---|---|---|---|
| Playwright MCP 直接接入 | 生態成熟 | 引入 MCP server 生命週期與額外權限層；與 P9 driver 抽象重疊 | 不採用；改為 Playwright **adapter**（同一 Driver interface） |
| 硬依賴 Playwright | 開箱即用 | 安裝體積大、需要下載瀏覽器、CI 不可 hermetic | 不採用；lazy optional，未安裝時 health 明示 |
| nut.js／robotjs 桌面自動化 | 跨平台 API | 原生模組、編譯負擔、難以在 CI 驗證 | 不採用；Windows 以 PowerShell + consent gate |
| 讓 LLM 直接產生每一步 action | 彈性高 | 不可預測、難以綁定核准、prompt injection 風險最高 | 不採用；plan 必須是結構化資料 |
| 另建 Computer 專用權限表 | 簡單 | 兩套授權權威、容易繞過 | 不採用；沿用 P9 `PermissionBroker` |

## 3. 核心決策

1. **Driver 是可替換介面，不是權限邊界以外的特權**：driver 只能 `execute/ probe/ close`，不碰 DB、不做政策。
2. **Action 必須先過 schema**：未知 action／欄位直接拒絕，避免「用 driver 當萬用執行器」。
3. **核准綁定 fingerprint**：`sha256(driver|action|target|args|scope)`，單次消費；這是「不可重放、不可擴大」的實作方式。
4. **Plan 由呼叫端提供**：P10 不引入 LLM planner，避免把不確定性放進安全邊界。
5. **Desktop 預設關閉**：Windows 真實輸入需要 `allowRealInput` + `consentToken` 雙重 opt-in；測試永遠用 fake。
6. **Artifact 與事件分離**：bytes 只進受控目錄，事件只記引用與 digest；避免 16 KiB payload 與敏感畫面外洩。
7. **Task 狀態仍屬 P2**：session 只記錄自己的進度與 checkpoint；Orchestrator 透過既有 `dispatch()` 派遣 `computer_use` runtime。

## 4. 與 Roadmap 的關係

- P10 前置（P4 權限、P8 治理、P9 event／broker）已完成，因此 P10 沒有新增治理層。
- P11 Autonomous Agent 可直接沿用：`computer_use` 是其中一個 runtime，Kill Switch／核准／checkpoint 即為其安全基底。
- 「隔離 VM 工作站」與「實體緊急中止熱鍵」屬於部署層，未在本階段實作（見文件 NOT TESTED）。

## 5. 已知取捨

- 目前沒有真正的 driver sandbox：Playwright 與 Windows adapter 都在 Core 主機執行程序；隔離依賴部署（容器／VM）。
- 沒有 screenshot OCR 或 a11y tree 解析；action 由結構化 selector／role／座標描述。
- `allowAllDomains` 是明示放寬，預設拒絕所有網域。
- Windows adapter 只覆蓋骨架（screenshot／move／click／type／key），未實作 UIA 元素定位。
