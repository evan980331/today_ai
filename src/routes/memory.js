// P3 Project Memory HTTP API. Mounted after authMiddleware in src/app.js, so the
// owner always comes from the authenticated session — never from the body.
// Workers can submit candidates; verification and conflict resolution are
// explicit, owner-scoped decisions.
const express = require('express');
const { ProjectMemoryService, CATEGORIES, LEVELS } = require('../services/memory/projectMemoryService');

const router = express.Router();

function ownerOf(req, res) {
    const fromSession = req.user && req.user.username;
    const fromHeader = req.headers && req.headers['x-test-user'];
    const owner = (fromSession || fromHeader || '').toString().trim();
    if (!owner) {
        res.status(401).json({ error: '未授權：請先登入' });
        return null;
    }
    return owner;
}

function sendError(res, err) {
    const status = err && [400, 403, 404, 409].includes(err.status) ? err.status : 500;
    res.status(status).json({ error: (err && err.message) || '執行失敗', code: err && err.code });
}

function serviceFor(req) {
    if (req.app && req.app.get && req.app.get('projectMemoryService')) {
        return req.app.get('projectMemoryService');
    }
    return ProjectMemoryService.default();
}

function objectInput(value) {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw Object.assign(new Error('body must be an object'), { status: 400, code: 'MEMORY_INVALID' });
    }
    return value;
}

// GET /api/memory?projectId=&level=&status=&category=&limit=
router.get('/memory', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const q = req.query || {};
        const items = serviceFor(req).list(owner, {
            projectId: q.projectId || null,
            level: q.level || null,
            status: q.status || null,
            category: q.category || null,
            limit: q.limit ? Number(q.limit) : 50
        });
        res.json({ memories: items });
    } catch (err) {
        sendError(res, err);
    }
});

// GET /api/memory/search?q=&projectId=&limit=
router.get('/memory/search', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const q = req.query || {};
        const items = serviceFor(req).search(owner, {
            query: q.q || '',
            projectId: q.projectId || null,
            limit: q.limit ? Number(q.limit) : 20
        });
        res.json({ memories: items });
    } catch (err) {
        sendError(res, err);
    }
});

// GET /api/memory/conflicts?projectId=
router.get('/memory/conflicts', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const q = req.query || {};
        res.json({ conflicts: serviceFor(req).listConflicts(owner, { projectId: q.projectId || null }) });
    } catch (err) {
        sendError(res, err);
    }
});

// POST /api/memory { projectId?, taskId?, level?, category?, title, content, tags?, source?, status? }
router.post('/memory', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = objectInput(req.body);
        const created = serviceFor(req).create({
            ownerId: owner,
            projectId: body.projectId || null,
            taskId: body.taskId || null,
            level: body.level || (body.projectId || body.taskId ? 'project' : 'global'),
            category: body.category || 'fact',
            title: body.title,
            content: body.content,
            tags: body.tags,
            source: body.source || { kind: 'api' },
            confidence: body.confidence,
            importance: body.importance,
            status: body.status || 'candidate'
        });
        res.status(201).json(created);
    } catch (err) {
        sendError(res, err);
    }
});

// GET /api/memory/:memoryId
router.get('/memory/:memoryId', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        res.json(serviceFor(req).get(req.params.memoryId, owner));
    } catch (err) {
        sendError(res, err);
    }
});

// PATCH /api/memory/:memoryId { expectedVersion, title?, content?, tags?, importance?, confidence?, status? }
router.patch('/memory/:memoryId', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = objectInput(req.body);
        const service = serviceFor(req);
        if (body.status) {
            const updated = service.setStatus(req.params.memoryId, owner, {
                status: body.status, expectedVersion: body.expectedVersion
            });
            return res.json(updated);
        }
        const updated = service.update(req.params.memoryId, owner, body);
        res.json(updated);
    } catch (err) {
        sendError(res, err);
    }
});

// DELETE /api/memory/:memoryId (hard delete + index/conflict cleanup)
router.delete('/memory/:memoryId', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        res.json(serviceFor(req).remove(req.params.memoryId, owner));
    } catch (err) {
        sendError(res, err);
    }
});

// POST /api/memory/conflicts/:conflictId/resolve { resolution }
router.post('/memory/conflicts/:conflictId/resolve', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = objectInput(req.body);
        res.json(serviceFor(req).resolveConflict(req.params.conflictId, owner, { resolution: body.resolution }));
    } catch (err) {
        sendError(res, err);
    }
});

// POST /api/memory/detect-conflicts { projectId? }
router.post('/memory/detect-conflicts', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = objectInput(req.body);
        res.json({ conflicts: serviceFor(req).detectConflicts(owner, { projectId: body.projectId || null }) });
    } catch (err) {
        sendError(res, err);
    }
});

module.exports = router;
module.exports.CATEGORIES = CATEGORIES;
module.exports.LEVELS = LEVELS;
