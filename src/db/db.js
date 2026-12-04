require('dotenv').config();
const { neon } = require('@neondatabase/serverless');

let sql = null;
function getSql() {
    if (!process.env.DATABASE_URL) {
        return null;
    }
    if (!sql) {
        sql = neon(process.env.DATABASE_URL);
    }
    return sql;
}

// 測試接縫：僅限測試使用，將底層 sql client 指向隔離的測試資料庫。
// 不得在正式環境呼叫；正式環境一律使用 DATABASE_URL。
function _setSqlForTest(client) {
    sql = client;
    return sql;
}

async function initDb() {
    const s = getSql();
    if (!s) {
        console.warn('[DB] DATABASE_URL not set, persistence disabled');
        return;
    }
    try {
        await s`
            CREATE TABLE IF NOT EXISTS chat_logs (
                id BIGSERIAL PRIMARY KEY,
                session_id TEXT DEFAULT 'default',
                role TEXT CHECK (role IN ('user','ai','system')) NOT NULL,
                content TEXT NOT NULL,
                prompt TEXT,
                mcp_tools JSONB,
                latency_ms INT,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        `;
        await s`CREATE INDEX IF NOT EXISTS idx_chat_logs_session_created ON chat_logs (session_id, created_at DESC)`;
        console.log('[DB] chat_logs table ready');
        // P0-3: agent session model. chat_logs stays untouched (backward compatible);
        // agent_sessions tracks lifecycle, owner and workspace linkage.
        await s`
            CREATE TABLE IF NOT EXISTS agent_sessions (
                id TEXT PRIMARY KEY,
                owner TEXT NOT NULL,
                repository TEXT,
                branch TEXT,
                workspace_id TEXT,
                status TEXT CHECK (status IN ('created','running','completed','failed','cancelled')) NOT NULL DEFAULT 'created',
                created_at TIMESTAMPTZ DEFAULT NOW(),
                updated_at TIMESTAMPTZ DEFAULT NOW()
            )
        `;
        await s`CREATE INDEX IF NOT EXISTS idx_agent_sessions_owner_updated ON agent_sessions (owner, updated_at DESC)`;
        console.log('[DB] agent_sessions table ready');
        // Auth sessions for multi-instance deployments (Vercel serverless):
        // only the SHA-256 hash of the cookie token is stored — never the
        // token itself, never any password.
        await s`
            CREATE TABLE IF NOT EXISTS auth_sessions (
                token_hash TEXT PRIMARY KEY,
                username TEXT NOT NULL,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                expires_at TIMESTAMPTZ NOT NULL
            )
        `;
        await s`CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions (expires_at)`;
        console.log('[DB] auth_sessions table ready');
        // Auth users: credentials moved from env to DB (hashed passwords only).
        await s`
            CREATE TABLE IF NOT EXISTS auth_users (
                id TEXT PRIMARY KEY,
                username TEXT NOT NULL UNIQUE,
                password_hash TEXT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `;
        await s`CREATE INDEX IF NOT EXISTS idx_auth_users_username ON auth_users (username)`;
        console.log('[DB] auth_users table ready');
        // P3-1: workspace entity store. Additive table only; existing schemas
        // untouched. session_id+owner scoping enforces per-session isolation;
        // repository is a JSONB identity blob (no clone/checkout here).
        await s`
            CREATE TABLE IF NOT EXISTS workspaces (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                owner TEXT NOT NULL,
                repository JSONB,
                root_path TEXT NOT NULL,
                status TEXT CHECK (status IN ('active','archived')) NOT NULL DEFAULT 'active',
                created_at TIMESTAMPTZ DEFAULT NOW(),
                updated_at TIMESTAMPTZ DEFAULT NOW()
            )
        `;
        await s`CREATE INDEX IF NOT EXISTS idx_workspaces_session_owner ON workspaces (session_id, owner, updated_at DESC)`;
        console.log('[DB] workspaces table ready');
    } catch (e) {
        console.error('[DB] init failed:', e.message);
        // Do not crash server on DB failure
    }
    // LINE Bridge v1: additive tables only; failure here does not crash the server.
    await initLineTables();
}

async function withRetry(fn, retries = 3, baseMs = 200) {
    let lastErr;
    for (let i = 0; i < retries; i++) {
        try {
            return await fn();
        } catch (e) {
            lastErr = e;
            const isRetryable = /503|ECONNRESET|ETIMEDOUT|fetch failed|timeout/i.test(e.message);
            if (!isRetryable || i === retries - 1) throw e;
            const delay = baseMs * Math.pow(2, i);
            console.warn(`[DB] retry ${i + 1}/${retries} after ${delay}ms: ${e.message}`);
            await new Promise(r => setTimeout(r, delay));
        }
    }
    throw lastErr;
}

async function saveLog({ sessionId = 'default', role, content, prompt = null, mcpTools = null, latencyMs = null }) {
    const s = getSql();
    if (!s) return;
    if (!['user', 'ai', 'system'].includes(role)) throw new Error(`Invalid role: ${role}`);
    try {
        await withRetry(() => s`
            INSERT INTO chat_logs (session_id, role, content, prompt, mcp_tools, latency_ms)
            VALUES (${sessionId}, ${role}, ${content}, ${prompt}, ${mcpTools ? JSON.stringify(mcpTools) : null}::jsonb, ${latencyMs})
        `);
    } catch (e) {
        console.error('[DB] saveLog failed:', e.message);
        // Swallow to avoid crashing request
    }
}

