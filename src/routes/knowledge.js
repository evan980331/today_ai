// P6 Knowledge Base HTTP API. Mounted in src/app.js AFTER authMiddleware, so
// every endpoint requires an authenticated session. The owner always comes from
// that session (req.user); a client-supplied ownerId is rejected, never trusted.
//
// The API never accepts a raw filesystem path outside the owner's Workspace:
// imports go through KnowledgeService -> resolveSandboxPath (traversal/symlink
// checked). Knowledge content is untrusted data and is never executed.
const express = require('express');
const { KnowledgeService } = require('../services/knowledge/knowledgeService');
const { KnowledgeSearchService } = require('../services/knowledge/knowledgeSearchService');
const { KnowledgeContextService } = require('../services/knowledge/knowledgeContextService');

const router = express.Router();

function ownerOf(req, res) {
    const owner = req.user && req.user.username;
    if (!owner || typeof owner !== 'string' || !owner.trim()) {
        res.status(401).json({ error: '未授權：請先登入' });
        return null;
    }
    return owner.trim();
}

function rejectOwnerFields(body) {
    if (!body || typeof body !== 'object') return;
    if ('ownerId' in body || 'owner_id' in body || 'owner' in body) {
        throw Object.assign(new Error('ownerId must not be supplied by the client'), {
            status: 400, code: 'KNOWLEDGE_FORBIDDEN'
        });
    }
}

function sendError(res, err) {
    const status = err && [400, 401, 403, 404, 409, 413, 422, 503].includes(err.status)
        ? err.status
        : 500;
    const code = err && typeof err.code === 'string' ? err.code : undefined;
    const message = status === 500 ? '知識庫操作失敗' : (err && err.message) || '知識庫操作失敗';
    if (status === 500 && err && err.message) {
        console.error('[Knowledge]', err.message);
    }
    res.status(status).json({ error: message, code });
}

function pickSourceFields(body) {
    rejectOwnerFields(body);
    const allowed = ['workspaceId', 'projectId', 'path', 'relativePath', 'force', 'recursive', 'limit'];
    const unknown = Object.keys(body || {}).find((key) => !allowed.includes(key));
    if (unknown) {
        throw Object.assign(new Error(`field "${unknown}" is not allowed`), {
            status: 400, code: 'KNOWLEDGE_INVALID_INPUT'
        });
    }
    return {
        workspaceId: body.workspaceId ?? null,
        projectId: body.projectId ?? null,
        path: body.path ?? body.relativePath,
        force: body.force === true,
        recursive: body.recursive !== false,
        limit: body.limit
    };
}

function pickTextFields(body) {
    rejectOwnerFields(body);
    const allowed = ['title', 'content', 'projectId', 'workspaceId', 'docType', 'metadata', 'force'];
    const unknown = Object.keys(body || {}).find((key) => !allowed.includes(key));
    if (unknown) {
        throw Object.assign(new Error(`field "${unknown}" is not allowed`), {
            status: 400, code: 'KNOWLEDGE_INVALID_INPUT'
        });
    }
    return {
        title: body.title,
        content: body.content,
        projectId: body.projectId ?? null,
        workspaceId: body.workspaceId ?? null,
        docType: body.docType ?? null,
        metadata: body.metadata ?? {},
        force: body.force === true
    };
}

function pickSearchFields(body) {
    rejectOwnerFields(body);
    const allowed = [
        'query', 'projectId', 'workspaceId', 'sourceIds', 'docTypes',
        'limit', 'mode', 'tokenBudget', 'taskId'
    ];
    const unknown = Object.keys(body || {}).find((key) => !allowed.includes(key));
    if (unknown) {
        throw Object.assign(new Error(`field "${unknown}" is not allowed`), {
            status: 400, code: 'KNOWLEDGE_INVALID_INPUT'
        });
    }
    if (body.taskId !== undefined && body.taskId !== null
        && (typeof body.taskId !== 'string' || !/^task_[0-9a-f]{24}$/.test(body.taskId))) {
        throw Object.assign(new Error('taskId is invalid'), {
            status: 400, code: 'KNOWLEDGE_INVALID_INPUT'
        });
    }
    return {
        query: body.query ?? '',
        projectId: body.projectId ?? null,
        workspaceId: body.workspaceId ?? null,
        sourceIds: body.sourceIds ?? null,
        docTypes: body.docTypes ?? null,
        limit: body.limit,
        mode: body.mode ?? 'auto',
        tokenBudget: body.tokenBudget,
        taskId: body.taskId ?? null
    };
}

