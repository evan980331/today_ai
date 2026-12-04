// LINE Bridge v1 — Relay layer.
//
// Responsibilities:
//   - Verify LINE webhook signatures over the RAW request body (never the
//     re-parsed/re-serialized JSON).
//   - Ingest supported webhook events into the message queue with
//     webhookEventId de-duplication and LINE user allowlist enforcement.
//   - Atomically claim the next pending message for a local Connector
//     (FOR UPDATE SKIP LOCKED on Postgres; single-threaded sync on memory).
//   - Track completion/failure with retry counters so results are never
//     silently lost (push failures fall back to a claimable 'failed' row).
//   - Connector heartbeat / online status.
//
// This layer knows nothing about the Agent. It only moves LINE <-> queue.
// Agent execution is the Local Connector's job via agentOrchestrator.

const crypto = require('crypto');
const db = require('../db/db');
const {
    LINE_EXECUTION_STATUSES,
    LINE_DELIVERY_STATUSES
} = db;

const MESSAGE_TYPE_TEXT = 'text';
const EVENT_MESSAGE = 'message';
const ACK_TEXT = '已收到，正在處理';
const DEFAULT_LEASE_MS = 60 * 1000; // one minute claim lease
const DEFAULT_POLL_MS = 5000;
const MAX_RETRY = 3;
const LEASE_RENEW_INTERVAL_MS = 20 * 1000; // 長任務期間每 20 秒續租一次

function relayError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function now() {
    return Date.now();
}

function parseAllowedUsers(raw) {
    if (!raw || typeof raw !== 'string') return new Set();
    return new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
}

function isSignatureValid(rawBody, channelSecret, signature) {
    if (!channelSecret || typeof channelSecret !== 'string' || !channelSecret.trim()) {
        return false;
    }
    if (!signature || typeof signature !== 'string') return false;
    const expected = crypto
        .createHmac('sha256', channelSecret)
        .update(rawBody, 'utf8')
        .digest('base64');
    // Constant-time comparison to avoid timing oracle on the secret.
    try {
        return crypto.timingSafeEqual(Buffer.from(signature, 'utf8'), Buffer.from(expected, 'utf8'));
    } catch {
        return signature === expected;
    }
}

// ───────────────────────── Memory store (test/dev fallback) ────────────────

