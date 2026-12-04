# P9 生態系策略與來源評估（2026-12-03）

## 目標

讓 Comet 能安全套用到多個 Repository，並讓 Worker／Extension／語音成為可治理的外掛生態，而不是把 Orchestrator 拆散。

## 外部研究與授權

| 來源 | 授權／可用性 | 決策 |
|---|---|---|
| Typeless External Transcript API（`docs.typelessapi.com`） | 專有 API；金鑰 `tls_sk_...`；HTTP 50MB／300s；WSS PCM16；模型 lite／pro／max | 正式接入 P9；只在 Core 端呼叫，金鑰不進瀏覽器／DB 明文 |
| `milind-soni/OpenMausBot` | Apache-2.0（enterprise 例外） | 只參考 Driver Registry、EventBus（per-driver guard＋redaction）、Permission Broker；不 fork |
| `tover0314-w/opentypeless` | MIT；Tauri/Rust＋React、BYOK STT、全域熱鍵 | 自建語音備選架構；Node Core 不搬 Rust shell，先保留 provider 介面 |
| `totec448-spec/chat-on-steroids` | MIT；Electron／MCP、workers、Goal/Loop、人工步驟 | 只抽取 worker context／approval／「step for you」概念，不合併框架 |
| `jc1122/ai_detector` | 未見明確授權 | 不引入；先做可測試 heuristic 分析 Worker |
| `Danny991111/ai-detector`、`houtini-ai/ai-detect` | MIT（替代品） | 列後續研究；不引入 Python／模型 |
| bridge-architect | **找不到可確認的同名 Repo** | 列入待研究，不編造；以內建 Repo bootstrap 覆蓋部分需求 |
| `today_ai` | 本專案前身 | 回收現有程式與文件，不盲目貼回舊碼 |
| Graphify、Open Interpreter、Playwright MCP、CUA、Jarvis 等 | 歷史清單 | 保留「未在本機驗證」標記；P10 再評估 |

## 設計決策

1. **Driver 抽象只決定「怎麼執行」**：Worker 宣告（P4）決定誰可執行；ACP 不能寫 Task／DB 或派遣 Worker。
2. **Canonical Event Stream 是審計與 UI 的即時層**：SQLite 權威、seq、replay、redaction；不是第二個狀態機。
3. **Permission Broker 不建第二套 grant**：MCP 委派 P8；native／ACP 用 Worker `toolPermissions`；待核准只存請求。
4. **語音與 Orchestrator 分離**：VoiceService 只輸出 transcript；音訊不落盤。
5. **Repo bootstrap 以 hash＋TTL＋衝突拒絕＋沙箱**取代任意 clone／install。
6. **Extension 只做相容矩陣與套件簽章驗證**；市集、發佈 PKI、自動安裝不在 P9。

## 與 P10／P11 的界線

- P10 Computer Use：瀏覽器／桌面操作只能是受控 Tool，需白名單、Kill Switch、逐步授權；不得用語音或 ACP 繞過。
- P11 Autonomous Agent：可使用 P9 事件流與 Driver，但不得自行核准 permission、變更權限或跳過 Change Proposal。

## 風險

- ACP 外部程序以目前使用者權限執行，**不是 sandbox**；命令 allowlist 與最小 env 降低但不能消除風險。
- 事件 payload 可能含模型輸出；已 redaction／bounded，但仍不應視為可信。
- Typeless 是專有雲端服務；離線或金鑰失效時必須明確失敗，不回退到未授權 provider。
- Repo 模板可能過時；bootstrap 不自動更新既有檔案。
