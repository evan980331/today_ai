// P5.2 Binding administration. Only an operator (CLI or authenticated admin
// API) can create/revoke bindings; there is deliberately no public Discord
// command that grants owner access.
const crypto = require('crypto');
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');

function adminError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function requireText(value, field) {
    if (typeof value !== 'string' || !value.trim()) throw adminError(400, 'GATEWAY_BINDING_INVALID', `${field} is required`);
    return value.trim();
}

class GatewayBindingAdminService {
    constructor({ db = null, logger = console, env = process.env } = {}) {
        this.db = db;
        this.logger = logger;
        this.env = env;
    }

    _uow(fn) { return withUnitOfWork(fn, { db: this.db }); }

    _audit(actorId, action, targetId, outcome, detail) {
        return this._uow((repos) => repos.gatewayAudit.append({
            platform: 'discord', actorId, action, targetId, outcome, detail
        }));
    }

    _validateTarget(repos, { ownerId, projectId, workspaceId }) {
        const workspace = repos.workspaces.getById(workspaceId);
        if (!workspace) throw adminError(404, 'GATEWAY_WORKSPACE_NOT_FOUND', 'workspace not found');
        if (workspace.ownerId && workspace.ownerId !== ownerId) {
            throw adminError(403, 'GATEWAY_WORKSPACE_FORBIDDEN', 'workspace does not belong to owner');
        }
        if (workspace.projectId !== projectId) {
            throw adminError(400, 'GATEWAY_PROJECT_MISMATCH', 'workspace does not belong to project');
        }
        return workspace;
    }

    create({
        actorId, platform = 'discord', guildId = '', channelId, userId = '*', ownerId,
        projectId, workspaceId, role = 'viewer'
    } = {}) {
        const actor = requireText(actorId, 'actorId');
        const channel = requireText(channelId, 'channelId');
        const owner = requireText(ownerId, 'ownerId');
        const project = requireText(projectId, 'projectId');
        const workspace = requireText(workspaceId, 'workspaceId');
        if (!['owner', 'viewer'].includes(role)) throw adminError(400, 'GATEWAY_BINDING_INVALID', 'role must be owner or viewer');
        if (!['discord', 'line'].includes(platform)) throw adminError(400, 'GATEWAY_BINDING_INVALID', 'unsupported platform');
        try {
            const result = this._uow((repos) => {
                this._validateTarget(repos, { ownerId: owner, projectId: project, workspaceId: workspace });
                const binding = repos.gatewayBindings.create({
                    platform, guildId, channelId: channel, userId, ownerId: owner,
                    projectId: project, workspaceId: workspace, role
                });
                if (!binding) throw adminError(409, 'GATEWAY_BINDING_CONFLICT', 'binding already exists');
                return binding;
            });
            this._audit(actor, 'binding.create', result.bindingId, 'ok', {
                platform, guildId, channelId: channel, userId, ownerId: owner,
                projectId: project, workspaceId: workspace, role
            });
            return result;
        } catch (error) {
            try { this._audit(actor, 'binding.create', null, 'failed', { code: error.code || null }); } catch { /* audit best effort */ }
            const cause = error && error.cause ? error.cause : error;
            throw adminError(cause.status || 500, cause.code || 'GATEWAY_BINDING_FAILED', cause.message || 'binding creation failed');
        }
    }

    update({ actorId, bindingId, role = null, enabled = null, workspaceId = null } = {}) {
        const actor = requireText(actorId, 'actorId');
        const id = requireText(bindingId, 'bindingId');
        if (role !== null && !['owner', 'viewer'].includes(role)) {
            throw adminError(400, 'GATEWAY_BINDING_INVALID', 'role must be owner or viewer');
        }
        try {
            const result = this._uow((repos) => {
                const current = repos.gatewayBindings.get(id);
                if (!current) throw adminError(404, 'GATEWAY_BINDING_NOT_FOUND', 'binding not found');
                if (workspaceId !== null) {
                    this._validateTarget(repos, {
                        ownerId: current.ownerId, projectId: current.projectId, workspaceId
                    });
                }
                const updated = repos.gatewayBindings.update(id, {
                    role: role === null ? undefined : role,
                    enabled: enabled === null ? undefined : Boolean(enabled),
                    workspaceId: workspaceId === null ? undefined : workspaceId
                });
                if (!updated) throw adminError(404, 'GATEWAY_BINDING_NOT_FOUND', 'binding not found');
                return updated;
            });
            this._audit(actor, 'binding.update', id, 'ok', { role, enabled, workspaceId });
            return result;
        } catch (error) {
            try { this._audit(actor, 'binding.update', id, 'failed', { code: error.code || null }); } catch { /* best effort */ }
            const cause = error && error.cause ? error.cause : error;
            throw adminError(cause.status || 500, cause.code || 'GATEWAY_BINDING_FAILED', cause.message || 'binding update failed');
        }
    }

    revoke({ actorId, bindingId } = {}) {
        const actor = requireText(actorId, 'actorId');
        const id = requireText(bindingId, 'bindingId');
        const binding = this._uow((repos) => repos.gatewayBindings.setEnabled(id, false));
        if (!binding) throw adminError(404, 'GATEWAY_BINDING_NOT_FOUND', 'binding not found');
        this._audit(actor, 'binding.revoke', id, 'ok', {});
        return binding;
    }

    list({ platform = null, includeDisabled = true } = {}) {
        return this._uow((repos) => {
            const rows = repos.gatewayBindings.list({ platform: platform || null, includeDisabled });
            return rows;
        });
    }

    /**
     * First owner bootstrap. Only environment-configured operator values are
     * accepted, and it is idempotent after any owner binding exists.
     */
    bootstrap({ env = this.env, actorId = 'bootstrap' } = {}) {
        const userId = env.DISCORD_BOOTSTRAP_OWNER_ID;
        const channelId = env.DISCORD_BOOTSTRAP_CHANNEL_ID;
        const ownerId = env.DISCORD_BOOTSTRAP_OWNER;
        const projectId = env.DISCORD_BOOTSTRAP_PROJECT_ID;
        const workspaceId = env.DISCORD_BOOTSTRAP_WORKSPACE_ID;
        if (!userId || !channelId || !ownerId || !projectId || !workspaceId) {
            return { skipped: true, reason: 'bootstrap_env_not_configured' };
        }
        const guildId = env.DISCORD_BOOTSTRAP_GUILD_ID || '';
        const existing = this._uow((repos) => repos.gatewayBindings.list({ platform: 'discord', includeDisabled: true })
            .find((b) => b.role === 'owner'));
        if (existing) return { skipped: true, reason: 'owner_already_exists', binding: existing };
        return this.create({
            actorId, platform: 'discord', guildId, channelId,
            userId, ownerId, projectId, workspaceId, role: 'owner'
        });
    }

    auditList({ actorId = null, targetId = null, limit = 50 } = {}) {
        return this._uow((repos) => repos.gatewayAudit.list({ actorId, targetId, limit }));
    }
}

module.exports = { GatewayBindingAdminService, adminError };
