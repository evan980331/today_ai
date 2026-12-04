// P5 gateway persistence: bindings, message mapping, idempotency ledger.
const crypto = require('crypto');
const { getSqliteDb } = require('./sqliteDb');

function nowIso() {
    return new Date().toISOString();
}

function safeJson(value, fallback) {
    if (value === null || value === undefined || value === '') return fallback;
    if (typeof value === 'object') return value;
    try { return JSON.parse(value); } catch { return fallback; }
}

class GatewayBindingRepository {
    constructor(db = null) { this.db = db; }

    _getDb() { return this.db || getSqliteDb(); }

    create({
        platform = 'discord', guildId = '', channelId, userId = '*', ownerId,
        projectId, workspaceId, role = 'viewer', enabled = true
    } = {}) {
        if (!channelId) throw new Error('channelId is required');
        if (!ownerId) throw new Error('ownerId is required');
        if (!projectId) throw new Error('projectId is required');
        if (!workspaceId) throw new Error('workspaceId is required');
        if (!['discord', 'line'].includes(platform)) throw new Error('unsupported platform');
        if (!['owner', 'viewer'].includes(role)) throw new Error('role must be owner or viewer');
        const bindingId = `bind_${crypto.randomBytes(12).toString('hex')}`;
        const now = nowIso();
        const res = this._getDb().prepare(`
            INSERT INTO gateway_bindings
                (binding_id, platform, guild_id, channel_id, user_id, owner_id,
                 project_id, workspace_id, role, enabled, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (platform, guild_id, channel_id, user_id) DO NOTHING
        `).run(bindingId, platform, String(guildId || ''), String(channelId), String(userId || '*'),
            String(ownerId), String(projectId), String(workspaceId), role, enabled ? 1 : 0, now, now);
        if (!res.changes) return null;
        return this.get(bindingId);
    }

    get(bindingId) {
        const row = this._getDb().prepare('SELECT * FROM gateway_bindings WHERE binding_id = ?').get(bindingId);
        return row ? this._map(row) : null;
    }

    /** Most specific enabled binding wins: exact user before channel wildcard. */
    resolve({ platform = 'discord', guildId = '', channelId, userId } = {}) {
        if (!channelId || !userId) return null;
        const rows = this._getDb().prepare(`
            SELECT * FROM gateway_bindings
            WHERE platform = ? AND guild_id = ? AND channel_id = ? AND enabled = 1
              AND (user_id = ? OR user_id = '*')
            ORDER BY CASE WHEN user_id = ? THEN 0 ELSE 1 END
            LIMIT 1
        `).all(platform, String(guildId || ''), String(channelId), String(userId), String(userId));
        return rows.length ? this._map(rows[0]) : null;
    }

    list({ platform = 'discord', channelId = null, includeDisabled = true, ownerId = null, guildId = null, userId = null } = {}) {
        const where = [];
        const params = [];
        if (platform) { where.push('platform = ?'); params.push(platform); }
        if (channelId) { where.push('channel_id = ?'); params.push(channelId); }
        if (ownerId) { where.push('owner_id = ?'); params.push(ownerId); }
        if (guildId !== null) { where.push('guild_id = ?'); params.push(String(guildId)); }
        if (userId) { where.push('user_id = ?'); params.push(userId); }
        if (!includeDisabled) where.push('enabled = 1');
        const rows = this._getDb().prepare(
            `SELECT * FROM gateway_bindings ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC`
        ).all(...params);
        return rows.map((row) => this._map(row));
    }

    /** Bindings a platform user may use, including wildcard channel bindings. */
    listForUser({ platform = 'discord', guildId = '', userId } = {}) {
        if (!userId) return [];
        const rows = this._getDb().prepare(`
            SELECT * FROM gateway_bindings
            WHERE platform = ? AND guild_id = ? AND enabled = 1
              AND (user_id = ? OR user_id = '*')
            ORDER BY project_id ASC, created_at ASC
        `).all(platform, String(guildId || ''), String(userId));
        return rows.map((row) => this._map(row));
    }

