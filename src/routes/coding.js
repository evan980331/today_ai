// P5.6/P5.7 coding API. Mounted after authMiddleware: the owner always comes
// from the logged-in session, never from the client body.
//
// Every endpoint delegates to WorkspaceRepoService (which itself reuses the
// Worker/Proposal/Checkpoint/Artifact stack). No route here runs git, npm or a
// model directly, and no route writes a file outside the workspace.
const express = require('express');
const { WorkspaceRepoService } = require('../services/workspaceRepoService');
const { buildTaskSnapshot } = require('../services/gateway/gatewayStatus');
const { withUnitOfWork } = require('../db/sqliteUnitOfWork');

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
    const status = err && Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    const code = err && typeof err.code === 'string' ? err.code : undefined;
    res.status(status).json({ error: (err && err.message) || '執行失敗', code });
}

function dbOf(req) {
    return (req.app && req.app.get && req.app.get('sqliteDb')) || null;
}

function repoService(req) {
    return new WorkspaceRepoService({
        db: dbOf(req),
        logger: { warn() {} }
    });
}

function loadTask(req, res, owner, taskId = req.params.taskId) {
    const task = withUnitOfWork((repos) => repos.tasks.getByOwner(taskId, owner), { db: dbOf(req) });
    if (!task) {
        res.status(404).json({ error: '找不到此 Task', code: 'TASK_NOT_FOUND' });
        return null;
    }
    return task;
}

// GET /api/tasks/:taskId/snapshot — read model: run/session/queue/checkpoint/
// handoff/artifacts/events, owner scoped.
router.get('/tasks/:taskId/snapshot', (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        res.json(buildTaskSnapshot({ taskId: req.params.taskId, ownerId: owner, db: dbOf(req) }));
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/tasks/:taskId/diff — git status + staged/unstaged diff. Registers a
// diff artifact when there is output.
router.get('/tasks/:taskId/diff', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        if (!loadTask(req, res, owner)) return;
        res.json(await repoService(req).collectDiff({ ownerId: owner, taskId: req.params.taskId }));
    } catch (e) {
        sendError(res, e);
    }
});

// POST /api/tasks/:taskId/coding/prepare — branch + clean-tree check + checkpoint.
router.post('/tasks/:taskId/coding/prepare', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        if (!loadTask(req, res, owner)) return;
        res.json(await repoService(req).prepareCodingTask({ ownerId: owner, taskId: req.params.taskId }));
    } catch (e) {
        sendError(res, e);
    }
});

// POST /api/tasks/:taskId/coding/changes { changes: [{path, content|null}] } —
// creates a Change Proposal through the existing Proposal Service.
router.post('/tasks/:taskId/coding/changes', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        if (!loadTask(req, res, owner)) return;
        res.status(201).json(await repoService(req).submitChanges({
            ownerId: owner,
            taskId: req.params.taskId,
            changes: req.body && req.body.changes
        }));
    } catch (e) {
        sendError(res, e);
    }
});

// POST /api/tasks/:taskId/coding/tests — fixed `npm test` in the repo directory.
router.post('/tasks/:taskId/coding/tests', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        if (!loadTask(req, res, owner)) return;
        const timeoutMs = req.body && Number(req.body.timeoutMs) > 0 ? Number(req.body.timeoutMs) : 300000;
        const testTarget = req.body && typeof req.body.testTarget === 'string' ? req.body.testTarget : null;
        res.json(await repoService(req).runTests({ ownerId: owner, taskId: req.params.taskId, timeoutMs, testTarget }));
    } catch (e) {
        sendError(res, e);
    }
});

