// P11 usage monitoring API.
//
// Read-only towards the Apps. Every route is owner scoped, uses the existing
// Express auth middleware and the P9 error envelope, and never returns a
// credential, cookie or raw screen.
const express = require('express');
const { createUsageServices } = require('../services/usage');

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
    res.status(status).json({ error: (err && err.message) || '執行失敗', code: err && err.code });
}

function createUsageRouter({ services = null, db = null, projectRoot = undefined } = {}) {
    const router = express.Router();
    const svc = services || createUsageServices({ db, ...(projectRoot ? { projectRoot } : {}) });

    router.get('/overview', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json(svc.snapshots.overview(owner)); } catch (err) { sendError(res, err); }
    });

    router.get('/providers', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const view = svc.snapshots.providersView(owner);
            const settings = new Map(svc.collector.settingsFor(owner).map((row) => [row.providerId, row]));
            res.json({
                providers: view.providers.map((provider) => ({
                    ...provider,
                    enabled: settings.has(provider.providerId) ? settings.get(provider.providerId).enabled !== false : provider.enabled,
                    configured: settings.has(provider.providerId)
                })),
                registry: svc.providers.list()
            });
        } catch (err) { sendError(res, err); }
    });

    router.get('/history', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            res.json(svc.snapshots.history(owner, {
                days: Math.min(Number(req.query.days) || 7, 7),
                providerId: req.query.provider || null
            }));
        } catch (err) { sendError(res, err); }
    });

    router.get('/models', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json(svc.snapshots.models(owner)); } catch (err) { sendError(res, err); }
    });

    router.get('/health', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json(svc.snapshots.health(owner)); } catch (err) { sendError(res, err); }
    });

    router.post('/providers/:providerId/refresh', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const out = await svc.snapshots.refresh(owner, req.params.providerId);
            res.json(out);
        } catch (err) { sendError(res, err); }
    });

    // Enable/disable a provider and point it at a local, non-secret source file.
    router.patch('/providers/:providerId', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const saved = svc.collector.setProvider(owner, req.params.providerId, {
                enabled: body.enabled !== false,
                config: body.config && typeof body.config === 'object' ? body.config : {}
            });
            res.json({ provider: saved });
        } catch (err) { sendError(res, err); }
    });

    return router;
}

module.exports = { createUsageRouter, ownerOf, sendError };
