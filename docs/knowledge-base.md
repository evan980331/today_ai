# Knowledge Base — API, Schema and Operation Guide

P6 Knowledge Base 的實作入口：

- Schema：`src/db/migrations/011_p6_knowledge.sql`
- Repositories：`src/db/knowledgeRepositories.js`
- Ingestion：`src/services/knowledge/knowledgeService.js`
- Search：`src/services/knowledge/knowledgeSearchService.js`
- Task context：`src/services/knowledge/knowledgeContextService.js`
- Parsers：`src/services/knowledge/parsers/`
- API：`src/routes/knowledge.js`（掛載於 `/api`，需登入）
- Extension：`vscode-extension/media/js/views/knowledge.js`

架構與限制見 [`docs/strategy/p6-knowledge-base.md`](strategy/p6-knowledge-base.md)。

---

## 1. 啟動與設定

不需要額外服務。預設為純全文檢索：

```bash
npm start
```

| 環境變數 | 預設 | 說明 |
|---|---|---|
| `KNOWLEDGE_EMBEDDING_PROVIDER` | `none` | `none`（純 FTS）或 `fake`（離線 deterministic 向量，測試用） |
| `KNOWLEDGE_EMBEDDING_DIM` | `64` | Fake provider 維度（8–1024） |

> `fake` 不是語意模型；`auto` 模式只在 provider `semantic:true` 時使用 hybrid。
> 目前沒有 Ollama／雲端 embedding 實作，也沒有下載任何模型。

限制：

| 資源 | 上限 |
|---|---|
| 單一檔案 | 4 MiB |
| 手動文字 | 2 MiB |
| PDF 輸入 | 25 MiB；抽取 2,000,000 字元 |
| 目錄匯入 | 200 檔（可調但不能超過 200） |
| 每份文件 chunks | 2,000 |
| 查詢 | 1,000 字元 |
| 搜尋結果 | 100 |
| Context token budget | 100–4,000（Task 預設 800） |

---

## 2. API

所有端點都需要 session cookie；owner 取自 `req.user.username`，client 傳 `ownerId` 會回 400 `KNOWLEDGE_FORBIDDEN`。

### 2.1 狀態

`GET /api/knowledge/status?projectId=...`

```json
{
  "sources": { "pending": 0, "indexing": 0, "ready": 3, "failed": 1, "total": 4 },
  "chunks": 42,
  "tokens": 8100,
  "embeddings": 0,
  "embeddingProvider": { "name": "none", "model": "none", "dimensions": 0, "semantic": false, "available": false },
  "semanticSearch": false
}
```

### 2.2 來源列表

`GET /api/knowledge/sources?workspaceId=&projectId=&status=&limit=50`

```json
{
  "sources": [{
    "sourceId": "kbs_...",
    "name": "guide.md",
    "kind": "file",
    "originType": "workspace",
    "sourcePath": "docs/guide.md",
    "projectId": "proj_...",
    "workspaceId": "ws_...",
    "contentHash": "sha256...",
    "byteSize": 1200,
    "docType": "markdown",
    "status": "ready",
    "errorSummary": null,
    "index": {
      "lexicalStatus": "ready",
      "lexicalVersion": 2,
      "embeddingStatus": "disabled",
      "embeddingProvider": null,
      "embeddingModel": null,
      "embeddingDim": null,
      "chunkCount": 4,
      "errorSummary": null,
      "indexedAt": "2026-12-02T..."
    }
  }]
}
```

### 2.3 匯入 Workspace 檔案

`POST /api/knowledge/sources`

```json
{ "workspaceId": "ws_...", "path": "docs/guide.md", "projectId": "proj_...", "force": false }
```

- `path` 是 Workspace 相對路徑（也可傳 absolute path，但必須在該 Workspace root 內）。
- 成功：`201`；未變更／重複：`200` 且 `skipped:true`。
- 錯誤：`400 KNOWLEDGE_PATH_INVALID`、`KNOWLEDGE_UNSUPPORTED_TYPE`、`KNOWLEDGE_FILE_TOO_LARGE`、`KNOWLEDGE_PARSE_*`、`403 KNOWLEDGE_FORBIDDEN`。