async function getSessions(limit = 50) {
    const s = getSql();
    if (!s) return [];
    const safeLimit = Math.min(Math.max(parseInt(limit) || 50, 1), 100);
    return withRetry(() => s`
        SELECT 
            session_id,
            COUNT(*)::int as msg_count,
            MAX(created_at) as updated_at,
            (array_agg(content ORDER BY created_at ASC))[1] as preview,
            (array_agg(role ORDER BY created_at ASC))[1] as first_role
        FROM chat_logs 
        GROUP BY session_id 
        ORDER BY updated_at DESC 
        LIMIT ${safeLimit}
    `);
}

async function getHistory({ sessionId, limit = 50, before = null }) {
    const s = getSql();
    if (!s) return [];
    const safeLimit = Math.min(Math.max(parseInt(limit) || 50, 1), 200);
    if (before) {
        // Validate ISO timestamp
        const d = new Date(before);
        if (isNaN(d.getTime())) throw new Error('Invalid before timestamp');
        return withRetry(() => s`
            SELECT id, session_id, role, content, prompt, mcp_tools, latency_ms, created_at
            FROM chat_logs 
            WHERE session_id = ${sessionId} AND created_at < ${before}::timestamptz 
            ORDER BY created_at ASC LIMIT ${safeLimit}
        `);
    }
    return withRetry(() => s`
        SELECT id, session_id, role, content, prompt, mcp_tools, latency_ms, created_at
        FROM chat_logs 
        WHERE session_id = ${sessionId} 
        ORDER BY created_at ASC LIMIT ${safeLimit}
    `);
}

async function deleteSession(sessionId) {
    const s = getSql();
    if (!s) return;
    if (!sessionId || typeof sessionId !== 'string' || sessionId.length > 128) throw new Error('Invalid sessionId');
    return withRetry(() => s`DELETE FROM chat_logs WHERE session_id = ${sessionId}`);
}

async function ping() {
    const s = getSql();
    if (!s) return false;
    await withRetry(() => s`SELECT 1 as ok`);
    return true;
}

const AGENT_STATUS = ['created', 'running', 'completed', 'failed', 'cancelled'];

async function createAgentSession({ id, owner, repository = null, branch = null, workspaceId = null }) {
    const s = getSql();
    if (!s) return null;
    if (!id || typeof id !== 'string' || id.length > 128) throw new Error('Invalid agent session id');
    if (!owner || typeof owner !== 'string' || owner.length > 256) throw new Error('Invalid agent session owner');
    const rows = await withRetry(() => s`
        INSERT INTO agent_sessions (id, owner, repository, branch, workspace_id, status)
        VALUES (${id}, ${owner}, ${repository}, ${branch}, ${workspaceId}, 'created')
        ON CONFLICT (id) DO NOTHING
        RETURNING id, owner, repository, branch, workspace_id AS "workspaceId", status, created_at AS "createdAt", updated_at AS "updatedAt"
    `);
    return rows[0] || null;
}

async function getAgentSession(id) {
    const s = getSql();
    if (!s) return null;
    const rows = await withRetry(() => s`
        SELECT id, owner, repository, branch, workspace_id AS "workspaceId", status,
               created_at AS "createdAt", updated_at AS "updatedAt"
        FROM agent_sessions WHERE id = ${id}
    `);
    return rows[0] || null;
}

async function updateAgentSessionStatus(id, status) {
    const s = getSql();
    if (!s) return null;
    if (!AGENT_STATUS.includes(status)) throw new Error(`Invalid agent session status: ${status}`);
    const rows = await withRetry(() => s`
        UPDATE agent_sessions SET status = ${status}, updated_at = NOW()
        WHERE id = ${id}
        RETURNING id, owner, repository, branch, workspace_id AS "workspaceId", status,
                  created_at AS "createdAt", updated_at AS "updatedAt"
    `);
    return rows[0] || null;
}

async function listAgentSessions(owner, limit = 50) {
    const s = getSql();
    if (!s) return [];
    const safeLimit = Math.min(Math.max(parseInt(limit) || 50, 1), 100);
    return withRetry(() => s`
        SELECT id, owner, repository, branch, workspace_id AS "workspaceId", status,
               created_at AS "createdAt", updated_at AS "updatedAt"
        FROM agent_sessions WHERE owner = ${owner}
        ORDER BY updated_at DESC LIMIT ${safeLimit}
    `);
}

async function deleteAgentSession(id) {
    const s = getSql();
    if (!s) return;
    if (!id || typeof id !== 'string' || id.length > 128) throw new Error('Invalid agent session id');
    await withRetry(() => s`DELETE FROM agent_sessions WHERE id = ${id}`);
}

async function saveAuthSession({ tokenHash, username, createdAt, expiresAt }) {
    const s = getSql();
    if (!s) return null;
    if (!tokenHash || typeof tokenHash !== 'string' || tokenHash.length > 128) throw new Error('Invalid auth session id');
    if (!username || typeof username !== 'string' || username.length > 256) throw new Error('Invalid auth session owner');
    const rows = await withRetry(() => s`
        INSERT INTO auth_sessions (token_hash, username, created_at, expires_at)
        VALUES (${tokenHash}, ${username}, ${createdAt}, ${expiresAt})
        ON CONFLICT (token_hash) DO UPDATE SET expires_at = EXCLUDED.expires_at
        RETURNING token_hash AS "tokenHash", username,
                  created_at AS "createdAt", expires_at AS "expiresAt"
    `);
    return rows[0] || null;
}

