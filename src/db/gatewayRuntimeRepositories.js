// P5.2 gateway runtime persistence: session continuity, audit and artifacts.
// Adapters never call these repositories directly; GatewayCore/AdminService do.
const crypto = require('crypto');
const { getSqliteDb } = require('./sqliteDb');

function nowIso() { return new Date().toISOString(); }
function safeJson(value, fallback) {
    if (value === null || value === undefined || value === '') return fallback;
    if (typeof value === 'object') return value;
    try { return JSON.parse(value); } catch { return fallback; }
}
function sessionKey({ platform = 'discord', guildId = '', channelId, userId }) {
    return `${platform}:${guildId || ''}:${channelId}:${userId}`;
}

class GatewaySessionRepository {
    constructor(db = null) { this.db = db; }
    _getDb() { return this.db || getSqliteDb(); }

    get(input = {}) {
        const key = sessionKey(input);
        const row = this._getDb().prepare('SELECT * FROM gateway_sessions WHERE session_key = ?').get(key);
        return row ? this._map(row) : null;
    }

    findByKey(key) {
        if (!key) return null;
        const row = this._getDb().prepare('SELECT * FROM gateway_sessions WHERE session_key = ?').get(String(key));
        return row ? this._map(row) : null;
    }

    /**
     * Gateway Session -> interactions -> Tasks -> Run -> Engine Session.
     * The Gateway session and the Engine session are deliberately different
     * identities; this read model exposes both without conflating them.
     */
    listTasks(gatewaySessionKey, { limit = 100 } = {}) {
        if (!gatewaySessionKey) return { sessionKey: null, tasks: [] };
        const rows = this._getDb().prepare(`
            SELECT gi.event_key, gi.task_id, gi.created_at AS interaction_at,
                   t.title, t.status AS task_status, t.project_id, t.workspace_id,
                   r.run_id, r.attempt_number, r.status AS run_status,
                   s.session_id, s.status AS session_status, s.ended_reason
            FROM gateway_interactions gi
            JOIN tasks t ON t.task_id = gi.task_id
            LEFT JOIN task_runs r ON r.task_id = t.task_id
            LEFT JOIN task_run_sessions trs ON trs.run_id = r.run_id
            LEFT JOIN sessions s ON s.session_id = trs.session_id
            WHERE gi.gateway_session_key = ? AND gi.task_id IS NOT NULL
            ORDER BY gi.created_at ASC, r.attempt_number ASC, s.created_at ASC
            LIMIT ?
        `).all(String(gatewaySessionKey), Math.min(Math.max(Number(limit) || 100, 1), 500));

        const tasks = [];
        const byTask = new Map();
        for (const row of rows) {
            let task = byTask.get(row.task_id);
            if (!task) {
                task = {
                    eventKey: row.event_key,
                    taskId: row.task_id,
                    title: row.title,
                    status: row.task_status,
                    projectId: row.project_id,
                    workspaceId: row.workspace_id,
                    runs: []
                };
                byTask.set(row.task_id, task);
                tasks.push(task);
            }
            if (!row.run_id) continue;
            let run = task.runs.find((item) => item.runId === row.run_id);
            if (!run) {
                run = {
                    runId: row.run_id,
                    attempt: row.attempt_number,
                    status: row.run_status,
                    sessions: []
                };
                task.runs.push(run);
            }
            if (row.session_id && !run.sessions.some((item) => item.sessionId === row.session_id)) {
                run.sessions.push({
                    sessionId: row.session_id,
                    status: row.session_status,
                    endedReason: row.ended_reason
                });
            }
        }
        return { sessionKey: String(gatewaySessionKey), tasks };
    }

    upsert({ platform = 'discord', guildId = '', channelId, userId, ownerId, projectId, workspaceId, sessionId = null } = {}) {
        if (!channelId || !userId || !ownerId || !projectId || !workspaceId) {
            throw new Error('gateway session requires channel/user/owner/project/workspace');
        }
        const key = sessionKey({ platform, guildId, channelId, userId });
        const existing = this.get({ platform, guildId, channelId, userId });
        const id = sessionId || (existing && existing.sessionId) || `chat_${crypto.randomBytes(12).toString('hex')}`;
        const now = nowIso();
        this._getDb().prepare(`
            INSERT INTO gateway_sessions
                (session_key, platform, guild_id, channel_id, user_id, owner_id,
                 project_id, workspace_id, session_id, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (session_key) DO UPDATE SET
                owner_id = excluded.owner_id,
                project_id = excluded.project_id,
                workspace_id = excluded.workspace_id,
                session_id = excluded.session_id,
                updated_at = excluded.updated_at
        `).run(key, platform, String(guildId || ''), String(channelId), String(userId),
            String(ownerId), String(projectId), String(workspaceId), String(id), now, now);
        return this.get({ platform, guildId, channelId, userId });
    }

    touch(input = {}) {
        const key = sessionKey(input);
        this._getDb().prepare('UPDATE gateway_sessions SET updated_at = ? WHERE session_key = ?').run(nowIso(), key);
    }