回應：

```json
{
  "skipped": false,
  "duplicate": false,
  "source": { "sourceId": "kbs_...", "status": "ready", "...": "..." },
  "document": { "documentId": "kbd_...", "version": 1, "title": "guide", "docType": "markdown", "charCount": 1200, "tokenEstimate": 310, "contentHash": "..." },
  "chunkCount": 4,
  "embedding": { "status": "disabled", "provider": "none" },
  "duplicateOf": null
}
```

重複內容：

```json
{
  "skipped": true,
  "reason": "duplicate",
  "duplicate": true,
  "duplicateOf": { "sourceId": "kbs_...", "sourceName": "guide.md", "documentId": "kbd_..." },
  "source": { "...": "..." }
}
```

### 2.4 匯入目錄

`POST /api/knowledge/sources/directory`

```json
{ "workspaceId": "ws_...", "path": "docs", "recursive": true, "limit": 200 }
```

回傳 `{ directory, imported[], skipped[], failed[], truncated, limit }`。
會跳過 `node_modules`、`.git`、`dist`、`build`、`.next` 等目錄與 symlink。

### 2.5 新增手動筆記

`POST /api/knowledge/sources/text`

```json
{ "title": "部署注意事項", "content": "# 部署\n\n先跑 migration。", "workspaceId": "ws_...", "docType": "markdown" }
```

`docType` 省略時：內容有 `#` heading 就用 `markdown`，否則 `text`。
筆記原文保存在 `knowledge_sources.raw_text`，供 reindex 使用；API 不回傳原文（避免重複暴露）。

### 2.6 來源詳情／文件／chunks

- `GET /api/knowledge/sources/:sourceId` → source + index + active document
- `GET /api/knowledge/sources/:sourceId/documents?limit=20` → 版本列表（active／superseded）
- `GET /api/knowledge/documents/:documentId/chunks?limit=500` → `{ chunks }`（含 heading、offset、tokenEstimate）

### 2.7 重新索引

`POST /api/knowledge/sources/:sourceId/reindex`

從 `raw_text`（筆記）或 Workspace 檔案重新解析，建立新 document version；舊 chunks/FTS 先清除。
解析失敗會把 source／index state 標為 `failed`，回 4xx，舊的成功版本仍保留（失敗發生在交易前）。

### 2.8 刪除來源

`DELETE /api/knowledge/sources/:sourceId`

```json
{ "sourceId": "kbs_...", "deleted": true, "removed": { "documents": 2, "chunks": 9 } }
```

刪除是硬刪除：source、documents、chunks、FTS、embeddings 全部移除；`knowledge_retrievals` 稽核保留。

### 2.9 搜尋

`POST /api/knowledge/search`

```json
{
  "query": "如何部署 worker",
  "workspaceId": "ws_...",
  "projectId": "proj_...",
  "sourceIds": ["kbs_..."],
  "docTypes": ["markdown"],
  "limit": 20,
  "mode": "auto"
}
```

`mode`：`lexical` / `hybrid` / `auto`（預設）。`sourceIds`、`docTypes` 可省略。

```json
{
  "mode": "lexical",
  "query": "如何部署 worker",
  "results": [{
    "chunkId": "kbc_...",
    "documentId": "kbd_...",
    "sourceId": "kbs_...",
    "sourceName": "guide.md",
    "sourcePath": "docs/guide.md",
    "heading": "Deploy",
    "content": "先跑 migration，再重啟 worker。",
    "snippet": "…先跑 migration…",
    "score": 0.016,
    "lexicalScore": 1,
    "vectorScore": null,
    "citation": {
      "sourceId": "kbs_...", "sourceName": "guide.md", "sourcePath": "docs/guide.md",
      "documentId": "kbd_...", "documentTitle": "guide", "documentVersion": 1,
      "docType": "markdown", "chunkId": "kbc_...", "ordinal": 3,
      "heading": "Deploy", "startOffset": 820, "endOffset": 980
    }
  }],
  "totalCandidates": 1,
  "returnedCount": 1,
  "embeddingProvider": null
}
```

