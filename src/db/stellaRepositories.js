// P5.9 Stella conversation storage (SQLite, additive migration 010).
//
// Conversations and messages are owner-scoped: every read filters owner_id,
// so a foreign conversation looks like it does not exist. No secrets are
// stored here beyond what the user typed into the chat itself.
const crypto = require('crypto');

function nowIso() {
    return new Date().toISOString();
}

function parseActions(raw) {
    if (raw === null || raw === undefined || raw === '') return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

class StellaConversationRepository {
    constructor(db = null) {
        this.db = db;
    }

    _db() {
        if (!this.db) throw new Error('StellaConversationRepository requires a database');
        return this.db;
    }

    createConversation({ conversationId = null, ownerId, workspaceId = null, title }) {
        if (!ownerId) throw new Error('ownerId is required');
        const id = conversationId || `stella_${crypto.randomBytes(8).toString('hex')}`;
        const at = nowIso();
        this._db().prepare(`
            INSERT INTO stella_conversations
                (conversation_id, owner_id, workspace_id, title, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'active', ?, ?)
        `).run(id, ownerId, workspaceId, String(title || 'Stella').slice(0, 120), at, at);
        return this.getConversation(id, ownerId);
    }

    getConversation(conversationId, ownerId) {
        if (!conversationId || !ownerId) return null;
        const row = this._db().prepare(
            'SELECT * FROM stella_conversations WHERE conversation_id = ? AND owner_id = ?'
        ).get(String(conversationId), String(ownerId));
        return row ? this._mapConversation(row) : null;
    }

    listConversations(ownerId, { limit = 20 } = {}) {
        if (!ownerId) return [];
        const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
        return this._db().prepare(`
            SELECT * FROM stella_conversations
            WHERE owner_id = ? AND status = 'active'
            ORDER BY updated_at DESC, rowid DESC LIMIT ?
        `).all(String(ownerId), safeLimit).map((row) => this._mapConversation(row));
    }

    updateConversation(conversationId, ownerId, patch = {}) {
        const current = this.getConversation(conversationId, ownerId);
        if (!current) return null;
        const next = {
            workspaceId: patch.workspaceId !== undefined ? patch.workspaceId : current.workspaceId,
            title: patch.title !== undefined ? String(patch.title).slice(0, 120) : current.title,
            status: patch.status !== undefined ? patch.status : current.status
        };
        if (!['active', 'archived'].includes(next.status)) throw new Error('invalid conversation status');
        this._db().prepare(`
            UPDATE stella_conversations
            SET workspace_id = ?, title = ?, status = ?, updated_at = ?
            WHERE conversation_id = ? AND owner_id = ?
        `).run(next.workspaceId, next.title, next.status, nowIso(), String(conversationId), String(ownerId));
        return this.getConversation(conversationId, ownerId);
    }

    touch(conversationId, ownerId) {
        this._db().prepare(
            'UPDATE stella_conversations SET updated_at = ? WHERE conversation_id = ? AND owner_id = ?'
        ).run(nowIso(), String(conversationId), String(ownerId));
    }

    appendMessage({
        messageId = null, conversationId, ownerId, role, content, intent = null, actions = []
    }) {
        if (!conversationId || !ownerId) throw new Error('conversationId and ownerId are required');
        if (!['user', 'assistant', 'system'].includes(role)) throw new Error('invalid message role');
        const id = messageId || `msg_${crypto.randomBytes(10).toString('hex')}`;
        const actionsJson = JSON.stringify(Array.isArray(actions) ? actions.slice(0, 20) : []);
        this._db().prepare(`
            INSERT INTO stella_messages
                (message_id, conversation_id, owner_id, role, content, intent, actions_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            id, String(conversationId), String(ownerId), role,
            String(content || '').slice(0, 8000), intent ? String(intent).slice(0, 64) : null,
            actionsJson.slice(0, 20000), nowIso()
        );
        this.touch(conversationId, ownerId);
        return this.getMessage(id, conversationId, ownerId);
    }

    getMessage(messageId, conversationId, ownerId) {
        const row = this._db().prepare(`
            SELECT * FROM stella_messages
            WHERE message_id = ? AND conversation_id = ? AND owner_id = ?
        `).get(String(messageId), String(conversationId), String(ownerId));
        return row ? this._mapMessage(row) : null;
    }

    listMessages(conversationId, ownerId, { limit = 100 } = {}) {
        const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
        const rows = this._db().prepare(`
            SELECT * FROM stella_messages
            WHERE conversation_id = ? AND owner_id = ?
            ORDER BY rowid DESC LIMIT ?
        `).all(String(conversationId), String(ownerId), safeLimit);
        return rows.reverse().map((row) => this._mapMessage(row));
    }

    _mapConversation(row) {
        return {
            conversationId: row.conversation_id,
            ownerId: row.owner_id,
            workspaceId: row.workspace_id || null,
            title: row.title,
            status: row.status,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    _mapMessage(row) {
        return {
            messageId: row.message_id,
            conversationId: row.conversation_id,
            role: row.role,
            content: row.content,
            intent: row.intent || null,
            actions: parseActions(row.actions_json),
            createdAt: row.created_at
        };
    }
}

function stellaRepositoriesFor(db) {
    return { stellaConversations: new StellaConversationRepository(db) };
}

module.exports = { StellaConversationRepository, stellaRepositoriesFor };