function serviceFor(req) {
    if (req.app && req.app.get && req.app.get('knowledgeService')) {
        return req.app.get('knowledgeService');
    }
    return KnowledgeService.default();
}

function searchFor(req, service) {
    if (req.app && req.app.get && req.app.get('knowledgeSearchService')) {
        return req.app.get('knowledgeSearchService');
    }
    return new KnowledgeSearchService({
        db: service.db,
        embeddingProvider: service.embeddingProvider
    });
}

// ---- sources --------------------------------------------------------------

router.get('/knowledge/status', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        res.json(serviceFor(req).stats(owner, { projectId: req.query.projectId || null }));
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/knowledge/sources', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const rows = serviceFor(req).listSources(owner, {
            projectId: req.query.projectId,
            workspaceId: req.query.workspaceId,
            status: req.query.status,
            limit: req.query.limit
        });
        res.json({ sources: rows });
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/knowledge/sources', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const fields = pickSourceFields(req.body || {});
        if (!fields.path) {
            return res.status(400).json({ error: 'path is required', code: 'KNOWLEDGE_INVALID_INPUT' });
        }
        const result = await serviceFor(req).importFile({
            ownerId: owner,
            workspaceId: fields.workspaceId,
            relativePath: fields.path,
            projectId: fields.projectId,
            force: fields.force
        });
        res.status(result.skipped ? 200 : 201).json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/knowledge/sources/text', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const fields = pickTextFields(req.body || {});
        const result = await serviceFor(req).importText({ ownerId: owner, ...fields });
        res.status(result.skipped ? 200 : 201).json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/knowledge/sources/directory', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const fields = pickSourceFields(req.body || {});
        const result = await serviceFor(req).importDirectory({
            ownerId: owner,
            workspaceId: fields.workspaceId,
            relativePath: fields.path || '.',
            projectId: fields.projectId,
            recursive: fields.recursive,
            force: fields.force,
            limit: fields.limit
        });
        res.json(result);
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/knowledge/sources/:sourceId', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        res.json(serviceFor(req).getSource(req.params.sourceId, owner));
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/knowledge/sources/:sourceId/documents', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        res.json({
            documents: serviceFor(req).listDocuments(req.params.sourceId, owner, {
                limit: req.query.limit
            })
        });
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/knowledge/sources/:sourceId/reindex', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        rejectOwnerFields(req.body || {});
        res.json(await serviceFor(req).reindex(req.params.sourceId, owner));
    } catch (err) {
        sendError(res, err);
    }
});

router.delete('/knowledge/sources/:sourceId', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        res.json(serviceFor(req).deleteSource(req.params.sourceId, owner));
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/knowledge/documents/:documentId/chunks', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        res.json({
            chunks: serviceFor(req).listChunks(req.params.documentId, owner, {
                limit: req.query.limit
            })
        });
    } catch (err) {
        sendError(res, err);
    }
});

// ---- retrieval ------------------------------------------------------------

router.post('/knowledge/search', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const service = serviceFor(req);
        const fields = pickSearchFields(req.body || {});
        const out = await searchFor(req, service).search({ ownerId: owner, ...fields });
        res.json(out);
    } catch (err) {
        sendError(res, err);
    }
});

router.post('/knowledge/context', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const service = serviceFor(req);
        const fields = pickSearchFields(req.body || {});
        if (fields.taskId) {
            const contextService = (req.app && req.app.get && req.app.get('knowledgeContextService'))
                || new KnowledgeContextService({
                    db: service.db, embeddingProvider: service.embeddingProvider
                });
            const out = await contextService.forTask({
                ownerId: owner, taskId: fields.taskId,
                projectId: fields.projectId, workspaceId: fields.workspaceId,
                query: fields.query, tokenBudget: fields.tokenBudget
            });
            return res.json(out);
        }
        const out = await searchFor(req, service).buildContext({ ownerId: owner, ...fields });
        res.json(out);
    } catch (err) {
        sendError(res, err);
    }
});

router.get('/knowledge/retrievals', async (req, res) => {
    const owner = ownerOf(req, res);
    if (!owner) return;
    try {
        const db = serviceFor(req).db || require('../db/sqliteDb').getSqliteDb();
        const { knowledgeRepositoriesFor } = require('../db/knowledgeRepositories');
        res.json({
            retrievals: knowledgeRepositoriesFor(db).knowledgeRetrievals.list(owner, {
                taskId: req.query.taskId || null,
                limit: req.query.limit
            })
        });
    } catch (err) {
        sendError(res, err);
    }
});

module.exports = router;
