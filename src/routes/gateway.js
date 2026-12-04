// P5.2 operator API. Mounted after authMiddleware; GATEWAY_ADMIN_USERS is an
// explicit allowlist. No Discord user can reach these endpoints, so a public
// command can never bootstrap an owner binding.
const express = require('express');
const { GatewayBindingAdminService } = require('../services/gateway/bindingAdminService');
const { getGatewayManager } = require('../services/gateway/gatewayManager');

function adminUsers(env = process.env) {
    return String(env.GATEWAY_ADMIN_USERS || '').split(',').map((v) => v.trim()).filter(Boolean);
}

function createGatewayAdminRouter({ admin = null, env = process.env } = {}) {
    const router = express.Router();
    const service = admin || new GatewayBindingAdminService({ env });

    function requireAdmin(req, res, next) {
        const user = req.user && req.user.username;
        const allowed = adminUsers(env);
        if (!user || !allowed.includes(user)) {
            return res.status(403).json({
                error: 'Gateway admin access is not configured for this user',
                code: 'GATEWAY_ADMIN_FORBIDDEN'
            });
        }
        return next();
    }

    router.get('/gateway/health', requireAdmin, (req, res) => {
        const manager = getGatewayManager();
        const bindings = service.list({ includeDisabled: true });
        res.json({
            ok: true,
            discord: manager.health(),
            bindings: {
                total: bindings.length,
                enabled: bindings.filter((b) => b.enabled).length,
                owners: bindings.filter((b) => b.role === 'owner').length
            },
            core: { mode: 'sqlite', gatewayCore: 'ready', admin: true }
        });
    });

    router.get('/gateway/bindings', requireAdmin, (req, res) => {
        res.json({ bindings: service.list({ platform: req.query.platform || null }) });
    });

    router.post('/gateway/bindings', requireAdmin, (req, res) => {
        try {
            const binding = service.create({
                actorId: req.user.username,
                platform: req.body.platform || 'discord',
                guildId: req.body.guildId || '',
                channelId: req.body.channelId,
                userId: req.body.userId || '*',
                ownerId: req.body.ownerId,
                projectId: req.body.projectId,
                workspaceId: req.body.workspaceId,
                role: req.body.role || 'viewer'
            });
            res.status(201).json({ binding });
        } catch (error) {
            res.status(error.status || 500).json({ error: error.message, code: error.code });
        }
    });

    router.patch('/gateway/bindings/:id', requireAdmin, (req, res) => {
        try {
            const binding = service.update({
                actorId: req.user.username,
                bindingId: req.params.id,
                role: req.body.role === undefined ? null : req.body.role,
                enabled: req.body.enabled === undefined ? null : req.body.enabled,
                workspaceId: req.body.workspaceId === undefined ? null : req.body.workspaceId
            });
            res.json({ binding });
        } catch (error) {
            res.status(error.status || 500).json({ error: error.message, code: error.code });
        }
    });

    router.delete('/gateway/bindings/:id', requireAdmin, (req, res) => {
        try {
            res.json({ binding: service.revoke({ actorId: req.user.username, bindingId: req.params.id }) });
        } catch (error) {
            res.status(error.status || 500).json({ error: error.message, code: error.code });
        }
    });

    router.get('/gateway/audit', requireAdmin, (req, res) => {
        res.json({ entries: service.auditList({
            actorId: req.query.actorId || null,
            targetId: req.query.targetId || null,
            limit: req.query.limit
        }) });
    });

    return router;
}

module.exports = { createGatewayAdminRouter, adminUsers };