    update(bindingId, { role = undefined, enabled = undefined, workspaceId = undefined } = {}) {
        const current = this.get(bindingId);
        if (!current) return null;
        const nextRole = role === undefined ? current.role : role;
        const nextEnabled = enabled === undefined ? current.enabled : Boolean(enabled);
        const nextWorkspace = workspaceId === undefined ? current.workspaceId : workspaceId;
        if (!['owner', 'viewer'].includes(nextRole)) throw new Error('role must be owner or viewer');
        this._getDb().prepare(`
            UPDATE gateway_bindings SET role = ?, enabled = ?, workspace_id = ?, updated_at = ?
            WHERE binding_id = ?
        `).run(nextRole, nextEnabled ? 1 : 0, String(nextWorkspace), nowIso(), String(bindingId));
        return this.get(bindingId);
    }

    setEnabled(bindingId, enabled) {
        const res = this._getDb().prepare(
            'UPDATE gateway_bindings SET enabled = ?, updated_at = ? WHERE binding_id = ?'
        ).run(enabled ? 1 : 0, nowIso(), bindingId);
        return res.changes ? this.get(bindingId) : null;
    }

    _map(row) {
        return {
            bindingId: row.binding_id,
            platform: row.platform,
            guildId: row.guild_id,
            channelId: row.channel_id,
            userId: row.user_id,
            ownerId: row.owner_id,
            projectId: row.project_id,
            workspaceId: row.workspace_id,
            role: row.role,
            enabled: row.enabled === 1,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }
}

class GatewayMessageRepository {
    constructor(db = null) { this.db = db; }

    _getDb() { return this.db || getSqliteDb(); }

    record({
        platform = 'discord', guildId = '', channelId, messageId, taskId, ownerId,
        gatewaySessionKey = null, eventKey = null
    } = {}) {
        if (!channelId || !messageId || !taskId || !ownerId) throw new Error('message mapping requires channel/message/task/owner');
        const id = `gmsg_${crypto.randomBytes(12).toString('hex')}`;
        const now = nowIso();
        this._getDb().prepare(`
            INSERT INTO gateway_messages
                (gateway_message_id, platform, guild_id, channel_id, message_id, task_id, owner_id,
                 gateway_session_key, event_key, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (platform, channel_id, message_id) DO UPDATE SET
                gateway_session_key = COALESCE(gateway_messages.gateway_session_key, excluded.gateway_session_key),
                event_key = COALESCE(gateway_messages.event_key, excluded.event_key),
                updated_at = excluded.updated_at
        `).run(id, platform, String(guildId || ''), String(channelId), String(messageId), String(taskId), String(ownerId),
            gatewaySessionKey === null ? null : String(gatewaySessionKey),
            eventKey === null ? null : String(eventKey), now, now);
        return this.get(channelId, messageId, platform);
    }

    get(channelId, messageId, platform = 'discord') {
        const row = this._getDb().prepare(
            'SELECT * FROM gateway_messages WHERE platform = ? AND channel_id = ? AND message_id = ?'
        ).get(platform, String(channelId), String(messageId));
        return row ? this._map(row) : null;
    }

    getByTask(taskId) {
        const row = this._getDb().prepare(
            'SELECT * FROM gateway_messages WHERE task_id = ? ORDER BY created_at DESC LIMIT 1'
        ).get(String(taskId));
        return row ? this._map(row) : null;
    }

    listBySessionKey(gatewaySessionKey, { limit = 100 } = {}) {
        if (!gatewaySessionKey) return [];
        return this._getDb().prepare(`
            SELECT * FROM gateway_messages WHERE gateway_session_key = ?
            ORDER BY created_at ASC, gateway_message_id ASC LIMIT ?
        `).all(String(gatewaySessionKey), Math.min(Math.max(Number(limit) || 100, 1), 500))
            .map((row) => this._map(row));
    }

    setStatusMessage(taskId, statusMessageId, at = nowIso()) {
        this._getDb().prepare(`
            UPDATE gateway_messages SET status_message_id = ?, last_status_at = ?, updated_at = ?
            WHERE task_id = ?
        `).run(statusMessageId === null ? null : String(statusMessageId), at, at, String(taskId));
        return this.getByTask(taskId);
    }

