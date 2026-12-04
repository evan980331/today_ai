# P5.8 Provider 與 Computer Use／UI Controller 可行性研究

狀態：**研究完成；未接入正式 Worker 執行流程**（2026-11-30）
範圍：現有 Provider Interface、Model Router、Model Lifecycle；Cloud API／Local Runtime／AI App UI 自動化三條路線的比較與建議。

---

## 1. 現有 Provider 介面盤點

| 元件 | 位置 | 現況 |
|---|---|---|
| Model Router | `src/services/worker/modelRouter.js` | Provider-neutral ladder；依序嘗試 `{provider, model, priority}`；支援能力與 VRAM preflight |
| Model Lifecycle | `src/services/engine`（`resourceCoordinator` / `runtimeAdapter`） | 只有「會載入模型」的 provider 才需要 VRAM／lease；Fake 不需要 |
| Worker Registry / Orchestrator | `src/services/worker/*` | owner-scoped worker、taskType／capability 選擇、dispatch 稽核 |
| Runtime Adapter | `src/services/engine/runtimeAdapter.js` | `fake_runtime` 決定性測試 runtime；`opencode --version` 僅探測 CLI，不呼叫模型 |
| Provider 身分 | `test/provider-identity.test.js` | dispatch 記錄 provider／model；不把「已選 Profile」宣稱成「已載入／已推論」 |

現有預設 ladder：`fake`（priority 2）→ `openai`（priority 1，`gpt-4.1-mini`）。實際上只要 `fake` 可用就不會呼叫外部 provider；正式環境需由 operator 設定環境變數與 allowlist。

**重要界線**：目前沒有任何 runtime 真正送出雲端推論請求；所有 P2～P6 驗收均為 Fake Runtime。Provider 只存在於路由與稽核層。

---

## 2. 三條路線比較

| 面向 | Cloud API | Local Runtime | App UI／Computer Use |
|---|---|---|---|
| 整合方式 | HTTPS API、SDK、串流 | 本機 server（如 Ollama／llama.cpp） | 截圖→點擊／輸入，控制已登入的桌面或瀏覽器 App |
| 多輪對話 | 原生 messages／session | 原生 chat endpoint | 需自己維護 UI 狀態與上下文；重置／分支不可控 |
| 長 Prompt | 以 token 計價，可控 | 受 context window 與 VRAM 限制 | 貼上長文易失敗；輸入框與送出鍵不穩定 |
| 回覆擷取 | 結構化 JSON／SSE | 結構化 JSON | 需 OCR／DOM／accessibility tree；格式漂移即壞 |
| 完成判定 | finish_reason／usage | finish_reason | 只能靠畫面文字或 spinner 消失，易誤判 |
| 錯誤恢復 | 明確 HTTP 狀態、retry | 明確錯誤 | 彈窗、驗證碼、更新提示都可能中斷 |
| 逾時 | 可設定、可取消 | 可設定 | 無標準取消；程序可能卡在 UI |
| 成本 | 按 token | 一次性硬體＋電力 | 名義上「已付訂閱」，但見第 3 節條款風險 |
| 服務條款 | 明確允許（API key） | 取決於模型授權 | 高風險：多數消費者條款禁止自動化存取 |
| 可觀測性 | request id／usage | log／metrics | 截圖與座標，難以審計 |
| 正式可用性 | 高 | 中（需硬體與模型管理） | 低（脆弱、不可重現） |

---

## 3. 服務條款風險（關鍵）

- Anthropic Consumer Terms 明確禁止「除透過 API Key 或另有明示允許外，以自動化或非人類方式存取服務（bot、script 等）」。以 UI 自動化操作 Claude 消費者 App 來消耗訂閱額度，屬於被禁止的自動化存取。<https://www.anthropic.com/legal/consumer-terms>
- OpenAI 的 Sign in with ChatGPT Terms 要求：請求必須來自使用者自己控制的 runtime、必須是該已驗證使用者本人的活動或明示授權的自動化、不得把方案分享或轉給他人使用、不得規避用量限制。以共用一組登入憑證驅動多個 Worker 會違反這些條件。<https://openai.com/en-US/policies/sign-in-with-chatgpt-terms>
- 官方支援的自動化路線是 API key，或廠商提供的 agent／computer-use 產品（例如 ChatGPT 桌面版 Computer Use 需使用者逐次授權，且由該產品本身執行，不是外部程式代操）。<https://learn.chatgpt.com/docs/computer-use>

結論：**「用已登入的 AI App UI 消耗既有訂閱額度來當 Worker 模型」不應接入正式流程**。即使技術可行，條款與可審計性都不合格；也不符合本專案「不將未驗證的自動化接入正式 Worker」的規則。

---

## 4. Computer Use 作為「工具」而非「模型來源」

Computer Use 仍值得在 P8 研究，但定位應是 **Worker 的工具（tool）**，不是模型 provider：

- 模型由 Cloud API 或 Local Runtime 提供（有明確授權與計價）。
- Computer Use 只在使用者明示授權的範圍內操作桌面／瀏覽器，並逐步留下截圖與動作紀錄。
- 每次 session 需有明確 allowlist（可控制的 App）、逾時、取消與人工接管點。
- 不得用 Computer Use 代操需要登入的第三方服務以繞過其 API 或條款。

P8 建議順序：Playwright（瀏覽器、可重現）→ Windows Host Control（受控 allowlist）→ 桌面 App UI 自動化（最後）。

---

## 5. 建議

1. **正式 Worker 只使用 Cloud API 或已授權的 Local Runtime**；`fake` 維持測試預設。Provider 選擇仍由 Model Router 的 ladder 與 operator 設定的 env allowlist 決定。
2. **不實作**「登入既有 AI App 以使用訂閱額度」的 provider；不在程式碼、文件或 UI 提供此入口。
3. 若未來要支援 UI 自動化，實作為獨立 tool（`computer_use`），需：明確授權、allowlist、每步截圖、可中止、預設關閉。
4. 成本與配額由 provider 回傳的 usage 記錄到既有 dispatch／run 稽核，不推算。
5. 任何新 provider 上線前，需以真實 API 完成一次可重現的 acceptance，並在 `STATUS_REPORT.md` 區分「已驗證」與「NOT TESTED」。
