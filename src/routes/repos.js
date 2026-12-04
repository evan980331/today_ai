// P9 repository bootstrap and layered project configuration.
const express = require('express');
const { RepoBootstrapService } = require('../services/repo/bootstrapService');
const { ProjectConfigService } = require('../services/repo/projectConfigService');

function ownerOf(req, res) {
    const owner = req.user && req.user.username;
    if (!owner || typeof owner !== 'string' || !owner.trim()) {
        res.status(401).json({ error: '未授權：請先登入' });
        return null;
    }
    return owner.trim();
}

function sendError(res, err) {
    const status = err && Number.isInteger(err.status) ? err.status : 500;
    res.status(status).json({ error: (err && err.message) || 'Repo 操作失敗', code: err && err.code });
}

function createReposRouter({ bootstraps = null, projectConfig = null } = {}) {
    const router = express.Router();
    const bootstrapService = bootstraps || new RepoBootstrapService();
    const configService = projectConfig || new ProjectConfigService();

    router.get('/repos/templates', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json({ templates: bootstrapService.templatesList() }); } catch (err) { sendError(res, err); }
    });

    router.post('/repos/bootstrap/plan', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            res.status(201).json({ plan: await bootstrapService.plan({
                ownerId: owner, workspaceId: body.workspaceId,
                templateId: body.templateId, variables: body.variables
            }) });
        } catch (err) { sendError(res, err); }
    });

    router.post('/repos/bootstraps/:bootstrapId/apply', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            res.json({ bootstrap: await bootstrapService.apply({
                ownerId: owner, bootstrapId: req.params.bootstrapId, approvalHash: body.approvalHash
            }) });
        } catch (err) { sendError(res, err); }
    });

    router.post('/repos/bootstraps/:bootstrapId/rollback', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            res.json(await bootstrapService.rollback({ ownerId: owner, bootstrapId: req.params.bootstrapId }));
        } catch (err) { sendError(res, err); }
    });

    router.get('/repos/bootstraps', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json({ bootstraps: bootstrapService.list(owner, { limit: 20 }) }); } catch (err) { sendError(res, err); }
    });

    router.get('/repos/config', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            res.json(await configService.effective({ ownerId: owner, workspaceId: req.query.workspaceId }));
        } catch (err) { sendError(res, err); }
    });

    router.post('/repos/config', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            res.status(201).json({ config: await configService.save({
                ownerId: owner, workspaceId: body.workspaceId, config: body.config
            }) });
        } catch (err) { sendError(res, err); }
    });

    router.get('/repos/config/versions', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json({ versions: configService.versions(owner, req.query.workspaceId) }); } catch (err) { sendError(res, err); }
    });

    router.post('/repos/config/activate', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            res.json({ config: configService.activate(owner, body.workspaceId, Number(body.version)) });
        } catch (err) { sendError(res, err); }
    });

    router.post('/repos/config/migrate', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            res.json(await configService.migrate({ ownerId: owner, workspaceId: body.workspaceId }));
        } catch (err) { sendError(res, err); }
    });

    return router;
}

module.exports = { createReposRouter };