### 2.10 Context

`POST /api/knowledge/context`

```json
{ "query": "如何部署 worker", "workspaceId": "ws_...", "tokenBudget": 800, "limit": 8 }
```

若帶 `taskId`（`task_[0-9a-f]{24}`），改用 `KnowledgeContextService.forTask()`：讀 Task metadata 的 `knowledge` 設定與 Worker 權限。

```json
{
  "context": "<knowledge_context>\n...\n</knowledge_context>",
  "chunks": [{ "label": "K1", "chunkId": "kbc_...", "tokens": 120, "citation": { "...": "..." } }],
  "citations": [{ "label": "K1", "sourceId": "kbs_...", "documentId": "kbd_...", "chunkId": "kbc_...", "heading": "Deploy", "startOffset": 820, "endOffset": 980 }],
  "tokensUsed": 120,
  "returnedCount": 1,
  "totalCandidates": 1,
  "truncated": false,
  "mode": "lexical",
  "tokenBudget": 800,
  "reason": "ok",
  "policy": { "allowed": true, "reason": "allowed", "workerId": "worker_..." }
}
```

`reason` 可能是：`ok`、`no_matches`、`disabled_by_task`、`worker_knowledge_not_allowed`、`worker_disabled`、`worker_not_found`。

### 2.11 檢索稽核

`GET /api/knowledge/retrievals?taskId=&limit=20`

回傳 owner 的 retrieval 記錄（查詢、模式、命中數、token 數、provider）；不含文件全文。

---

## 3. Task metadata 介面

Task 可在建立時（或既有 `metadata_json`）指定知識策略：

```json
{
  "knowledge": {
    "enabled": true,
    "sourceIds": ["kbs_..."]
  }
}
```

- `enabled:false` 或 `mode:"off"` → 不檢索。
- `sourceIds` → 只檢索這些來源（仍需符合 owner/project/workspace）。
- 省略 → 自動依 Task prompt 檢索 owner/project/workspace 範圍。

Worker 必須有 `knowledge.read` 或 `*` tool permission，否則 Task 執行時不注入知識（不會失敗）。

---

## 4. Schema 摘要

### knowledge_sources

| 欄位 | 型別 | 說明 |
|---|---|---|
| `source_id` | TEXT PK | `kbs_<24 hex>` |
| `owner_id` | TEXT NOT NULL | 權限邊界 |
| `project_id` / `workspace_id` | TEXT NULL | FK，刪除時 SET NULL |
| `kind` | TEXT | file / note / directory |
| `origin_type` | TEXT | upload / workspace / note / project |
| `name` | TEXT | 顯示名稱 |
| `source_path` | TEXT NULL | Workspace 相對路徑；筆記為 NULL |
| `content_hash` | TEXT | 來源 bytes SHA-256 |
| `byte_size` / `mime_type` / `doc_type` | | 來源大小與格式 |
| `status` | TEXT | pending / indexing / ready / failed / deleted |
| `error_summary` | TEXT NULL | 最近失敗原因（code: message） |
| `raw_text` | TEXT NULL | 手動筆記原文（不經 API 回傳） |
| `metadata_json` | TEXT | 來源 metadata |
| `created_at` / `updated_at` / `indexed_at` | TEXT | ISO 時間 |

### knowledge_documents

`document_id` PK、`source_id` FK CASCADE、`owner_id`、`title`、`doc_type`、`version`、`content_hash`、`char_count`、`token_estimate`、`status`（active/superseded/deleted）、`metadata_json`、時間。
Partial unique index：每個 source 只有一個 active document。

### knowledge_chunks

`chunk_id` PK、`document_id`／`source_id` FK CASCADE、`owner_id`、`project_id`／`workspace_id`、`ordinal`、`heading`、`content`、`start_offset`、`end_offset`、`token_estimate`、`content_hash`、`metadata_json`、`created_at`。
Unique：`(document_id, ordinal)`。