class MemoryLineStore {
    constructor() {
        this.byId = new Map(); // id -> row
        this.byEvent = new Map(); // webhookEventId -> id
        this.connectors = new Map(); // connectorId -> {status, lastSeenAt, updatedAt}
    }
    _clone(row) {
        return row ? { ...row } : null;
    }
    async createLineMessage({ id, webhookEventId, lineUserId, content, replyToken, messageType = 'text' }) {
        if (this.byEvent.has(webhookEventId)) return null;
        const row = {
            id, webhookEventId, lineUserId, messageType, content, replyToken: replyToken || null,
            replyText: null,
            status: 'pending', executionStatus: 'pending', deliveryStatus: 'pending',
            resultText: null, errorSummary: null,
            createdAt: new Date().toISOString(), startedAt: null, finishedAt: null,
            retryCount: 0, connectorId: null, claimedAt: null, leaseExpiresAt: null
        };
        this.byId.set(id, row);
        this.byEvent.set(webhookEventId, id);
        return this._clone(row);
    }
    async getLineMessageById(id) {
        return this._clone(this.byId.get(id) || null);
    }
    async getLineMessageByWebhookEventId(webhookEventId) {
        const id = this.byEvent.get(webhookEventId);
        if (!id) return null;
        return this._clone(this.byId.get(id) || null);
    }
    // Atomic claim under JS single-threaded semantics: select + mutate is
    // synchronous (no awaits between), so concurrent callers interleave at
    // await boundaries only — there are none in this critical section.
    // Claimable:
    //   1. executionStatus = 'pending' (Agent 尚未執行)
    //   2. executionStatus = 'processing' AND lease expired (Connector 崩潰恢復)
    //   3. executionStatus = 'completed' AND deliveryStatus = 'failed' AND retryCount < MAX_RETRY AND lease expired/NULL (LINE 推送重試，不重跑 Agent)
    async claimLineMessage({ connectorId, now: nowMs, leaseMs }) {
        const nowIso = new Date(nowMs).toISOString();
        const leaseIso = new Date(nowMs + leaseMs).toISOString();
        let best = null;
        for (const row of this.byId.values()) {
            const leaseExpired = !row.leaseExpiresAt || new Date(row.leaseExpiresAt).getTime() <= nowMs;
            const reclaimable =
                row.executionStatus === 'pending' ||
                (row.executionStatus === 'processing' && row.leaseExpiresAt && leaseExpired) ||
                (row.executionStatus === 'completed' && row.deliveryStatus === 'failed' && row.retryCount < MAX_RETRY && leaseExpired);
            if (!reclaimable) continue;
            if (!best || new Date(row.createdAt).getTime() < new Date(best.createdAt).getTime()) best = row;
        }
        if (!best) return null;
        best.executionStatus = 'processing';
        best.status = 'processing';
        best.connectorId = connectorId;
        best.claimedAt = nowIso;
        best.leaseExpiresAt = leaseIso;
        return this._clone(best);
    }
    // 報告 Agent 執行結果。必須由持有有效租約的 connector 呼叫（connector_id 相符且
    // 行在 processing/failed 中，或已為 completed+pending 的冪等重複回報），舊 Connector
    // 不得覆蓋新結果。connector_id 在送達 terminal 狀態前保留。
    async releaseLineMessage({ id, connectorId, executionStatus, resultText = null, errorSummary = null, now: nowMs }) {
        const row = this.byId.get(id);
        if (!row || row.connectorId !== connectorId) return null;
        // 冪等：若已為相同 terminal 狀態且 connector_id 相符，回傳目前列。
        if (row.executionStatus === executionStatus && row.executionStatus !== 'processing' && row.executionStatus !== 'failed') {
            return this._clone(row);
        }
        if (row.executionStatus !== 'processing' && row.executionStatus !== 'failed') return null;
        const nowIso = new Date(nowMs).toISOString();
        const isCompleted = executionStatus === 'completed';
        const isFailed = executionStatus === 'failed';
        row.executionStatus = executionStatus;
        row.status = executionStatus;
        // connector_id 保留，不在此處清除（送達 terminal 時才由 markPushSent/exhausted 清除）。
        row.claimedAt = null;
        row.leaseExpiresAt = null;
        if (executionStatus === 'processing' && !row.startedAt) row.startedAt = nowIso;
        if (isCompleted || isFailed) row.finishedAt = nowIso;
        if (resultText !== null) row.resultText = resultText;
        if (errorSummary !== null) row.errorSummary = errorSummary;
        if (isFailed) row.retryCount += 1;
        return this._clone(row);
    }
    async reportExecutionCompleted({ id, connectorId, resultText, now: nowMs }) {
        return this.releaseLineMessage({ id, connectorId, executionStatus: 'completed', resultText, now: nowMs });
    }
    async reportExecutionFailed({ id, connectorId, errorSummary, now: nowMs }) {
        return this.releaseLineMessage({ id, connectorId, executionStatus: 'failed', errorSummary, now: nowMs });
    }
    // 推送失敗：僅標記 delivery_status = failed（可重試），不重跑 Agent。
    // 接受 delivery_status = 'pending'（首次推送失敗）或 'failed'（重試再失敗）。
    // 呼叫者需持有 connector_id。
    async markPushFailed({ id, connectorId, errorSummary, now: nowMs }) {
        const row = this.byId.get(id);
        if (!row || row.connectorId !== connectorId || row.executionStatus !== 'completed' || !(['pending','failed'].includes(row.deliveryStatus))) return null;
        if (row.retryCount >= MAX_RETRY) return null; // 已達上限，應由 markLinePushExhausted 處理
        const nowIso = new Date(nowMs).toISOString();
        // 本次失敗後 retry_count 會達到 MAX_RETRY，直接標記 exhausted
        if (row.retryCount + 1 >= MAX_RETRY) {
            row.deliveryStatus = 'exhausted';
            row.errorSummary = errorSummary;
            row.retryCount += 1;
            row.finishedAt = nowIso;
            return this._clone(row);
        }
        row.deliveryStatus = 'failed';
        row.errorSummary = errorSummary;
        row.retryCount += 1;
        return this._clone(row);
    }
    // 推送成功：delivery_status = sent，釋放 connector_id 與租約。
    // 接受 delivery_status = 'pending'（首次推送成功）或 'failed'（重試成功）。
    async markPushSent({ id, connectorId, now: nowMs }) {
        const row = this.byId.get(id);
        if (!row || row.connectorId !== connectorId || row.executionStatus !== 'completed' || !(['pending','failed'].includes(row.deliveryStatus))) return null;
        const nowIso = new Date(nowMs).toISOString();
        row.deliveryStatus = 'sent';
        row.connectorId = null;
        row.claimedAt = null;
        row.leaseExpiresAt = null;
        row.finishedAt = nowIso;
        return this._clone(row);
    }
    // 標記「結果或錯誤」已送達（delivery_status = sent），適用於 completed 或 failed。
    async markDeliverySent({ id, connectorId, now: nowMs }) {
        const row = this.byId.get(id);
        if (!row || row.connectorId !== connectorId) return null;
        if (row.executionStatus !== 'completed' && row.executionStatus !== 'failed') return null;
        if (row.deliveryStatus !== 'pending') return null;
        const nowIso = new Date(nowMs).toISOString();
        row.deliveryStatus = 'sent';
        row.connectorId = null;
        row.claimedAt = null;
        row.leaseExpiresAt = null;
        row.finishedAt = nowIso;
        return this._clone(row);
    }