    clear(input = {}) {
        return this._getDb().prepare('DELETE FROM gateway_sessions WHERE session_key = ?')
            .run(sessionKey(input)).changes > 0;
    }

    _map(row) {
        return {
            sessionKey: row.session_key,
            platform: row.platform,
            guildId: row.guild_id,
            channelId: row.channel_id,
            userId: row.user_id,
            ownerId: row.owner_id,
            projectId: row.project_id,
            workspaceId: row.workspace_id,
            sessionId: row.session_id,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }
}

class GatewayAuditRepository {
    constructor(db = null) { this.db = db; }
    _getDb() { return this.db || getSqliteDb(); }

    append({ platform = 'discord', actorId, action, targetId = null, outcome = 'ok', detail = {} } = {}) {
        if (!actorId || !action) throw new Error('audit requires actor and action');
        if (!['ok', 'denied', 'failed'].includes(outcome)) throw new Error('invalid audit outcome');
        const id = `gaudit_${crypto.randomBytes(12).toString('hex')}`;
        this._getDb().prepare(`
            INSERT INTO gateway_audit_log
                (audit_id, platform, actor_id, action, target_id, outcome, detail_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, platform, String(actorId), String(action), targetId === null ? null : String(targetId),
            outcome, JSON.stringify(detail || {}), nowIso());
        return id;
    }

    list({ actorId = null, targetId = null, limit = 50 } = {}) {
        const where = [];
        const params = [];
        if (actorId) { where.push('actor_id = ?'); params.push(String(actorId)); }
        if (targetId) { where.push('target_id = ?'); params.push(String(targetId)); }
        params.push(Math.min(Math.max(Number(limit) || 50, 1), 200));
        const rows = this._getDb().prepare(`
            SELECT * FROM gateway_audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
            ORDER BY created_at DESC, audit_id DESC LIMIT ?
        `).all(...params);
        return rows.map((r) => ({
            auditId: r.audit_id, platform: r.platform, actorId: r.actor_id,
            action: r.action, targetId: r.target_id, outcome: r.outcome,
            detail: safeJson(r.detail_json, {}), createdAt: r.created_at
        }));
    }
}

class GatewayArtifactRepository {
    constructor(db = null) { this.db = db; }
    _getDb() { return this.db || getSqliteDb(); }

    upsert({ artifactId = null, taskId, ownerId, projectId, workspaceId, relPath, sizeBytes = 0, mimeType = 'application/octet-stream', purpose = null } = {}) {
        if (!taskId || !ownerId || !projectId || !workspaceId || !relPath) throw new Error('artifact metadata is incomplete');
        const existing = this._getDb().prepare(
            'SELECT artifact_id FROM gateway_artifacts WHERE task_id = ? AND rel_path = ?'
        ).get(taskId, relPath);
        const id = artifactId || (existing && existing.artifact_id) || `art_${crypto.randomBytes(12).toString('hex')}`;
        const now = nowIso();
        this._getDb().prepare(`
            INSERT INTO gateway_artifacts
                (artifact_id, task_id, owner_id, project_id, workspace_id, rel_path,
                 size_bytes, mime_type, purpose, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (task_id, rel_path) DO UPDATE SET
                size_bytes = excluded.size_bytes,
                mime_type = excluded.mime_type,
                purpose = excluded.purpose,
                updated_at = excluded.updated_at
        `).run(id, taskId, ownerId, projectId, workspaceId, relPath, Number(sizeBytes) || 0,
            mimeType, purpose, now, now);
        return this.get(id, ownerId);
    }

    get(artifactId, ownerId = null) {
        const row = ownerId
            ? this._getDb().prepare('SELECT * FROM gateway_artifacts WHERE artifact_id = ? AND owner_id = ?').get(artifactId, ownerId)
            : this._getDb().prepare('SELECT * FROM gateway_artifacts WHERE artifact_id = ?').get(artifactId);
        return row ? this._map(row) : null;
    }

    listByTask(taskId, ownerId) {
        return this._getDb().prepare(
            'SELECT * FROM gateway_artifacts WHERE task_id = ? AND owner_id = ? ORDER BY rel_path ASC'
        ).all(taskId, ownerId).map((r) => this._map(r));
    }

    _map(row) {
        return {
            artifactId: row.artifact_id, taskId: row.task_id, ownerId: row.owner_id,
            projectId: row.project_id, workspaceId: row.workspace_id, relPath: row.rel_path,
            sizeBytes: row.size_bytes, mimeType: row.mime_type, purpose: row.purpose,
            createdAt: row.created_at, updatedAt: row.updated_at
        };
    }
}

class GatewayDeliveryRepository {
    constructor(db = null) { this.db = db; }
    _getDb() { return this.db || getSqliteDb(); }

    /**
     * Idempotent outbound delivery record. `delivery_key` identifies one
     * logical chunk; a retry updates the same row and increments attempts.
     * No message body is stored.
     */
    record({
        deliveryKey, gatewaySessionKey = null, eventKey = null, taskId = null,
        platform = 'discord', guildId = '', channelId, direction = 'outgoing',
        messageKind = 'reply', discordMessageId = null, chunkIndex = 0,
        status = 'sent', failureReason = null, at = nowIso()
    } = {}) {
        if (!deliveryKey) throw new Error('deliveryKey is required');
        if (!channelId) throw new Error('channelId is required');
        if (!['discord', 'line'].includes(platform)) throw new Error('unsupported platform');
        if (!['incoming', 'outgoing'].includes(direction)) throw new Error('invalid direction');
        if (!['reply', 'status', 'interaction'].includes(messageKind)) throw new Error('invalid message kind');
        if (!['pending', 'sent', 'failed', 'skipped'].includes(status)) throw new Error('invalid send status');
        const id = `gdel_${crypto.randomBytes(12).toString('hex')}`;
        const sentAt = status === 'sent' ? at : null;
        this._getDb().prepare(`
            INSERT INTO gateway_message_deliveries
                (delivery_id, delivery_key, gateway_session_key, event_key, task_id,
                 platform, guild_id, channel_id, direction, message_kind,
                 discord_message_id, chunk_index, send_status, attempts,
                 attempted_at, sent_at, failure_reason, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
            ON CONFLICT (delivery_key) DO UPDATE SET
                gateway_session_key = COALESCE(gateway_message_deliveries.gateway_session_key, excluded.gateway_session_key),
                event_key = COALESCE(gateway_message_deliveries.event_key, excluded.event_key),
                task_id = COALESCE(gateway_message_deliveries.task_id, excluded.task_id),
                platform = excluded.platform,
                guild_id = excluded.guild_id,
                channel_id = excluded.channel_id,
                direction = excluded.direction,
                message_kind = excluded.message_kind,
                discord_message_id = COALESCE(excluded.discord_message_id, gateway_message_deliveries.discord_message_id),
                chunk_index = excluded.chunk_index,
                send_status = excluded.send_status,
                attempts = gateway_message_deliveries.attempts + 1,
                attempted_at = excluded.attempted_at,
                sent_at = CASE WHEN excluded.send_status = 'sent'
                    THEN excluded.sent_at ELSE gateway_message_deliveries.sent_at END,
                failure_reason = excluded.failure_reason,
                updated_at = excluded.updated_at
        `).run(id, String(deliveryKey), gatewaySessionKey === null ? null : String(gatewaySessionKey),
            eventKey === null ? null : String(eventKey), taskId === null ? null : String(taskId),
            platform, String(guildId || ''), String(channelId), direction, messageKind,
            discordMessageId === null ? null : String(discordMessageId), Math.max(Number(chunkIndex) || 0, 0),
            status, at, sentAt, failureReason === null ? null : String(failureReason), at, at);
        return this.getByKey(deliveryKey);
    }

    getByKey(deliveryKey) {
        const row = this._getDb().prepare('SELECT * FROM gateway_message_deliveries WHERE delivery_key = ?')
            .get(String(deliveryKey));
        return row ? this._map(row) : null;
    }

    listBySessionKey(gatewaySessionKey, { limit = 100 } = {}) {
        if (!gatewaySessionKey) return [];
        return this._getDb().prepare(`
            SELECT * FROM gateway_message_deliveries WHERE gateway_session_key = ?
            ORDER BY created_at ASC, delivery_id ASC LIMIT ?
        `).all(String(gatewaySessionKey), Math.min(Math.max(Number(limit) || 100, 1), 500))
            .map((row) => this._map(row));
    }

    listByTask(taskId, { limit = 100 } = {}) {
        if (!taskId) return [];
        return this._getDb().prepare(`
            SELECT * FROM gateway_message_deliveries WHERE task_id = ?
            ORDER BY created_at ASC, delivery_id ASC LIMIT ?
        `).all(String(taskId), Math.min(Math.max(Number(limit) || 100, 1), 500))
            .map((row) => this._map(row));
    }

    _map(row) {
        return {
            deliveryId: row.delivery_id,
            deliveryKey: row.delivery_key,
            gatewaySessionKey: row.gateway_session_key || null,
            eventKey: row.event_key || null,
            taskId: row.task_id || null,
            platform: row.platform,
            guildId: row.guild_id,
            channelId: row.channel_id,
            direction: row.direction,
            messageKind: row.message_kind,
            discordMessageId: row.discord_message_id || null,
            chunkIndex: row.chunk_index,
            sendStatus: row.send_status,
            attempts: row.attempts,
            attemptedAt: row.attempted_at,
            sentAt: row.sent_at,
            failureReason: row.failure_reason,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }
}

function gatewayRuntimeRepositoriesFor(db) {
    return {
        gatewaySessions: new GatewaySessionRepository(db),
        gatewayAudit: new GatewayAuditRepository(db),
        gatewayArtifacts: new GatewayArtifactRepository(db),
        gatewayDeliveries: new GatewayDeliveryRepository(db)
    };
}

module.exports = {
    GatewaySessionRepository,
    GatewayAuditRepository,
    GatewayArtifactRepository,
    GatewayDeliveryRepository,
    gatewayRuntimeRepositoriesFor,
    sessionKey
};
