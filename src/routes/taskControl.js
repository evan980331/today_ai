// P5.9 Task control API: pause / resume / cancel.
// Mounted after authMiddleware; owner comes from the session only.
const express = require('express');
const { TaskControlService } = require('../services/taskControlService');
const { EntryDispatch } = require('../services/entry/entryDispatchService');

const router = express.Router();

function ownerOf(req, res) {
    const owner = req.user && req.user.username;
    if (!owner || typeof owner !== 'string' || !owner.trim()) {
        res.status(401).json({ error: '未授權：請先登入', code: 'OWNER_REQUIRED' });
        return null;
    }
    return owner.trim();
}

function sendError(res, err) {
    const status = err && [400, 401, 404, 409].includes(err.status) ? err.status : 500;
    res.status(status).json({ error: (err && err.message) || '執行失敗', code: err && err.code });
}

function serviceFor(req) {
    if (req.app && req.app.get && req.app.get('taskControlService')) return req.app.get('taskControlService');
    const db = (req.app && req.app.get && req.app.get('sqliteDb')) || null;
    const dispatch = (req.app && req.app.get && req.app.get('entryDispatch')) || EntryDispatch.default({ db });
    return new TaskControlService({ db, dispatch, logger: { warn() {} } });
}

for (const action of ['pause', 'resume', 'cancel']) {
    router.post(`/tasks/:taskId/${action}`, async (req, res) => {
        const owner = ownerOf(req, res);
        if (!owner) return;
        try {
            const out = await serviceFor(req)[action]({ ownerId: owner, taskId: req.params.taskId });
            res.json(out);
        } catch (err) {
            sendError(res, err);
        }
    });
}

module.exports = router;