    // 續租：僅在 connector_id 相符且 lease 未過期時延長。
    async renewLineLease({ id, connectorId, leaseMs, now: nowMs }) {
        const row = this.byId.get(id);
        if (!row || row.connectorId !== connectorId || row.executionStatus !== 'processing') return null;
        const leaseExpires = row.leaseExpiresAt ? new Date(row.leaseExpiresAt).getTime() : 0;
        if (leaseExpires <= nowMs) return null; // lease 已過期，拒絕續租
        const leaseIso = new Date(nowMs + leaseMs).toISOString();
        row.leaseExpiresAt = leaseIso;
        return this._clone(row);
    }

    async listLineMessages({ status = null, lineUserId = null, limit = 50 } = {}) {
        let out = [];
        for (const row of this.byId.values()) {
            if (status !== null && row.status !== status) continue;
            if (lineUserId !== null && row.lineUserId !== lineUserId) continue;
            out.push(this._clone(row));
        }
        out.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        return out.slice(0, Math.min(parseInt(limit) || 50, 200));
    }
    async upsertLineConnector({ id, status = 'online' }) {
        const nowIso = new Date().toISOString();
        this.connectors.set(id, { id, status, lastSeenAt: nowIso, updatedAt: nowIso });
        return { ...this.connectors.get(id) };
    }
    async getLineConnectorStatus(id) {
        return this._clone(this.connectors.get(id) || null);
    }
    async clearForTests() {
        this.byId.clear();
        this.byEvent.clear();
        this.connectors.clear();
    }
}

// ─────────────────────────── Db store (Neon, production) ───────────────────

