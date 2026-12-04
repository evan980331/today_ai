// P9 Worker drivers, health and brokered permission requests.
const express = require('express');
const { WorkerDriverRegistry } = require('../services/worker/driverRegistry');
const { WorkerRegistry } = require('../services/worker/workerRegistry');
const { PermissionBroker } = require('../services/permissions/broker');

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

function createP9WorkersRouter({ drivers = null, workers = null, permissions = null } = {}) {
    const router = express.Router();
    const driverRegistry = drivers || new WorkerDriverRegistry();
    const workerRegistry = workers || new WorkerRegistry();
    const broker = permissions || new PermissionBroker({ workers: workerRegistry });

    router.get('/drivers', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json(driverRegistry.list(owner)); } catch (err) { sendError(res, err); }
    });

    router.post('/workers/:workerId/probe', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json({ probe: await workerRegistry.probe(req.params.workerId, owner) }); }
        catch (err) { sendError(res, err); }
    });

    router.get('/workers/:workerId/health', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try { res.json({ health: workerRegistry.health(req.params.workerId, owner, { limit: 20 }) }); }
        catch (err) { sendError(res, err); }
    });

    router.get('/permissions', (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            res.json({ requests: broker.list(owner, { status: req.query.status || 'pending', limit: 50 }) });
        } catch (err) { sendError(res, err); }
    });

    router.post('/permissions/:requestId/approve', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            res.json({ request: await broker.approve(req.params.requestId, owner, { remember: body.remember === true }) });
        } catch (err) { sendError(res, err); }
    });

    router.post('/permissions/:requestId/deny', async (req, res) => {
        const owner = ownerOf(req, res); if (!owner) return;
        try {
            res.json({ request: await broker.deny(req.params.requestId, owner) });
        } catch (err) { sendError(res, err); }
    });

    return router;
}

module.exports = { createP9WorkersRouter };