    _map(row) {
        return {
            gatewayMessageId: row.gateway_message_id,
            platform: row.platform,
            guildId: row.guild_id,
            channelId: row.channel_id,
            messageId: row.message_id,
            statusMessageId: row.status_message_id,
            taskId: row.task_id,
            ownerId: row.owner_id,
            gatewaySessionKey: row.gateway_session_key || null,
            eventKey: row.event_key || null,
            lastStatusAt: row.last_status_at,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }
}

class GatewayInteractionRepository {
    constructor(db = null) { this.db = db; }

    _getDb() { return this.db || getSqliteDb(); }

    /**
     * Atomically claim an event key. Returns { created, record }. A duplicate
     * delivery gets the original record and must not execute anything.
     */
    claim({
        eventKey, platform = 'discord', guildId = '', channelId, userId,
        command = null, gatewaySessionKey = null
    } = {}) {
        if (!eventKey) throw new Error('eventKey is required');
        const now = nowIso();
        const res = this._getDb().prepare(`
            INSERT INTO gateway_interactions
                (event_key, platform, guild_id, channel_id, user_id, command,
                 gateway_session_key, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
            ON CONFLICT (event_key) DO NOTHING
        `).run(String(eventKey), platform, String(guildId || ''), String(channelId || ''), String(userId || ''), command,
            gatewaySessionKey === null ? null : String(gatewaySessionKey), now, now);
        const record = this.get(eventKey);
        return { created: res.changes === 1, record };
    }

    get(eventKey) {
        const row = this._getDb().prepare('SELECT * FROM gateway_interactions WHERE event_key = ?').get(String(eventKey));
        if (!row) return null;
        return {
            eventKey: row.event_key,
            platform: row.platform,
            guildId: row.guild_id,
            channelId: row.channel_id,
            userId: row.user_id,
            command: row.command,
            taskId: row.task_id,
            gatewaySessionKey: row.gateway_session_key || null,
            status: row.status,
            response: safeJson(row.response_json, {}),
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    listBySessionKey(gatewaySessionKey, { limit = 100 } = {}) {
        if (!gatewaySessionKey) return [];
        return this._getDb().prepare(`
            SELECT event_key FROM gateway_interactions WHERE gateway_session_key = ?
            ORDER BY created_at ASC, event_key ASC LIMIT ?
        `).all(String(gatewaySessionKey), Math.min(Math.max(Number(limit) || 100, 1), 500))
            .map((row) => this.get(row.event_key)).filter(Boolean);
    }

    listByTask(taskId) {
        if (!taskId) return [];
        return this._getDb().prepare(`
            SELECT event_key FROM gateway_interactions WHERE task_id = ?
            ORDER BY created_at ASC, event_key ASC
        `).all(String(taskId)).map((row) => this.get(row.event_key)).filter(Boolean);
    }

    complete(eventKey, { taskId = null, status = 'completed', response = {} } = {}) {
        const now = nowIso();
        this._getDb().prepare(`
            UPDATE gateway_interactions
            SET task_id = ?, status = ?, response_json = ?, updated_at = ?
            WHERE event_key = ?
        `).run(taskId, status, JSON.stringify(response === undefined ? {} : response), now, String(eventKey));
        return this.get(eventKey);
    }

    markDuplicate(eventKey, record) {
        const now = nowIso();
        this._getDb().prepare(`
            UPDATE gateway_interactions SET status = 'duplicate', task_id = ?, updated_at = ?
            WHERE event_key = ?
        `).run(record && record.taskId ? record.taskId : null, now, String(eventKey));
    }
}

function gatewayRepositoriesFor(db) {
    return {
        gatewayBindings: new GatewayBindingRepository(db),
        gatewayMessages: new GatewayMessageRepository(db),
        gatewayInteractions: new GatewayInteractionRepository(db)
    };
}

module.exports = {
    GatewayBindingRepository,
    GatewayMessageRepository,
    GatewayInteractionRepository,
    gatewayRepositoriesFor
};