class DbLineStore {
    async createLineMessage(record) {
        return db.createLineMessage(record);
    }
    async getLineMessageById(id) {
        return db.getLineMessageById(id);
    }
    async getLineMessageByWebhookEventId(webhookEventId) {
        return db.getLineMessageByWebhookEventId(webhookEventId);
    }
    async claimLineMessage({ connectorId, now: nowMs, leaseMs }) {
        return db.claimLineMessage({ connectorId, now: nowMs, leaseMs });
    }
    async releaseLineMessage({ id, connectorId, executionStatus, resultText = null, errorSummary = null, now: nowMs }) {
        return db.releaseLineMessage({ id, connectorId, executionStatus, resultText, errorSummary, now: nowMs });
    }
    async reportExecutionCompleted({ id, connectorId, resultText, now: nowMs }) {
        return db.reportExecutionCompleted({ id, connectorId, resultText, now: nowMs });
    }
    async reportExecutionFailed({ id, connectorId, errorSummary, now: nowMs }) {
        return db.reportExecutionFailed({ id, connectorId, errorSummary, now: nowMs });
    }
    async markPushFailed({ id, connectorId, errorSummary, now: nowMs }) {
        return db.markLinePushFailed({ id, connectorId, errorSummary, now: nowMs });
    }
    async markPushExhausted({ id, connectorId, errorSummary, now: nowMs }) {
        return db.markLinePushExhausted({ id, connectorId, errorSummary, now: nowMs });
    }
    async markPushSent({ id, connectorId, now: nowMs }) {
        return db.markLinePushSent({ id, connectorId, now: nowMs });
    }
    async markDeliverySent({ id, connectorId, now: nowMs }) {
        return db.markLineDeliverySent({ id, connectorId, now: nowMs });
    }
    async renewLineLease({ id, connectorId, leaseMs, now: nowMs }) {
        return db.renewLineLease({ id, connectorId, leaseMs, now: nowMs });
    }
    async listLineMessages(filters = {}) {
        return db.listLineMessages(filters);
    }
    async upsertLineConnector(record) {
        return db.upsertLineConnector(record);
    }
    async getLineConnectorStatus(id) {
        return db.getLineConnectorStatus(id);
    }
    async clearForTests() {
        // No-op: production store; tests use memory store or isolated ids.
    }
}

let sharedMemory = null;
function sharedMemoryStore() {
    if (!sharedMemory) sharedMemory = new MemoryLineStore();
    return sharedMemory;
}
function resetSharedMemoryForTests() {
    sharedMemory = null;
}

// ──────────────────────────── Relay service ────────────────────────────────

class LineRelay {
    constructor({
        store = null,
        lineClient = null,
        allowedUsers = null,
        connectorSecret = '',
        defaultLeaseMs = null
    } = {}) {
        this.store = store || sharedMemoryStore();
        this.lineClient = lineClient || null; // injected; real client built by routes
        this.allowedUsers = allowedUsers || parseAllowedUsers(process.env.LINE_ALLOWED_USER_IDS);
        this.connectorSecret = connectorSecret || process.env.LINE_CONNECTOR_SECRET || '';
        this.defaultLeaseMs = parseInt((defaultLeaseMs || process.env.LINE_LEASE_MS || String(DEFAULT_LEASE_MS)), 10);
    }

    static default({ lineClient = null } = {}) {
        const store = db.getSql() ? new DbLineStore() : sharedMemoryStore();
        return new LineRelay({ store, lineClient });
    }

    // ── Webhook ingestion ──────────────────────────────────────────────

    verifySignature(rawBody, channelSecret, signature) {
        return isSignatureValid(rawBody, channelSecret, signature);
    }

    isUserAllowed(lineUserId) {
        if (!lineUserId || typeof lineUserId !== 'string') return false;
        // Empty allowlist = default deny.
        if (this.allowedUsers.size === 0) return false;
        return this.allowedUsers.has(lineUserId);
    }