### knowledge_chunks_fts

FTS5：`chunk_id UNINDEXED, title, heading, content`，`unicode61 remove_diacritics 2`。
CJK 額外寫入 overlapping bigram（與 P3 memory 相同的離線方案）。

### knowledge_index_state

`source_id` PK、`owner_id`、`lexical_status`（pending/ready/failed）、`lexical_version`、`embedding_status`（disabled/pending/ready/failed）、`embedding_provider`／`embedding_model`／`embedding_dim`、`chunk_count`、`error_summary`、`indexed_at`、`updated_at`。

### knowledge_chunk_embeddings

`(chunk_id, provider, model)` PK、`dim`、`vector_json`、`created_at`；chunk 刪除 CASCADE。

### knowledge_retrievals

`retrieval_id` PK、`owner_id`、`project_id`／`workspace_id`／`task_id`、`query`、`mode`、`source_ids_json`、`chunk_count`、`returned_count`、`tokens_used`、`metadata_json`、`created_at`。

---

## 5. 資料生命週期

```
pending → indexing → ready
                  ↘ failed → (reindex) → ready
ready → (內容變更 / reindex) → indexing → ready（document version +1）
任何狀態 → 刪除（source + documents + chunks + FTS + embeddings）
```

- 更新是「新版本」而不是就地改寫：舊 chunks 先刪除，避免搜尋命中舊內容。
- 刪除來源不會刪除 `knowledge_retrievals`（稽核）。
- 知識不會自動寫入 Memory；目前也沒有自動知識萃取。

---

## 6. VS Code Extension 操作

Extension 0.4.0 在既有 Sidebar 新增「知識」分頁（不重做 UI）：

1. 連線 Core 並開啟 Repository（Workspace 會自動綁定）。
2. 切到「知識」：看到來源數、可用數、片段數、索引模式。
3. **匯入 Workspace 檔案**：輸入相對路徑（例如 `docs/guide.md`），Core 解析並索引。
4. **新增筆記**：填標題與內容，直接成為可檢索來源。
5. **搜尋**：輸入查詢，結果顯示 snippet、分數、文件、chunk 與 offset。
6. **查看**：顯示來源資訊與前 20 個 chunk（heading、位移）。
7. **重新索引**：重新解析檔案／筆記，建立新版本。
8. **移除**：modal 確認後硬刪除來源與索引。

所有操作都經 Core HTTP API；Extension 不讀 SQLite、不直接讀 Workspace 檔案、不執行 Worker。

---

## 7. 常見錯誤

| Code | 意義 | 處理 |
|---|---|---|
| `KNOWLEDGE_FORBIDDEN` | 未登入／owner 不符／Workspace 不可存取 | 重新登入或確認 Workspace |
| `KNOWLEDGE_SOURCE_NOT_FOUND` | 來源不存在或不屬於目前 owner | 重新整理列表 |
| `KNOWLEDGE_PATH_INVALID` | traversal、symlink 逃逸或 absolute path 在 Workspace 外 | 使用 Workspace 相對路徑 |
| `KNOWLEDGE_UNSUPPORTED_TYPE` | 副檔名／MIME 沒有 parser | 轉成支援格式 |
| `KNOWLEDGE_PARSE_BINARY` | 內容是二進位 | 不要用文字 parser 匯入 |
| `KNOWLEDGE_PARSE_ENCODING` | 非 UTF-8／UTF-16 文字 | 轉成 UTF-8 |
| `KNOWLEDGE_PARSE_UNSUPPORTED` | PDF 無文字層／加密／parser 不支援 | OCR 或提供文字版 |
| `KNOWLEDGE_PARSE_EMPTY` | 解析後沒有內容 | 確認檔案不是空白 |
| `KNOWLEDGE_FILE_TOO_LARGE` / `KNOWLEDGE_TEXT_TOO_LARGE` | 超過上限 | 切分文件 |
| `KNOWLEDGE_INVALID_QUERY` / `KNOWLEDGE_INVALID_LIMIT` | 查詢或參數不合法 | 依文件調整 |
