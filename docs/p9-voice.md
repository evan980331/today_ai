# P9 語音輸入（Typeless／Fake STT）

> 音訊不落盤、金鑰只在 Core、transcript 預設不保存。真實 Typeless API 金鑰與真人麥克風屬 **NOT TESTED**。

## 分層

```
Browser / VS Code  ── audio/webm ──►  POST /api/voice/transcribe（Core）
                                            │
                                     VoiceService
                                      ├─ provider registry
                                      ├─ TypelessProvider（HTTPS，只在 Core）
                                      └─ FakeProvider（測試／離線）
                                            │
                                      transcript（回傳，不進 Orchestrator）
```

語音層不 import Orchestrator、Task 或 Agent；只輸出 transcript，由既有 Chat／Task 指令流程使用。

## 設定與憑證

- `GET /api/voice/status`：provider、model、mode、Typeless `configured`／fingerprint、模型與格式、上限。
- `PUT /api/voice/config`：`provider`（fake／typeless）、`model`（fake-model 或 `typeless-1.0-lite|pro|max`）、`mode`（dictate／task）、`storeTranscript`、`language`。
- `PUT /api/voice/credential`：只接受 `tls_sk_...`；以 P8 `SecretStore` AES-256-GCM 加密後寫 `voice_credentials`，回應只有 fingerprint。
- `DELETE /api/voice/credential?provider=typeless`。
- 音訊不寫檔、不進 SQLite；`voice_sessions` 只存狀態、時長、可選 transcript 與錯誤碼。

## API 與限制

`POST /api/voice/transcribe`：

- raw body，content-type 白名單（wav／ogg／webm／octet-stream），上限 25 MiB（route raw limit 26 MB）。
- 使用既有 `chatLimiter`；錯誤碼：`VOICE_AUDIO_REQUIRED`、`VOICE_AUDIO_TOO_LARGE`、`VOICE_FORMAT_UNSUPPORTED`、`VOICE_CREDENTIAL_REQUIRED`、`VOICE_DISABLED`、`VOICE_FAILED`。
- Typeless 呼叫只在 Core 端發生；瀏覽器與 Extension 永遠看不到金鑰。

## 用戶端

- Web：`public/app.js` 的 `toggleVoiceDictation()`，MediaRecorder（webm/opus）→ raw POST → transcript 插入 `#chat-input`。
- VS Code 0.7.0：Chat 麥克風按鈕；`comet.voice.dictate`（`Ctrl+Alt+V`／`Cmd+Alt+V`）開啟錄音；音訊以 base64 經 allowlist 訊息送到 Extension host，再由 host 以 raw HTTP 送 Core。Extension state 不保存音訊或金鑰。
- Typeless 金鑰只透過 password input prompt；不寫入 webview state／settings／log。

## 研究與邊界

| 方案 | 授權 | 決策 |
|---|---|---|
| Typeless External Transcript API | 專有 API（`docs.typelessapi.com`） | P9 正式接入；Core 端呼叫 |
| OpenTypeless | MIT（Tauri/Rust＋React、BYOK STT、全域熱鍵） | 自建語音備選架構；Node Core 不搬 Rust shell |
| 本機 Whisper | 未實作 | 保留 provider 介面，未來可加 |

跨任意應用的語音插入需原生 helper；P9 只交付 Comet Web、Task 指令、VS Code 面板與 Core API，不假稱完成全系統插入。

## 測試

- Fake STT：transcript、預設不保存、owner 隔離、音訊上限、provider 失敗寫 failed session。
- 金鑰：DB 密文不含明文、status 不回傳明文、格式錯誤拒絕。
- 真實 Typeless 網路呼叫、真人麥克風、Windows 全域熱鍵 **NOT TESTED**。