async function findAuthSession(tokenHash) {
    const s = getSql();
    if (!s) return null;
    const rows = await withRetry(() => s`
        SELECT token_hash AS "tokenHash", username,
               created_at AS "createdAt", expires_at AS "expiresAt"
        FROM auth_sessions WHERE token_hash = ${tokenHash}
    `);
    return rows[0] || null;
}

async function deleteAuthSession(tokenHash) {
    const s = getSql();
    if (!s) return;
    if (!tokenHash || typeof tokenHash !== 'string' || tokenHash.length > 128) throw new Error('Invalid auth session id');
    await withRetry(() => s`DELETE FROM auth_sessions WHERE token_hash = ${tokenHash}`);
}

async function findAuthUserByUsername(username) {
    const s = getSql();
    if (!s) return null;
    if (!username || typeof username !== 'string') return null;
    const rows = await withRetry(() => s`
        SELECT id, username, password_hash AS "passwordHash",
               created_at AS "createdAt", updated_at AS "updatedAt"
        FROM auth_users WHERE username = ${username}
    `);
    return rows[0] || null;
}

async function createAuthUser({ id, username, passwordHash }) {
    const s = getSql();
    if (!s) throw new Error('DATABASE_URL not configured');
    if (!username || typeof username !== 'string' || username.length > 256) throw new Error('Invalid username');
    if (!passwordHash || typeof passwordHash !== 'string') throw new Error('Invalid password hash');
    const uid = id || username;
    const rows = await withRetry(() => s`
        INSERT INTO auth_users (id, username, password_hash)
        VALUES (${uid}, ${username}, ${passwordHash})
        ON CONFLICT (username) DO NOTHING
        RETURNING id, username, password_hash AS "passwordHash",
                  created_at AS "createdAt", updated_at AS "updatedAt"
    `);
    return rows[0] || null;
}

async function upsertAuthUser({ username, passwordHash }) {
    const s = getSql();
    if (!s) throw new Error('DATABASE_URL not configured');
    if (!username || typeof username !== 'string' || username.length > 256) throw new Error('Invalid username');
    if (!passwordHash || typeof passwordHash !== 'string') throw new Error('Invalid password hash');
    const rows = await withRetry(() => s`
        INSERT INTO auth_users (id, username, password_hash, updated_at)
        VALUES (${username}, ${username}, ${passwordHash}, NOW())
        ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash, updated_at = NOW()
        RETURNING id, username, password_hash AS "passwordHash",
                  created_at AS "createdAt", updated_at AS "updatedAt"
    `);
    return rows[0] || null;
}

async function countAuthUsers() {
    const s = getSql();
    if (!s) return 0;
    const rows = await withRetry(() => s`SELECT COUNT(*)::int AS count FROM auth_users`);
    return rows[0] ? rows[0].count : 0;
}

async function deleteAuthUser(username) {
    const s = getSql();
    if (!s) return;
    await withRetry(() => s`DELETE FROM auth_users WHERE username = ${username}`);
}

async function createWorkspaceRow({ id, sessionId, owner, repository = null, rootPath, status = 'active' }) {
    const s = getSql();
    if (!s) throw new Error('DATABASE_URL not configured');
    const rows = await withRetry(() => s`
        INSERT INTO workspaces (id, session_id, owner, repository, root_path, status)
        VALUES (${id}, ${sessionId}, ${owner}, ${repository ? JSON.stringify(repository) : null}::jsonb, ${rootPath}, ${status})
        ON CONFLICT (id) DO NOTHING
        RETURNING id, session_id AS "sessionId", owner, repository, root_path AS "rootPath", status,
                  created_at AS "createdAt", updated_at AS "updatedAt"
    `);
    return rows[0] || null;
}

async function getWorkspaceRow(id) {
    const s = getSql();
    if (!s) return null;
    const rows = await withRetry(() => s`
        SELECT id, session_id AS "sessionId", owner, repository, root_path AS "rootPath", status,
               created_at AS "createdAt", updated_at AS "updatedAt"
        FROM workspaces WHERE id = ${id}
    `);
    return rows[0] || null;
}

async function getActiveWorkspaceBySession(sessionId, owner) {
    const s = getSql();
    if (!s) return null;
    const rows = await withRetry(() => s`
        SELECT id, session_id AS "sessionId", owner, repository, root_path AS "rootPath", status,
               created_at AS "createdAt", updated_at AS "updatedAt"
        FROM workspaces WHERE session_id = ${sessionId} AND owner = ${owner} AND status = 'active'
        ORDER BY updated_at DESC LIMIT 1
    `);
    return rows[0] || null;
}

async function getWorkspacesByOwner(owner) {
    const s = getSql();
    if (!s) return [];
    const rows = await withRetry(() => s`
        SELECT id, session_id AS "sessionId", owner, repository, root_path AS "rootPath", status,
               created_at AS "createdAt", updated_at AS "updatedAt"
        FROM workspaces WHERE owner = ${owner}
        ORDER BY updated_at DESC
    `);
    return rows;
}

