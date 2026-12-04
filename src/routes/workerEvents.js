// P9 canonical event stream (SSE with Last-Event-ID replay).
const express = require('express');
const { CanonicalEventStream } = require('../services/events/canonicalEventStream');

function createWorkerEventsRouter({ events = null } = {}) {
    const router = express.Router();
    const stream = events || new CanonicalEventStream();

    function ownerOf(req, res) {
        const owner = req.user && req.user.username;
        if (!owner || typeof owner !== 'string' || !owner.trim()) {
            res.status(401).json({ error: '未授權：請先登入' });
            return null;
        }
        return owner.trim();
    }

    // JSON snapshot for clients that do not hold an SSE connection (VS Code).
    router.get('/tasks/:taskId/events', (req, res) => {
        const owner = ownerOf(req, res);
        if (!owner) return;
        const since = Number(req.query.since);
        try {
            const out = stream.listForTask({
                taskId: req.params.taskId, ownerId: owner,
                since: Number.isFinite(since) && since >= 0 ? since : 0,
                limit: 200
            });
            res.json({ stream: out.stream, events: out.events });
        } catch (err) {
            res.status(err.status || 500).json({ error: err.message, code: err.code });
        }
    });

    router.get('/events', (req, res) => {
        const owner = ownerOf(req, res);
        if (!owner) return;
        const taskId = typeof req.query.taskId === 'string' ? req.query.taskId : null;
        const streamId = typeof req.query.streamId === 'string' ? req.query.streamId : null;
        const headerSince = Number(req.headers['last-event-id']);
        const querySince = Number(req.query.since);
        const since = Number.isFinite(headerSince) && headerSince >= 0 ? headerSince
            : Number.isFinite(querySince) && querySince >= 0 ? querySince : 0;

        let target = null;
        try {
            if (streamId) target = stream.get(streamId, owner);
            else if (taskId) target = stream.latestForTask(taskId, owner);
            else return res.status(400).json({ error: 'taskId or streamId is required', code: 'EVENT_TARGET_REQUIRED' });
            if (!target) return res.status(404).json({ error: 'event stream not found', code: 'EVENT_STREAM_NOT_FOUND' });
        } catch (err) {
            return res.status(err.status || 500).json({ error: err.message, code: err.code });
        }

        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-store',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no'
        });
        if (res.flushHeaders) res.flushHeaders();
        res.write('retry: 3000\n\n');

        let closed = false;
        let heartbeat = null;
        let unsubscribe = null;
        const send = (event) => {
            if (closed) return;
            res.write(`id: ${event.seq}\n`);
            res.write(`event: ${event.type}\n`);
            res.write(`data: ${JSON.stringify({
                eventId: event.eventId, streamId: event.streamId, seq: event.seq,
                type: event.type, taskId: event.taskId, runId: event.runId,
                workerId: event.workerId, dispatchId: event.dispatchId,
                data: event.data, createdAt: event.createdAt
            })}\n\n`);
        };

        try {
            const replay = stream.list({ streamId: target.streamId, ownerId: owner, since, limit: 1000 });
            for (const event of replay) send(event);
            if (target.status === 'closed') {
                closed = true;
                res.write('event: stream.closed\ndata: {}\n\n');
                res.end();
                return;
            }
            unsubscribe = stream.subscribe(target.streamId, (event) => {
                if (event.seq > since) send(event);
            });
        } catch (err) {
            closed = true;
            res.end();
            return;
        }

        heartbeat = setInterval(() => {
            if (!closed) res.write(': keep-alive\n\n');
        }, 15000);
        if (heartbeat.unref) heartbeat.unref();

        const cleanup = () => {
            closed = true;
            if (heartbeat) clearInterval(heartbeat);
            if (unsubscribe) unsubscribe();
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
    });

    return router;
}

module.exports = { createWorkerEventsRouter };