    // Returns { created: boolean|null, message: row|null, reason: string }.
    // `created: null` means the event was intentionally skipped (not text,
    // unauthorized, etc.) — caller still returns 200 to LINE.
    async ingestEvent(event) {
        if (!event || typeof event !== 'object') return { created: null, message: null, reason: 'invalid event' };
        if (event.type !== EVENT_MESSAGE) return { created: null, message: null, reason: 'unsupported event type' };
        const message = event.message;
        if (!message || message.type !== MESSAGE_TYPE_TEXT) {
            return { created: null, message: null, reason: 'unsupported message type' };
        }
        const source = event.source || {};
        const lineUserId = source.userId;
        if (!lineUserId || typeof lineUserId !== 'string') {
            return { created: null, message: null, reason: 'no user id' };
        }
        if (!this.isUserAllowed(lineUserId)) {
            return { created: null, message: null, reason: 'user not allowed' };
        }
        const webhookEventId = event.webhookEventId || event.id;
        if (!webhookEventId || typeof webhookEventId !== 'string') {
            return { created: null, message: null, reason: 'no webhook event id' };
        }
        const text = message.text;
        if (typeof text !== 'string' || text.length === 0) {
            return { created: null, message: null, reason: 'empty text' };
        }
        // Idempotent: replayed webhooks with the same event id create no
        // duplicate task (ON CONFLICT DO NOTHING / memory map guard).
        const existing = await this.store.getLineMessageByWebhookEventId(webhookEventId);
        if (existing) {
            return { created: false, message: existing, reason: 'duplicate event' };
        }
        const id = `lm_${crypto.randomBytes(12).toString('hex')}`;
        const replyToken = event.replyToken || null;
        const created = await this.store.createLineMessage({
            id, webhookEventId, lineUserId, content: text, replyToken, messageType: MESSAGE_TYPE_TEXT
        });
        if (!created) {
            // Race: another instance inserted the same event id meanwhile.
            const again = await this.store.getLineMessageByWebhookEventId(webhookEventId);
            return { created: false, message: again || null, reason: 'duplicate event' };
        }
        return { created: true, message: created, reason: 'ok' };
    }

    // ── Claim / release (Connector transport) ──────────────────────────

    async claimNext({ connectorId, nowMs = now(), leaseMs = this.defaultLeaseMs } = {}) {
        if (!connectorId || typeof connectorId !== 'string') {
            throw relayError(401, 'LINE_INVALID', 'connectorId is required');
        }
        return this.store.claimLineMessage({ connectorId, now: nowMs, leaseMs });
    }

    // 報告 Agent 執行成功：execution_status = completed，delivery_status = pending（等待 LINE 推送）。
    // 結果保留於 result_text，不會遺失。
    async reportExecutionCompleted({ id, connectorId, resultText, nowMs = now() } = {}) {
        if (!id || !connectorId) {
            throw relayError(400, 'LINE_INVALID', 'id and connectorId are required');
        }
        const row = await this.store.reportExecutionCompleted({ id, connectorId, resultText: resultText || null, now: nowMs });
        if (!row) {
            throw relayError(404, 'LINE_NOT_FOUND', 'message not found, not held by this connector, or not in processable state');
        }
        return row;
    }

    // 報告 Agent 執行失敗（真正的 Agent 錯誤，與 LINE 送達失敗分類不同）。
    async reportExecutionFailed({ id, connectorId, errorSummary, nowMs = now() } = {}) {
        if (!id || !connectorId) {
            throw relayError(400, 'LINE_INVALID', 'id and connectorId are required');
        }
        const row = await this.store.reportExecutionFailed({ id, connectorId, errorSummary: errorSummary || 'agent failed', now: nowMs });
        if (!row) {
            throw relayError(404, 'LINE_NOT_FOUND', 'message not found, not held by this connector, or not in processable state');
        }
        return row;
    }