async function updateWorkspaceRow(id, { repository, status }) {
    const s = getSql();
    if (!s) throw new Error('DATABASE_URL not configured');
    const rows = await withRetry(() => s`
        UPDATE workspaces
        SET repository = COALESCE(${repository !== undefined ? JSON.stringify(repository) : null}::jsonb, repository),
            status = COALESCE(${status !== undefined ? status : null}, status),
            updated_at = NOW()
        WHERE id = ${id}
        RETURNING id, session_id AS "sessionId", owner, repository, root_path AS "rootPath", status,
                  created_at AS "createdAt", updated_at AS "updatedAt"
    `);
    return rows[0] || null;
}

// Test/maintenance cleanup only — the product lifecycle archives, never deletes.
async function deleteWorkspaceRow(id) {
    const s = getSql();
    if (!s) return;
    await withRetry(() => s`DELETE FROM workspaces WHERE id = ${id}`);
}

// ── LINE Bridge v1: additive tables only (no existing schema touched) ──────

// LINE 訊息執行狀態（Agent 生命週期）。
const LINE_EXECUTION_STATUSES = ['pending', 'processing', 'completed', 'failed'];
// LINE 訊息送達狀態（LINE Push 送達生命週期，與 Agent 執行獨立）。
const LINE_DELIVERY_STATUSES = ['pending', 'sent', 'failed', 'exhausted'];
// 向下相容舊程式碼：與 LINE_EXECUTION_STATUSES 相同。
const LINE_MESSAGE_STATUSES = LINE_EXECUTION_STATUSES;
const LINE_DIRECTIONS = ['in', 'out'];