// POST /api/tasks/:taskId/coding/finalize — diff artifact + checkpoint + handoff.
router.post('/tasks/:taskId/coding/finalize', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        if (!loadTask(req, res, owner)) return;
        res.json(await repoService(req).finalizeTask({
            ownerId: owner,
            taskId: req.params.taskId,
            fromWorkerId: (req.body && req.body.fromWorkerId) || 'coding-worker'
        }));
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/tasks/:taskId/diff/file?path= — before/after contents for the
// native VS Code diff editor.
router.get('/tasks/:taskId/diff/file', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        if (!loadTask(req, res, owner)) return;
        res.json(await repoService(req).fileDiff({
            ownerId: owner,
            taskId: req.params.taskId,
            filePath: req.query.path
        }));
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/tasks/:taskId/artifacts/:artifactId/content — owner-scoped text
// artifact contents (never a filesystem path from the client).
router.get('/tasks/:taskId/artifacts/:artifactId/content', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        if (!loadTask(req, res, owner)) return;
        const { ArtifactPresentationService } = require('../services/gateway/artifactService');
        res.json(new ArtifactPresentationService({ db: dbOf(req) }).readArtifact({
            artifactId: req.params.artifactId,
            ownerId: owner,
            taskId: req.params.taskId
        }));
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/tasks/:taskId/artifacts — artifact metadata only (no download URL).
router.get('/tasks/:taskId/artifacts', (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const snapshot = buildTaskSnapshot({ taskId: req.params.taskId, ownerId: owner, db: dbOf(req) });
        res.json({ artifacts: snapshot.artifacts });
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/handoffs?taskId= — durable handoffs for one owned Task.
router.get('/handoffs', (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const taskId = (req.query && req.query.taskId) || null;
        if (!taskId) return res.status(400).json({ error: '需要 taskId', code: 'TASK_REQUIRED' });
        if (!loadTask(req, res, owner, taskId)) return;
        const rows = withUnitOfWork((repos) => repos.engine.handoffs.listByTask(taskId), { db: dbOf(req) });
        res.json({ handoffs: rows });
    } catch (e) {
        sendError(res, e);
    }
});

// POST /api/workspaces/resolve { repositoryPath, name? } — bind the folder the
// user opened in VS Code to an isolated Core workspace (reuse or local clone).
router.post('/workspaces/resolve', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = req.body || {};
        res.status(200).json(await repoService(req).resolveLocalRepository({
            ownerId: owner,
            sourcePath: body.repositoryPath,
            name: body.name
        }));
    } catch (e) {
        sendError(res, e);
    }
});

// GET /api/workspaces/:workspaceId/repo — attached repo + status (200 even when
// nothing is attached, so the extension can render an empty state).
router.get('/workspaces/:workspaceId/repo', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const service = repoService(req);
        const row = withUnitOfWork((repos) => repos.workspaces.getById(req.params.workspaceId), { db: dbOf(req) });
        if (!row || (row.ownerId && row.ownerId !== owner)) {
            return res.status(404).json({ error: '找不到此 Workspace', code: 'WORKSPACE_NOT_FOUND' });
        }
        const attached = !!(row.gitSubdir || row.gitRepository);
        if (!attached) return res.json({ workspaceId: row.workspaceId, attached: false });
        const status = await service.repositoryStatus({ ownerId: owner, workspaceId: row.workspaceId });
        res.json({ workspaceId: row.workspaceId, attached: true, subdir: row.gitSubdir || '.', ...status });
    } catch (e) {
        sendError(res, e);
    }
});

// POST /api/workspaces/:workspaceId/repo/clone { url | sourcePath, directory?, branch? }
router.post('/workspaces/:workspaceId/repo/clone', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = req.body || {};
        const service = repoService(req);
        const out = body.sourcePath
            ? await service.cloneLocalRepository({
                ownerId: owner, workspaceId: req.params.workspaceId,
                sourcePath: body.sourcePath, directory: body.directory, branch: body.branch
            })
            : await service.cloneRepository({
                ownerId: owner, workspaceId: req.params.workspaceId,
                url: body.url, directory: body.directory, branch: body.branch
            });
        res.status(201).json(out);
    } catch (e) {
        sendError(res, e);
    }
});

// POST /api/workspaces/:workspaceId/repo/attach { repositoryPath? }
router.post('/workspaces/:workspaceId/repo/attach', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const body = req.body || {};
        const out = await repoService(req).attachRepository({
            ownerId: owner,
            workspaceId: req.params.workspaceId,
            repositoryPath: body.repositoryPath || '.',
            branch: body.branch || null
        });
        res.json(out);
    } catch (e) {
        sendError(res, e);
    }
});

module.exports = router;