    // LINE 推送失敗：delivery_status = failed（可重試），不重跑 Agent。
    // 若已達重試上限，標記為 exhausted（需人工處理）。
    async markPushFailed({ id, connectorId, errorSummary, nowMs = now() } = {}) {
        if (!id || !connectorId) {
            throw relayError(400, 'LINE_INVALID', 'id and connectorId are required');
        }
        const row = await this.store.markPushFailed({ id, connectorId, errorSummary: errorSummary || 'LINE push failed', now: nowMs });
        if (!row) {
            throw relayError(404, 'LINE_NOT_FOUND', 'completed message not found, not held by this connector, or not pending delivery');
        }
        return row;
    }

    // LINE 推送成功：delivery_status = sent，釋放 connector_id 與租約。
    async markPushSent({ id, connectorId, nowMs = now() } = {}) {
        if (!id || !connectorId) {
            throw relayError(400, 'LINE_INVALID', 'id and connectorId are required');
        }
        const row = await this.store.markPushSent({ id, connectorId, now: nowMs });
        if (!row) {
            throw relayError(404, 'LINE_NOT_FOUND', 'completed message not found, not held by this connector, or not pending delivery');
        }
        return row;
    }

    // 標記「結果或錯誤」已送達 LINE（delivery_status = sent），適用於
    // execution_status = completed（結果）或 failed（錯誤摘要）。
    async markDeliverySent({ id, connectorId, nowMs = now() } = {}) {
        if (!id || !connectorId) {
            throw relayError(400, 'LINE_INVALID', 'id and connectorId are required');
        }
        const row = await this.store.markDeliverySent({ id, connectorId, now: nowMs });
        if (!row) {
            throw relayError(404, 'LINE_NOT_FOUND', 'message not found, not held by this connector, or not pending delivery');
        }
        return row;
    }

    // 續租：延長 lease_expires_at。僅在 connector_id 相符且 lease 未過期時成功。
    async renewLease({ id, connectorId, leaseMs = this.defaultLeaseMs, nowMs = now() } = {}) {
        if (!id || !connectorId) {
            throw relayError(400, 'LINE_INVALID', 'id and connectorId are required');
        }
        const row = await this.store.renewLineLease({ id, connectorId, leaseMs, now: nowMs });
        if (!row) {
            throw relayError(409, 'LEASE_EXPIRED', 'lease expired or not held by this connector');
        }
        return row;
    }

    // ── Heartbeat / status ─────────────────────────────────────────────

    async heartbeat({ connectorId, nowMs = now() } = {}) {
        if (!connectorId) throw relayError(401, 'LINE_INVALID', 'connectorId is required');
        return this.store.upsertLineConnector({ id: connectorId, status: 'online' });
    }

    async status({ connectorId } = {}) {
        const connector = connectorId ? await this.store.getLineConnectorStatus(connectorId) : null;
        const pendingExec = (await this.store.listLineMessages({ status: 'pending', limit: 1 })).length;
        const processing = (await this.store.listLineMessages({ status: 'processing', limit: 1 })).length;
        const deliveryFailed = (await this.store.listLineMessages({ status: 'completed', limit: 50 })).filter(
            (r) => r.deliveryStatus === 'failed'
        ).length;
        return {
            connector: connector || { id: connectorId || null, status: 'offline' },
            pendingCount: pendingExec > 0,
            processingCount: processing > 0,
            deliveryFailedCount: deliveryFailed > 0,
            timestamp: new Date(now()).toISOString()
        };
    }

    // Exposed so routes can build the real LINE client with env secrets.
    static parseAllowedUsers(raw) {
        return parseAllowedUsers(raw);
    }
    static ackText() {
        return ACK_TEXT;
    }
}

module.exports = {
    LineRelay,
    MemoryLineStore,
    DbLineStore,
    isSignatureValid,
    parseAllowedUsers,
    resetSharedMemoryForTests,
    DEFAULT_LEASE_MS,
    DEFAULT_POLL_MS,
    LEASE_RENEW_INTERVAL_MS,
    MAX_RETRY,
    ACK_TEXT,
    LINE_EXECUTION_STATUSES,
    LINE_DELIVERY_STATUSES
};
