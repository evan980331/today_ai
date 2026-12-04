// P4-1/P4-2 task HTTP API. Mounted in src/app.js AFTER authMiddleware, so
// every endpoint requires authentication; the owner always comes from the
// logged-in session (req.user) — never from the client body.
//
// Minimal set only: create / list / get / patch. No delete endpoint,
// retry API, or client mutation of server-managed execution references.
// P4-6 task queue API. Same auth/owner rules: the owner comes from the
// logged-in session; clients can only read their own queue entries and
// can never mutate workerId, ownerId, or executionId.
const express = require('express');
const { TaskService } = require('../services/taskService');
const { TaskQueueService } = require('../services/taskQueueService');
const { EngineDispatch } = require('../services/engine/engineDispatch');
const { EntryDispatch } = require('../services/entry/entryDispatchService');
const { buildTaskOverview } = require('../services/gateway/gatewayStatus');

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
    const status = err && (err.status === 400 || err.status === 404 || err.status === 409) ? err.status : 500;
    const code = err && typeof err.code === 'string' ? err.code : undefined;
    res.status(status).json({ error: (err && err.message) || '執行失敗', code });
}

function objectInput(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw Object.assign(new Error(`${label} must be an object`), { status: 400, code: 'TASK_INVALID' });
    }
    return value;
}

function pickCreate(body) {
    const src = objectInput(body, 'body');
    const allowed = ['conversationId', 'workspaceId', 'title', 'goal', 'priority'];
    const unknown = Object.keys(src).find((key) => !allowed.includes(key));
    if (unknown) {
        throw Object.assign(new Error(`field "${unknown}" is not allowed`), { status: 400, code: 'TASK_INVALID' });
    }
    return {
        conversationId: src.conversationId,
        workspaceId: src.workspaceId,
        title: src.title,
        goal: src.goal,
        priority: src.priority
    };
}

function pickPatch(body) {
    const src = objectInput(body, 'body');
    const patch = {};
    for (const k of ['title', 'goal', 'status', 'priority']) {
        if (src[k] !== undefined) patch[k] = src[k];
    }
    const unknown = Object.keys(src).filter((k) => !['title', 'goal', 'status', 'priority'].includes(k));
    if (unknown.length > 0) {
        throw Object.assign(new Error(`field "${unknown[0]}" is immutable`), { status: 400, code: 'TASK_INVALID' });
    }
    if (Object.keys(src).length === 0) {
        throw Object.assign(new Error('patch must contain at least one mutable field'), { status: 400, code: 'TASK_INVALID' });
    }
    return patch;
}

function pickFilters(query) {
    const src = objectInput(query, 'query');
    const allowed = ['conversationId', 'workspaceId', 'status', 'limit'];
    const unknown = Object.keys(src).find((key) => !allowed.includes(key));
    if (unknown) {
        throw Object.assign(new Error(`filter "${unknown}" is not allowed`), { status: 400, code: 'TASK_INVALID' });
    }
    return {
        conversationId: src.conversationId === undefined ? null : src.conversationId,
        workspaceId: src.workspaceId === undefined ? null : src.workspaceId,
        status: src.status === undefined ? null : src.status,
        limit: src.limit
    };
}

// POST /api/tasks { conversationId, workspaceId, title, goal, priority? }.
router.post('/tasks', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = pickCreate(req.body);
        const task = await TaskService.default().createTask({
            ownerId: owner,
            ...body
        });
        res.status(201).json(task);
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/tasks?conversationId=&workspaceId=&status=&limit= .
router.get('/tasks', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const tasks = await TaskService.default().listTasks(owner, pickFilters(req.query));
        res.json({ tasks });
    } catch (e) {
        sendError(res, e);
    }
});

// POST /api/tasks/:taskId/dispatch { wait? } — P2.1 feature-flagged dispatch.
// off: legacy path decides; shadow: comparison only (no execution); on: engine
// owns the queue row and `deduped` tells the legacy path to skip the task.
router.post('/tasks/:taskId/dispatch', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        // P4.1: an injected unified entry owns the decision. Without one the
        // P2 EngineDispatch behaviour is preserved exactly (including its flag).
        const entry = req.app && req.app.get && req.app.get('entryDispatch');
        if (entry) {
            const out = await entry.dispatchTask({
                taskId: req.params.taskId,
                ownerId: owner,
                wait: body.wait === true
            });
            return res.json(out);
        }
        const dispatcher = (req.app && req.app.get && req.app.get('engineDispatch')) || EngineDispatch.default();
        const out = await dispatcher.dispatch({
            taskId: req.params.taskId,
            ownerId: owner,
            wait: body.wait === true
        });
        res.json(out);
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/tasks/queue (owner-scoped, queue order).
// NOTE: defined before /tasks/:taskId so "queue" is not parsed as an id.
router.get('/tasks/queue', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const queue = await TaskQueueService.default().listQueue(owner);
        res.json({ queue });
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/tasks/queue/:taskId (owner-scoped single entry).
router.get('/tasks/queue/:taskId', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const entry = await TaskQueueService.default().getQueueEntry(req.params.taskId, owner);
        if (!entry) {
            return res.status(404).json({ error: 'queue entry not found', code: 'QUEUE_NOT_FOUND' });
        }
        res.json(entry);
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/tasks/overview?limit=&status= — P5.18 Tasks list read model.
// One batched query set returns each Task with its latest dispatch, queue row,
// run and checkpoint, so the sidebar can distinguish pending / queued / running
// without a snapshot request per Task. Defined before /tasks/:taskId.
router.get('/tasks/overview', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const limit = req.query.limit === undefined ? 20 : Number(req.query.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
            return res.status(400).json({ error: 'limit must be 1-100', code: 'TASK_INVALID' });
        }
        const status = req.query.status === undefined ? null : String(req.query.status);
        res.json(buildTaskOverview({
            db: (req.app && req.app.get && req.app.get('sqliteDb')) || null,
            ownerId: owner,
            limit,
            status
        }));
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/tasks/:taskId (owner-scoped).
router.get('/tasks/:taskId', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const task = await TaskService.default().getTask(req.params.taskId, owner);
        res.json(task);
    } catch (e) {
        sendError(res, e);
    }
});

// PATCH /api/tasks/:taskId { title?, goal?, status?, priority? }.
router.patch('/tasks/:taskId', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const task = await TaskService.default().updateTask(req.params.taskId, owner, pickPatch(req.body));
        res.json(task);
    } catch (e) {
        sendError(res, e);
    }
});

module.exports = router;
