// P10 Computer Use API.
//
// Every endpoint is owner scoped (`req.user.username`), reuses the existing
// Express auth middleware and the p9 error envelope, and never exposes a raw
// filesystem path. Approvals flow through the P9 PermissionBroker; this router
// only translates HTTP to service calls.
const express = require('express');
const { createComputerServices } = require('../services/computer');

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

function createComputerRouter({ services = null, db = null, artifactsBaseDir = null } = {}) {
    const router = express.Router();
    const svc = services || createComputerServices({ db, artifactsBaseDir });

    router.get('/drivers', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            res.json({ drivers: svc.drivers.list(), health: await svc.drivers.health() });
        } catch (err) { sendError(res, err); }
    });

    router.get('/sessions', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            res.json({
                sessions: svc.sessions.list(owner, {
                    status: req.query.status || null,
                    limit: Math.min(Number(req.query.limit) || 30, 100)
                })
            });
        } catch (err) { sendError(res, err); }
    });

    router.post('/sessions', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const created = svc.sessions.create({
                ownerId: owner,
                taskId: body.taskId,
                workerId: body.workerId,
                driver: body.driver || null,
                plan: body.plan,
                runId: body.runId || null,
                scope: body.scope || {},
                maxSteps: body.maxSteps
            });
            const autoStart = body.start === true;
            if (!autoStart) return res.status(201).json(created);
            const started = await svc.sessions.start(created.session.sessionId, owner);
            return res.status(201).json(started);
        } catch (err) { sendError(res, err); }
    });

    router.get('/sessions/:sessionId', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json(svc.sessions.view(req.params.sessionId, owner)); }
        catch (err) { sendError(res, err); }
    });

    router.get('/sessions/:sessionId/actions', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json({ actions: svc.sessions.actions(req.params.sessionId, owner) }); }
        catch (err) { sendError(res, err); }
    });

    router.post('/sessions/:sessionId/start', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json(await svc.sessions.start(req.params.sessionId, owner)); }
        catch (err) { sendError(res, err); }
    });

    router.post('/sessions/:sessionId/pause', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json(svc.sessions.pause(req.params.sessionId, owner)); }
        catch (err) { sendError(res, err); }
    });

    router.post('/sessions/:sessionId/resume', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json(await svc.sessions.resume(req.params.sessionId, owner)); }
        catch (err) { sendError(res, err); }
    });

    router.post('/sessions/:sessionId/cancel', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json(svc.sessions.cancel(req.params.sessionId, owner)); }
        catch (err) { sendError(res, err); }
    });

    router.post('/sessions/:sessionId/recover', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json(await svc.sessions.recover(req.params.sessionId, owner)); }
        catch (err) { sendError(res, err); }
    });

    router.post('/actions/:actionId/approve', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const out = await svc.sessions.approveAndContinue(req.params.actionId, owner);
            res.json(out);
        } catch (err) { sendError(res, err); }
    });

    router.post('/actions/:actionId/deny', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            res.json(svc.sessions.denyAction(req.params.actionId, owner, { reason: body.reason }));
        } catch (err) { sendError(res, err); }
    });

    router.get('/artifacts/:artifactId', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const out = svc.artifacts.read(req.params.artifactId, owner);
            const includeContent = req.query.content === '1' || req.query.content === 'true';
            res.json({
                artifact: out.artifact,
                ...(includeContent ? { contentBase64: out.contentBase64 } : {})
            });
        } catch (err) { sendError(res, err); }
    });

    router.get('/kill-switch', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json(svc.killSwitch.state(owner)); }
        catch (err) { sendError(res, err); }
    });

    router.post('/kill-switch', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            if (body.engaged === false) {
                const out = svc.killSwitch.disengage(owner, { engagedBy: owner });
                return res.json(out);
            }
            res.json(svc.killSwitch.engage(owner, { reason: body.reason, engagedBy: owner }));
        } catch (err) { sendError(res, err); }
    });

    return router;
}

module.exports = { createComputerRouter, ownerOf, sendError };