async function initLineTables() {
    const s = getSql();
    if (!s) return;
    try {
        await withRetry(() => s`
            CREATE TABLE IF NOT EXISTS line_messages (
                id TEXT PRIMARY KEY,
                webhook_event_id TEXT UNIQUE NOT NULL,
                direction TEXT CHECK (direction IN ('in','out')) NOT NULL DEFAULT 'in',
                message_type TEXT NOT NULL DEFAULT 'text',
                line_user_id TEXT NOT NULL,
                content TEXT NOT NULL,
                reply_token TEXT,
                reply_text TEXT,
                -- 向下相容：與 execution_status 同步，僅供舊程式碼參考。
                status TEXT CHECK (status IN ('pending','processing','completed','failed')) NOT NULL DEFAULT 'pending',
                -- P0: Agent 執行狀態（pending=尚未執行, processing=執行中, completed=已產出結果, failed=Agent 執行失敗）
                execution_status TEXT CHECK (execution_status IN ('pending','processing','completed','failed')) NOT NULL DEFAULT 'pending',
                -- P0: LINE 送達狀態（pending=待傳送, sent=已送達, failed=傳送失敗可重試, exhausted=達到重試上限需人工處理）
                delivery_status TEXT CHECK (delivery_status IN ('pending','sent','failed','exhausted')) NOT NULL DEFAULT 'pending',
                result_text TEXT,
                error_summary TEXT,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                started_at TIMESTAMPTZ,
                finished_at TIMESTAMPTZ,
                retry_count INT NOT NULL DEFAULT 0,
                connector_id TEXT,
                claimed_at TIMESTAMPTZ,
                lease_expires_at TIMESTAMPTZ
            )
        `);
        // 既有資料庫若為舊版本，加性新增欄位（不刪除、不改動舊欄位）。
        await withRetry(() => s`ALTER TABLE line_messages ADD COLUMN IF NOT EXISTS execution_status TEXT CHECK (execution_status IN ('pending','processing','completed','failed')) NOT NULL DEFAULT 'pending'`);
        await withRetry(() => s`ALTER TABLE line_messages ADD COLUMN IF NOT EXISTS delivery_status TEXT CHECK (delivery_status IN ('pending','sent','failed','exhausted')) NOT NULL DEFAULT 'pending'`);
        await withRetry(() => s`CREATE INDEX IF NOT EXISTS idx_line_messages_status ON line_messages (status)`);
        await withRetry(() => s`CREATE INDEX IF NOT EXISTS idx_line_messages_execution_status ON line_messages (execution_status)`);
        await withRetry(() => s`CREATE INDEX IF NOT EXISTS idx_line_messages_delivery_status ON line_messages (delivery_status)`);
        await withRetry(() => s`CREATE INDEX IF NOT EXISTS idx_line_messages_webhook_event ON line_messages (webhook_event_id)`);
        await withRetry(() => s`CREATE INDEX IF NOT EXISTS idx_line_messages_user ON line_messages (line_user_id)`);
        console.log('[DB] line_messages table ready');

        await withRetry(() => s`
            CREATE TABLE IF NOT EXISTS line_connectors (
                id TEXT PRIMARY KEY,
                status TEXT CHECK (status IN ('online','offline')) NOT NULL DEFAULT 'offline',
                last_seen_at TIMESTAMPTZ DEFAULT NOW(),
                updated_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);
        await withRetry(() => s`CREATE INDEX IF NOT EXISTS idx_line_connectors_status ON line_connectors (status)`);
        console.log('[DB] line_connectors table ready');
    } catch (e) {
        console.error('[DB] line tables init failed:', e.message);
    }
}

function checkLineExecutionStatus(status) {
    if (!LINE_EXECUTION_STATUSES.includes(status)) {
        throw Object.assign(new Error(`invalid line execution status: ${status}`), { status: 400, code: 'LINE_INVALID' });
    }
    return status;
}

function checkLineDeliveryStatus(status) {
    if (!LINE_DELIVERY_STATUSES.includes(status)) {
        throw Object.assign(new Error(`invalid line delivery status: ${status}`), { status: 400, code: 'LINE_INVALID' });
    }
    return status;
}

// 向下相容：status 與 execution_status 保持同步。
function checkLineMessageStatus(status) {
    return checkLineExecutionStatus(status);
}

function checkLineUserId(lineUserId) {
    if (!lineUserId || typeof lineUserId !== 'string' || !lineUserId.trim() || lineUserId.length > 256) {
        throw Object.assign(new Error('line_user_id is required'), { status: 400, code: 'LINE_INVALID' });
    }
    return lineUserId.trim();
}

async function createLineMessage({ id, webhookEventId, lineUserId, content, replyToken, messageType = 'text' }) {
    const s = getSql();
    if (!s) return null;
    if (!id || typeof id !== 'string') throw Object.assign(new Error('id is required'), { status: 400, code: 'LINE_INVALID' });
    if (!webhookEventId || typeof webhookEventId !== 'string') throw Object.assign(new Error('webhookEventId is required'), { status: 400, code: 'LINE_INVALID' });
    checkLineUserId(lineUserId);
    if (typeof content !== 'string' || !content) throw Object.assign(new Error('content is required'), { status: 400, code: 'LINE_INVALID' });
    const who = checkLineUserId(lineUserId);
    const rows = await withRetry(() => s`
        INSERT INTO line_messages
            (id, webhook_event_id, line_user_id, message_type, content, reply_token, status, execution_status, delivery_status)
        VALUES (${id}, ${webhookEventId}, ${who}, ${messageType}, ${content}, ${replyToken || null}, 'pending', 'pending', 'pending')
        ON CONFLICT (webhook_event_id) DO NOTHING
        RETURNING id, webhook_event_id AS "webhookEventId", line_user_id AS "lineUserId", message_type AS "messageType",
                  content, reply_token AS "replyToken", status, execution_status AS "executionStatus", delivery_status AS "deliveryStatus",
                  created_at AS "createdAt", started_at AS "startedAt",
                  finished_at AS "finishedAt", retry_count AS "retryCount", connector_id AS "connectorId",
                  claimed_at AS "claimedAt", lease_expires_at AS "leaseExpiresAt"
    `);
    return rows[0] || null;
}

async function getLineMessageById(id) {
    const s = getSql();
    if (!s) return null;
    if (!id || typeof id !== 'string') return null;
    const rows = await withRetry(() => s`
        SELECT id, webhook_event_id AS "webhookEventId", line_user_id AS "lineUserId", message_type AS "messageType",
               content, reply_token AS "replyToken", reply_text AS "replyText", status, execution_status AS "executionStatus", delivery_status AS "deliveryStatus",
               result_text AS "resultText", error_summary AS "errorSummary", created_at AS "createdAt", started_at AS "startedAt",
               finished_at AS "finishedAt", retry_count AS "retryCount", connector_id AS "connectorId",
               claimed_at AS "claimedAt", lease_expires_at AS "leaseExpiresAt"
        FROM line_messages WHERE id = ${id}
    `);
    return rows[0] || null;
}

async function getLineMessageByWebhookEventId(webhookEventId) {
    const s = getSql();
    if (!s) return null;
    if (!webhookEventId || typeof webhookEventId !== 'string') return null;
    const rows = await withRetry(() => s`
        SELECT id, webhook_event_id AS "webhookEventId", line_user_id AS "lineUserId", message_type AS "messageType",
               content, reply_token AS "replyToken", status, created_at AS "createdAt"
        FROM line_messages WHERE webhook_event_id = ${webhookEventId}
    `);
    return rows[0] || null;
}

// Atomic claim: exactly one connector can transition a claimable message.
// Claimable conditions:
//   1. execution_status = 'pending'  (Agent 尚未執行)
//   2. execution_status = 'processing' AND lease expired  (Connector 崩潰恢復)
//   3. execution_status = 'completed' AND delivery_status = 'failed' AND retry_count < max AND lease expired/NULL  (LINE 推送重試，不重跑 Agent)
// FOR UPDATE SKIP LOCKED 確保併發領取不會取得同一列。整個操作在交易內執行，
// 鎖定於 UPDATE 完成時自動釋放（autocommit），但列已改為 processing/所屬 connector，
// 因此第二個領取不會重複取得。
async function claimLineMessage({ connectorId, now, leaseMs }) {
    const s = getSql();
    if (!s) return null;
    if (!connectorId || typeof connectorId !== 'string') throw Object.assign(new Error('connectorId is required'), { status: 400, code: 'LINE_INVALID' });
    const nowIso = new Date(now).toISOString();
    const leaseIso = new Date(now + leaseMs).toISOString();
    const maxRetry = 3;
    try {
        const rows = await withRetry(() => s.transaction(async (tx) => {
            const res = await tx`
                UPDATE line_messages AS m
                SET execution_status = 'processing', status = 'processing',
                    connector_id = ${connectorId}, claimed_at = ${nowIso}::timestamptz,
                    lease_expires_at = ${leaseIso}::timestamptz, updated_at = NOW()
                WHERE m.id IN (
                    SELECT id FROM line_messages
                    WHERE (execution_status = 'pending')
                       OR (execution_status = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ${nowIso}::timestamptz)
                       OR (execution_status = 'completed' AND delivery_status = 'failed'
                           AND retry_count < ${maxRetry}
                           AND (lease_expires_at IS NULL OR lease_expires_at <= ${nowIso}::timestamptz))
                    ORDER BY created_at ASC
                    LIMIT 1
                    FOR UPDATE SKIP LOCKED
                )
                RETURNING id, webhook_event_id AS "webhookEventId", line_user_id AS "lineUserId", message_type AS "messageType",
                          content, reply_token AS "replyToken", status, execution_status AS "executionStatus", delivery_status AS "deliveryStatus",
                          result_text AS "resultText", error_summary AS "errorSummary", created_at AS "createdAt", started_at AS "startedAt",
                          finished_at AS "finishedAt", retry_count AS "retryCount", connector_id AS "connectorId",
                          claimed_at AS "claimedAt", lease_expires_at AS "leaseExpiresAt"
            `;
            return res;
        }));
        return rows[0] || null;
    } catch (e) {
        // SQL 錯誤不得靜黙轉成成功：向上拋出，讓呼叫者（Connector）記錄並退避。
        console.error(`[DB] claimLineMessage failed: ${e.message}`);
        throw e;
    }
}

// 報告 Agent 執行結果（成功或失敗）。呼叫者必須仍持有有效租約（connector_id 相符
// 且 lease 未過期），否則舊 Connector 不得覆蓋新 Connector 的結果。
// connector_id 在送達 terminal 狀態前保留，以便追蹤誰負責 LINE 推送。
// 重複的 complete/fail（已為相同 terminal 狀態）會回傳目前列，不視為錯誤（冪等）。
async function releaseLineMessage({ id, connectorId, executionStatus, resultText = null, errorSummary = null, now }) {
    const s = getSql();
    if (!s) return null;
    checkLineExecutionStatus(executionStatus);
    if (!id || typeof id !== 'string') throw Object.assign(new Error('id is required'), { status: 400, code: 'LINE_INVALID' });
    if (!connectorId || typeof connectorId !== 'string') throw Object.assign(new Error('connectorId is required'), { status: 400, code: 'LINE_INVALID' });
    const nowIso = new Date(now).toISOString();
    const isCompleted = executionStatus === 'completed';
    const isFailed = executionStatus === 'failed';
    const rows = await withRetry(() => s`
        UPDATE line_messages
        SET execution_status = ${executionStatus}, status = ${executionStatus},
            claimed_at = NULL,
            lease_expires_at = NULL,
            started_at = CASE WHEN ${executionStatus} = 'processing' AND started_at IS NULL THEN ${nowIso}::timestamptz ELSE started_at END,
            finished_at = CASE WHEN ${isCompleted} OR ${isFailed} THEN ${nowIso}::timestamptz ELSE finished_at END,
            result_text = COALESCE(${resultText !== null ? resultText : null}::text, result_text),
            error_summary = COALESCE(${errorSummary !== null ? errorSummary : null}::text, error_summary),
            retry_count = CASE WHEN ${isFailed} THEN retry_count + 1 ELSE retry_count END,
            updated_at = NOW()
        WHERE id = ${id} AND connector_id = ${connectorId}
          AND (
            execution_status IN ('processing','failed')
            OR (execution_status = 'completed' AND delivery_status = 'pending')
          )
        RETURNING id, webhook_event_id AS "webhookEventId", line_user_id AS "lineUserId", status, execution_status AS "executionStatus",
                  delivery_status AS "deliveryStatus", result_text AS "resultText", error_summary AS "errorSummary",
                  retry_count AS "retryCount", finished_at AS "finishedAt"
    `);
    return rows[0] || null;
}

// 報告 Agent 執行成功，進入「結果待送送 LINE」狀態（delivery_status = pending）。
// Connector 隨後呼叫 markPushSent / markPushFailed 處理送達。
async function reportExecutionCompleted({ id, connectorId, resultText, now }) {
    return releaseLineMessage({ id, connectorId, executionStatus: 'completed', resultText, now });
}

// 報告 Agent 執行失敗（真正的 Agent 錯誤，與 LINE 送達失敗分類不同）。
async function reportExecutionFailed({ id, connectorId, errorSummary, now }) {
    return releaseLineMessage({ id, connectorId, executionStatus: 'failed', errorSummary, now });
}

// 將已完成但 LINE 推送失敗的訊息標記為 delivery_status = failed（可重試）。
// 僅重試推送，永不重新執行 Agent。呼叫者需持有 connector_id。
// 接受 delivery_status = 'pending'（首次推送失敗）或 'failed'（重試再失敗）。
// 結果保留於 result_text，不會遺失。
async function markLinePushFailed({ id, connectorId, errorSummary, now }) {
    const s = getSql();
    if (!s) return null;
    if (!id || typeof id !== 'string') throw Object.assign(new Error('id is required'), { status: 400, code: 'LINE_INVALID' });
    if (!connectorId || typeof connectorId !== 'string') throw Object.assign(new Error('connectorId is required'), { status: 400, code: 'LINE_INVALID' });
    const nowIso = new Date(now).toISOString();
    const maxRetry = 3;
    // retry_count < maxRetry - 1：本次失敗後尚未達上限，保持 failed 可繼續重試；
    // 若本次失敗後 retry_count 會達到 maxRetry，則直接標記 exhausted。
    const rows = await withRetry(() => s`
        UPDATE line_messages
        SET delivery_status = CASE WHEN retry_count >= ${maxRetry - 1} THEN 'exhausted' ELSE 'failed' END,
            error_summary = COALESCE(${errorSummary || null}::text, error_summary),
            retry_count = retry_count + 1,
            finished_at = CASE WHEN retry_count >= ${maxRetry - 1} THEN ${nowIso}::timestamptz ELSE finished_at END,
            updated_at = NOW()
        WHERE id = ${id} AND connector_id = ${connectorId}
          AND execution_status = 'completed' AND delivery_status IN ('pending','failed')
          AND retry_count < ${maxRetry}
        RETURNING id, webhook_event_id AS "webhookEventId", line_user_id AS "lineUserId", status, execution_status AS "executionStatus",
                  delivery_status AS "deliveryStatus", result_text AS "resultText", error_summary AS "errorSummary",
                  retry_count AS "retryCount", finished_at AS "finishedAt"
    `);
    return rows[0] || null;
}

// 將推送失敗且達到重試上限的訊息標記為 exhausted（需人工處理）。
async function markLinePushExhausted({ id, connectorId, errorSummary, now }) {
    const s = getSql();
    if (!s) return null;
    if (!id || typeof id !== 'string') throw Object.assign(new Error('id is required'), { status: 400, code: 'LINE_INVALID' });
    if (!connectorId || typeof connectorId !== 'string') throw Object.assign(new Error('connectorId is required'), { status: 400, code: 'LINE_INVALID' });
    const nowIso = new Date(now).toISOString();
    const maxRetry = 3;
    const rows = await withRetry(() => s`
        UPDATE line_messages
        SET delivery_status = 'exhausted',
            error_summary = COALESCE(${errorSummary || null}::text, error_summary),
            retry_count = retry_count + 1,
            updated_at = NOW()
        WHERE id = ${id} AND connector_id = ${connectorId}
          AND execution_status = 'completed' AND delivery_status = 'failed'
          AND retry_count >= ${maxRetry}
        RETURNING id, webhook_event_id AS "webhookEventId", line_user_id AS "lineUserId", status, execution_status AS "executionStatus",
                  delivery_status AS "deliveryStatus", result_text AS "resultText", error_summary AS "errorSummary",
                  retry_count AS "retryCount", finished_at AS "finishedAt"
    `);
    return rows[0] || null;
}

// 標記 LINE 推送成功，delivery_status = sent，釋放 connector_id 與租約。
// 接受 delivery_status = 'pending'（首次推送成功）或 'failed'（重試成功）。
async function markLinePushSent({ id, connectorId, now }) {
    const s = getSql();
    if (!s) return null;
    if (!id || typeof id !== 'string') throw Object.assign(new Error('id is required'), { status: 400, code: 'LINE_INVALID' });
    if (!connectorId || typeof connectorId !== 'string') throw Object.assign(new Error('connectorId is required'), { status: 400, code: 'LINE_INVALID' });
    const nowIso = new Date(now).toISOString();
    const rows = await withRetry(() => s`
        UPDATE line_messages
        SET delivery_status = 'sent',
            connector_id = NULL,
            claimed_at = NULL,
            lease_expires_at = NULL,
            finished_at = ${nowIso}::timestamptz,
            updated_at = NOW()
        WHERE id = ${id} AND connector_id = ${connectorId}
          AND execution_status = 'completed' AND delivery_status IN ('pending','failed')
        RETURNING id, webhook_event_id AS "webhookEventId", line_user_id AS "lineUserId", status, execution_status AS "executionStatus",
                  delivery_status AS "deliveryStatus", result_text AS "resultText", finished_at AS "finishedAt"
    `);
    return rows[0] || null;
}

// 標記「結果或錯誤」已成功送達 LINE，delivery_status = sent。
// 適用於 execution_status = completed（結果）或 failed（錯誤摘要）的訊息，
// 釋放 connector_id 與租約。
async function markLineDeliverySent({ id, connectorId, now }) {
    const s = getSql();
    if (!s) return null;
    if (!id || typeof id !== 'string') throw Object.assign(new Error('id is required'), { status: 400, code: 'LINE_INVALID' });
    if (!connectorId || typeof connectorId !== 'string') throw Object.assign(new Error('connectorId is required'), { status: 400, code: 'LINE_INVALID' });
    const nowIso = new Date(now).toISOString();
    const rows = await withRetry(() => s`
        UPDATE line_messages
        SET delivery_status = 'sent',
            connector_id = NULL,
            claimed_at = NULL,
            lease_expires_at = NULL,
            finished_at = ${nowIso}::timestamptz,
            updated_at = NOW()
        WHERE id = ${id} AND connector_id = ${connectorId}
          AND execution_status IN ('completed','failed') AND delivery_status = 'pending'
        RETURNING id, webhook_event_id AS "webhookEventId", line_user_id AS "lineUserId", status, execution_status AS "executionStatus",
                  delivery_status AS "deliveryStatus", result_text AS "resultText", finished_at AS "finishedAt"
    `);
    return rows[0] || null;
}

// 續租：僅在 connector_id 相符且 lease 未過期時延長 lease_expires_at。
// 長任務執行期間由 Connector 定期呼叫，避免固定期限導致重複領取。
async function renewLineLease({ id, connectorId, leaseMs, now }) {
    const s = getSql();
    if (!s) return null;
    if (!id || typeof id !== 'string') throw Object.assign(new Error('id is required'), { status: 400, code: 'LINE_INVALID' });
    if (!connectorId || typeof connectorId !== 'string') throw Object.assign(new Error('connectorId is required'), { status: 400, code: 'LINE_INVALID' });
    const nowIso = new Date(now).toISOString();
    const leaseIso = new Date(now + leaseMs).toISOString();
    const rows = await withRetry(() => s`
        UPDATE line_messages
        SET lease_expires_at = ${leaseIso}::timestamptz, updated_at = NOW()
        WHERE id = ${id} AND connector_id = ${connectorId}
          AND execution_status = 'processing'
          AND lease_expires_at IS NOT NULL AND lease_expires_at > ${nowIso}::timestamptz
        RETURNING id, lease_expires_at AS "leaseExpiresAt"
    `);
    return rows[0] || null;
}

// Flip a completed row back to retryable 'failed' after a LINE push failure.
// The connector that just completed the message reports this; result_text is
// preserved so a re-claim retries only the push, never re-runs the Agent.
async function markLinePushFailed({ id, connectorId, errorSummary, now }) {
    const s = getSql();
    if (!s) return null;
    if (!id || typeof id !== 'string') throw Object.assign(new Error('id is required'), { status: 400, code: 'LINE_INVALID' });
    if (!connectorId || typeof connectorId !== 'string') throw Object.assign(new Error('connectorId is required'), { status: 400, code: 'LINE_INVALID' });
    const nowIso = new Date(now).toISOString();
    const rows = await withRetry(() => s`
        UPDATE line_messages
        SET status = 'failed',
            connector_id = NULL,
            claimed_at = NULL,
            lease_expires_at = NULL,
            error_summary = COALESCE(${errorSummary || null}::text, error_summary),
            retry_count = retry_count + 1,
            updated_at = NOW()
        WHERE id = ${id} AND status = 'completed'
        RETURNING id, webhook_event_id AS "webhookEventId", line_user_id AS "lineUserId", status,
                  result_text AS "resultText", error_summary AS "errorSummary", retry_count AS "retryCount",
                  finished_at AS "finishedAt"
    `);
    return rows[0] || null;
}

async function listLineMessages({ status = null, lineUserId = null, limit = 50 } = {}) {
    const s = getSql();
    if (!s) return [];
    if (status !== null) checkLineMessageStatus(status);
    const safeLimit = Math.min(Math.max(parseInt(limit) || 50, 1), 200);
    const conds = [];
    if (status !== null) conds.push(`status = ${status}`);
    if (lineUserId !== null) { checkLineUserId(lineUserId); conds.push(`line_user_id = ${lineUserId}`); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const rows = await withRetry(() => s`
        SELECT id, webhook_event_id AS "webhookEventId", line_user_id AS "lineUserId", message_type AS "messageType",
               content, status, execution_status AS "executionStatus", delivery_status AS "deliveryStatus",
               created_at AS "createdAt", started_at AS "startedAt",
               finished_at AS "finishedAt", retry_count AS "retryCount", connector_id AS "connectorId"
        FROM line_messages ${where}
        ORDER BY created_at DESC
        LIMIT ${safeLimit}
    `);
    return rows.map((r) => r);
}

async function upsertLineConnector({ id, status = 'online' }) {
    const s = getSql();
    if (!s) return null;
    if (!id || typeof id !== 'string') throw Object.assign(new Error('connector id is required'), { status: 400, code: 'LINE_INVALID' });
    if (status !== 'online' && status !== 'offline') {
        throw Object.assign(new Error(`invalid connector status: ${status}`), { status: 400, code: 'LINE_INVALID' });
    }
    const nowIso = new Date().toISOString();
    const rows = await withRetry(() => s`
        INSERT INTO line_connectors (id, status, last_seen_at, updated_at)
        VALUES (${id}, ${status}, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
        ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, last_seen_at = EXCLUDED.last_seen_at, updated_at = NOW()
        RETURNING id, status, last_seen_at AS "lastSeenAt", updated_at AS "updatedAt"
    `);
    return rows[0] || null;
}

async function getLineConnectorStatus(id) {
    const s = getSql();
    if (!s) return null;
    if (!id || typeof id !== 'string') return null;
    const rows = await withRetry(() => s`
        SELECT id, status, last_seen_at AS "lastSeenAt", updated_at AS "updatedAt"
        FROM line_connectors WHERE id = ${id}
    `);
    return rows[0] || null;
}

// Extend initDb to create LINE tables (additive, safe when DATABASE_URL set).

module.exports = {
    getSql, initDb, _setSqlForTest, saveLog, getSessions, getHistory, deleteSession, ping, withRetry,
    AGENT_STATUS, createAgentSession, getAgentSession, updateAgentSessionStatus,
    listAgentSessions, deleteAgentSession,
    saveAuthSession, findAuthSession, deleteAuthSession,
    findAuthUserByUsername, createAuthUser, upsertAuthUser, countAuthUsers, deleteAuthUser,
    createWorkspaceRow, getWorkspaceRow, getActiveWorkspaceBySession, getWorkspacesByOwner, updateWorkspaceRow, deleteWorkspaceRow,
    LINE_MESSAGE_STATUSES,
    LINE_EXECUTION_STATUSES,
    LINE_DELIVERY_STATUSES,
    createLineMessage, getLineMessageById, getLineMessageByWebhookEventId, claimLineMessage,
    releaseLineMessage, reportExecutionCompleted, reportExecutionFailed,
    markLinePushFailed, markLinePushExhausted, markLinePushSent, markLineDeliverySent, renewLineLease,
    listLineMessages, upsertLineConnector, getLineConnectorStatus
};
