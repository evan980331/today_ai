// P4 worker registry + orchestration HTTP API. Mounted at /api/orchestrator
// after authMiddleware in src/app.js: the owner always comes from the
// authenticated session, never from the body. Kept separate from
// src/routes/workers.js, which is the P0.7 worker-host API.
const express = require('express');
const { WorkerRegistry } = require('../services/worker/workerRegistry');
const { WorkerOrchestrator } = require('../services/worker/workerOrchestrator');

const router = express.Router();

function ownerOf(req, res) {
    const owner = req.user && req.user.username;
    if (!owner || typeof owner !== 'string' || !owner.trim()) {
        res.status(401).json({ error: '未授權：請先登入' });
        return null;
    }
    return owner.trim();
}

function sendError(res, err) {
    const status = err && [400, 403, 404, 409].includes(err.status) ? err.status : 500;
    res.status(status).json({ error: (err && err.message) || '執行失敗', code: err && err.code });
}

function registryFor(req) {
    if (req.app && req.app.get && req.app.get('workerRegistry')) return req.app.get('workerRegistry');
    return WorkerRegistry.default();
}

function orchestratorFor(req) {
    if (req.app && req.app.get && req.app.get('workerOrchestrator')) return req.app.get('workerOrchestrator');
    return WorkerOrchestrator.default();
}

function bodyObject(value) {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw Object.assign(new Error('body must be an object'), { status: 400, code: 'WORKER_INVALID' });
    }
    return value;
}

router.get('/workers', (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        res.json({ workers: registryFor(req).list(owner, { status: req.query.status || null }) });
    } catch (err) { sendError(res, err); }
});

router.post('/workers', (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = bodyObject(req.body);
        const worker = registryFor(req).register({
            ownerId: owner,
            name: body.name,
            description: body.description,
            runtime: body.runtime,
            capabilities: body.capabilities,
            taskTypes: body.taskTypes,
            toolPermissions: body.toolPermissions,
            modelPolicy: body.modelPolicy,
            promptTemplate: body.promptTemplate,
            driver: body.driver
        });
        res.status(201).json({ worker });
    } catch (err) { sendError(res, err); }
});

router.get('/workers/:workerId', (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        res.json({ worker: registryFor(req).get(req.params.workerId, owner) });
    } catch (err) { sendError(res, err); }
});

router.patch('/workers/:workerId', (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        res.json({ worker: registryFor(req).update(req.params.workerId, owner, bodyObject(req.body)) });
    } catch (err) { sendError(res, err); }
});

router.post('/workers/:workerId/disable', (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        res.json({ worker: registryFor(req).disable(req.params.workerId, owner) });
    } catch (err) { sendError(res, err); }
});

router.post('/workers/:workerId/enable', (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        res.json({ worker: registryFor(req).enable(req.params.workerId, owner) });
    } catch (err) { sendError(res, err); }
});

router.get('/workers/:workerId/versions', (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        registryFor(req).get(req.params.workerId, owner);
        res.json({ versions: registryFor(req).versions(req.params.workerId) });
    } catch (err) { sendError(res, err); }
});

// Orchestrator entry: the worker/model choice is made here, never by a client.
router.post('/tasks/:taskId/orchestrate', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = bodyObject(req.body);
        const out = await orchestratorFor(req).dispatch({
            taskId: req.params.taskId,
            ownerId: owner,
            taskType: body.taskType || null,
            requiredCapabilities: body.requiredCapabilities || null,
            estimatedTokens: Number.isInteger(body.estimatedTokens) ? body.estimatedTokens : null,
            toolNames: body.toolNames || [],
            wait: body.wait !== false
        });
        res.json(out);
    } catch (err) { sendError(res, err); }
});

module.exports = router;
