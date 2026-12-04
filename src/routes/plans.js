// P4-3 Plan API. Mounted after authMiddleware; owner identity always comes
// from the authenticated request. Routes validate and persist plans only.
const express = require('express');
const { PlanService } = require('../services/planService');
const { BackgroundExecutionService } = require('../services/backgroundExecutionService');
const { EntryDispatch } = require('../services/entry/entryDispatchService');

const router = express.Router();

function ownerOf(req, res) {
    const owner = req.user && req.user.username;
    if (!owner || typeof owner !== 'string' || !owner.trim()) {
        res.status(401).json({ error: '未授權：請先登入' });
        return null;
    }
    return owner.trim();
}

function sendError(res, error) {
    const status = error && [400, 404, 409].includes(error.status) ? error.status : 500;
    const payload = {
        error: (error && error.message) || '執行失敗',
        code: error && typeof error.code === 'string' ? error.code : undefined
    };
    if (Array.isArray(error && error.errors)) payload.errors = error.errors;
    res.status(status).json(payload);
}

function objectInput(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw Object.assign(new Error(`${label} must be an object`), { status: 400, code: 'PLAN_INVALID' });
    }
    return value;
}

function pickCreate(body) {
    const input = objectInput(body, 'body');
    const allowed = ['taskId', 'goal', 'steps'];
    const unknown = Object.keys(input).find((key) => !allowed.includes(key));
    if (unknown) throw Object.assign(new Error(`field "${unknown}" is not allowed`), { status: 400, code: 'PLAN_INVALID' });
    return { taskId: input.taskId, goal: input.goal, steps: input.steps };
}

function pickPatch(body) {
    const input = objectInput(body, 'body');
    const allowed = ['expectedVersion', 'goal', 'steps'];
    const unknown = Object.keys(input).find((key) => !allowed.includes(key));
    if (unknown) throw Object.assign(new Error(`field "${unknown}" is immutable`), { status: 400, code: 'PLAN_INVALID' });
    return input;
}

function requireEmptyBody(body) {
    if (body === undefined) return;
    const input = objectInput(body, 'body');
    if (Object.keys(input).length > 0) {
        throw Object.assign(new Error('request body must be empty'), { status: 400, code: 'PLAN_EXECUTION_INVALID' });
    }
}

function pickResume(body) {
    if (body === undefined) return {};
    const input = objectInput(body, 'body');
    const unknown = Object.keys(input).find((key) => key !== 'approval');
    if (unknown) throw Object.assign(new Error(`field "${unknown}" is not allowed`), { status: 400, code: 'PLAN_EXECUTION_INVALID' });
    if (input.approval !== undefined && input.approval !== 'approved') {
        throw Object.assign(new Error('approval must be "approved"'), { status: 400, code: 'PLAN_EXECUTION_INVALID' });
    }
    return input.approval === 'approved' ? { approval: { status: 'approved' } } : {};
}

router.post('/plans', async (req, res) => {
    const ownerId = ownerOf(req, res);
    if (!ownerId) return;
    try {
        const input = pickCreate(req.body);
        const plan = await PlanService.default().createPlan({ ...input, ownerId });
        res.status(201).json({ plan });
    } catch (error) {
        sendError(res, error);
    }
});

router.get('/plans', async (req, res) => {
    const ownerId = ownerOf(req, res);
    if (!ownerId) return;
    try {
        const allowed = ['taskId', 'status'];
        const unknown = Object.keys(req.query).find((key) => !allowed.includes(key));
        if (unknown) throw Object.assign(new Error(`filter "${unknown}" is not allowed`), { status: 400, code: 'PLAN_INVALID' });
        const plans = await PlanService.default().listPlans(ownerId, {
            taskId: req.query.taskId,
            status: req.query.status
        });
        res.json({ plans });
    } catch (error) {
        sendError(res, error);
    }
});

router.get('/plans/:planId', async (req, res) => {
    const ownerId = ownerOf(req, res);
    if (!ownerId) return;
    try {
        const plan = await PlanService.default().getPlan(req.params.planId, ownerId);
        res.json({ plan });
    } catch (error) {
        sendError(res, error);
    }
});

router.patch('/plans/:planId', async (req, res) => {
    const ownerId = ownerOf(req, res);
    if (!ownerId) return;
    try {
        const patch = pickPatch(req.body);
        const plan = await PlanService.default().updatePlan(req.params.planId, ownerId, patch);
        res.json({ plan });
    } catch (error) {
        sendError(res, error);
    }
});

router.post('/plans/:planId/ready', async (req, res) => {
    const ownerId = ownerOf(req, res);
    if (!ownerId) return;
    try {
        if (req.body !== undefined) {
            const input = objectInput(req.body, 'body');
            if (Object.keys(input).length > 0) {
                throw Object.assign(new Error('ready request body must be empty'), { status: 400, code: 'PLAN_INVALID' });
            }
        }
        const plan = await PlanService.default().setPlanReady(req.params.planId, ownerId);
        res.json({ plan });
    } catch (error) {
        sendError(res, error);
    }
});

// Start persists execution state, wakes the singleton background worker,
// and returns immediately; it never waits for an Agent Step.
router.post('/plans/:planId/execute', async (req, res) => {
    const ownerId = ownerOf(req, res);
    if (!ownerId) return;
    try {
        requireEmptyBody(req.body);
        const entry = (req.app && req.app.get && req.app.get('entryDispatch'))
            || (EntryDispatch.modeFor('plan') === 'off' ? null : EntryDispatch.default());
        const execution = await BackgroundExecutionService.default().startBackgroundExecution({ planId: req.params.planId, ownerId, entry });
        res.status(202).json(execution);
    } catch (error) {
        sendError(res, error);
    }
});

router.get('/plans/:planId/progress', async (req, res) => {
    const ownerId = ownerOf(req, res);
    if (!ownerId) return;
    try {
        const progress = await BackgroundExecutionService.default().getExecutionState({ planId: req.params.planId, ownerId });
        res.json(progress);
    } catch (error) {
        sendError(res, error);
    }
});

router.post('/plans/:planId/pause', async (req, res) => {
    const ownerId = ownerOf(req, res);
    if (!ownerId) return;
    try {
        requireEmptyBody(req.body);
        const progress = await BackgroundExecutionService.default().pauseBackgroundExecution({ planId: req.params.planId, ownerId });
        res.json(progress);
    } catch (error) {
        sendError(res, error);
    }
});

router.post('/plans/:planId/resume', async (req, res) => {
    const ownerId = ownerOf(req, res);
    if (!ownerId) return;
    try {
        const options = pickResume(req.body);
        const entry = (req.app && req.app.get && req.app.get('entryDispatch'))
            || (EntryDispatch.modeFor('plan') === 'off' ? null : EntryDispatch.default());
        const progress = await BackgroundExecutionService.default().resumeBackgroundExecution({ planId: req.params.planId, ownerId, ...options, entry });
        res.json(progress);
    } catch (error) {
        sendError(res, error);
    }
});

router.post('/plans/:planId/cancel', async (req, res) => {
    const ownerId = ownerOf(req, res);
    if (!ownerId) return;
    try {
        requireEmptyBody(req.body);
        const progress = await BackgroundExecutionService.default().cancelBackgroundExecution({ planId: req.params.planId, ownerId });
        res.json(progress);
    } catch (error) {
        sendError(res, error);
    }
});

module.exports = router;
