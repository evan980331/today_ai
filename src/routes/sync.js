// P7 sync / backup HTTP API. Mounted after authMiddleware: every endpoint
// requires a signed-in owner. Provider credentials are never returned; status
// exposes only name/configured/enabled.
const express = require('express');
const { defaultSyncService } = require('../services/sync/syncService');
const { BackupManager, RESTORE_CONFIRMATION } = require('../services/p7/backupManager');
const { toHttpStatus } = require('../services/domainErrors');

function sendError(res, err, context) {
    const status = toHttpStatus(err, 500);
    if (status >= 500) console.error(`[P7 ${context}]`, err && err.message);
    res.status(status).json({
        error: status >= 500 ? `${context} failed` : (err && err.message) || `${context} failed`,
        ...(err && err.code ? { code: err.code } : {})
    });
}

function createSyncRouter({ syncService = defaultSyncService(), backupManager = null } = {}) {
    const router = express.Router();
    // Construct lazily so importing the app never touches the database.
    let backups = backupManager;
    const manager = () => {
        if (!backups) backups = new BackupManager({ dbPath: require('../db/sqliteDb').getDefaultDbPath() });
        return backups;
    };

    router.get('/sync/status', (req, res) => {
        try {
            const status = syncService.status();
            const summary = manager().summary();
            delete summary.directory;
            res.json({ ...status, backups: summary });
        } catch (err) {
            sendError(res, err, 'sync status');
        }
    });

    router.post('/sync/run', async (req, res) => {
        try {
            const limit = req.body && req.body.limit !== undefined ? Number(req.body.limit) : undefined;
            const result = await syncService.syncOnce({
                limit: Number.isFinite(limit) ? limit : undefined
            });
            res.json(result);
        } catch (err) {
            sendError(res, err, 'sync run');
        }
    });

    router.get('/sync/runs', (req, res) => {
        try {
            res.json({ runs: syncService.listRuns(Number(req.query.limit) || 20) });
        } catch (err) {
            sendError(res, err, 'sync runs');
        }
    });

    router.get('/sync/conflicts', (req, res) => {
        try {
            res.json({ conflicts: syncService.listConflicts(Number(req.query.limit) || 50) });
        } catch (err) {
            sendError(res, err, 'sync conflicts');
        }
    });

    router.post('/sync/conflicts/:conflictId/resolve', (req, res) => {
        try {
            const resolution = req.body && req.body.resolution === 'deferred' ? 'deferred' : 'local_wins';
            const conflict = syncService.resolveConflict(req.params.conflictId, { resolution });
            res.json({ conflict });
        } catch (err) {
            sendError(res, err, 'sync conflict resolve');
        }
    });

    router.post('/sync/retry-failed', (req, res) => {
        try {
            const limit = Number(req.body && req.body.limit) || 50;
            res.json({ requeued: syncService.retryFailed(limit) });
        } catch (err) {
            sendError(res, err, 'sync retry');
        }
    });

    router.get('/sync/backups', (req, res) => {
        try {
            res.json({
                backups: manager().list(Number(req.query.limit) || 20),
                summary: manager().summary()
            });
        } catch (err) {
            sendError(res, err, 'backup list');
        }
    });

    router.post('/sync/backups', (req, res) => {
        try {
            const trigger = req.body && req.body.trigger === 'automatic' ? 'automatic' : 'manual';
            const backup = manager().create({ trigger });
            res.status(201).json({ backup });
        } catch (err) {
            sendError(res, err, 'backup create');
        }
    });

    router.post('/sync/backups/:name/verify', (req, res) => {
        try {
            res.json({ verification: manager().verify(req.params.name) });
        } catch (err) {
            sendError(res, err, 'backup verify');
        }
    });

    router.post('/sync/backups/:name/restore', (req, res) => {
        try {
            const confirm = req.body && req.body.confirm;
            if (confirm !== RESTORE_CONFIRMATION) {
                return res.status(400).json({
                    error: `restore requires confirmation "${RESTORE_CONFIRMATION}"`,
                    code: 'RESTORE_CONFIRMATION_REQUIRED'
                });
            }
            res.json(manager().restore(req.params.name, { confirm }));
        } catch (err) {
            sendError(res, err, 'backup restore');
        }
    });

    return router;
}

module.exports = { createSyncRouter };
