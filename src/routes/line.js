// LINE Bridge v1 — HTTP adapter for LINE Messaging API.
//
// Routes are mounted in src/app.js BEFORE the cookie auth middleware and
// before the global express.json() middleware, because:
//   - LINE webhook carries no session cookie; it is authenticated by
//     x-line-signature over the raw request body (Channel Secret).
//   - The local Connector authenticates with X-Connector-Secret
//     (LINE_CONNECTOR_SECRET), not with the web session cookie.
//   - The webhook route needs the raw body for signature verification; the
//     remaining routes parse JSON themselves.
//
// None of these endpoints expose arbitrary file access or command execution.
// The Connector transport is limited to claim/complete/fail/heartbeat on
// LINE bridge messages only.

const express = require('express');
const { LineRelay } = require('../services/lineRelay');
const realLineClient = require('../services/lineClient');

function createLineRouter({ relay = null, lineClient = null } = {}) {
    const r = express.Router();
    const effectiveRelay = relay || LineRelay.default({ lineClient: lineClient || realLineClient });
    const lc = lineClient || realLineClient;
    const CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET || '';

    function sendJson(res, status, payload) {
        res.status(status).type('application/json').send(JSON.stringify(payload));
    }

    function connectorAuth(req) {
        const secret = req.headers['x-connector-secret'];
        if (!secret || secret !== effectiveRelay.connectorSecret) {
            return false;
        }
        return true;
    }

    // GET /api/line/webhook — normal response for webhook URL registration /
    // connectivity checks in the LINE developer console. No side effects.
    r.get('/webhook', (_req, res) => {
        sendJson(res, 200, { ok: true, service: 'today-ai-line-bridge', version: '1.0' });
    });

    // POST /api/line/webhook — LINE webhook.
    // Body is raw JSON; signature is verified BEFORE any parsing.
    r.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
        const start = Date.now();
        try {
            const signature = req.headers['x-line-signature'];
            if (!CHANNEL_SECRET) {
                // Misconfigured relay: fail closed, never enqueue unverified events.
                console.warn('[LINE] webhook rejected: LINE_CHANNEL_SECRET not configured');
                return sendJson(res, 500, { error: 'relay not configured' });
            }
            const rawBody = req.body;
            if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
                return sendJson(res, 400, { error: 'empty body' });
            }
            if (rawBody.length > 1024 * 1024) {
                return sendJson(res, 413, { error: 'body too large' });
            }
            if (!effectiveRelay.verifySignature(rawBody, CHANNEL_SECRET, signature)) {
                return sendJson(res, 401, { error: 'invalid signature' });
            }

            let payload;
            try { payload = JSON.parse(rawBody.toString('utf8')); } catch {
                return sendJson(res, 400, { error: 'invalid json' });
            }
            const events = Array.isArray(payload.events) ? payload.events : [];

            const results = [];
            for (const event of events) {
                const ingestion = await effectiveRelay.ingestEvent(event);
                results.push(ingestion.reason);
                // Best-effort immediate ack via short-lived replyToken. Never
                // delay the 2xx response for LINE, and never fail the webhook
                // because the ack could not be delivered.
                if (ingestion.created && ingestion.message && ingestion.message.replyToken) {
                    try {
                        await lc.replyMessage(ingestion.message.replyToken, LineRelay.ackText());
                    } catch (e) {
                        console.warn(`[LINE] ack reply failed for user ${ingestion.message.lineUserId}: ${lc.maskError(e)}`);
                    }
                }
            }

            return sendJson(res, 200, { ok: true, processed: events.length, results });
        } catch (err) {
            console.error(`[LINE] webhook error: ${lc.maskError(err)}`);
            return sendJson(res, 500, { error: 'webhook failed' });
        } finally {
            const elapsed = Date.now() - start;
            if (elapsed > 2000) {
                console.warn(`[LINE] slow webhook: ${elapsed}ms`);
            }
        }
    });

    // POST /api/line/messages/claim — Connector claims the next pending message.
    r.post('/messages/claim', express.json(), async (req, res) => {
        if (!connectorAuth(req)) {
            return sendJson(res, 401, { error: 'invalid connector credentials' });
        }
        const { connectorId } = req.body || {};
        if (!connectorId || typeof connectorId !== 'string') {
            return sendJson(res, 400, { error: 'connectorId is required' });
        }
        try {
            const message = await effectiveRelay.claimNext({ connectorId });
            if (!message) return sendJson(res, 204, { ok: true, message: null });
            return sendJson(res, 200, { ok: true, message });
        } catch (err) {
            console.error(`[LINE] claim error: ${lc.maskError(err)}`);
            const status = err.status || 500;
            return sendJson(res, status, { error: err.message || 'claim failed' });
        }
    });

    // POST /api/line/messages/:id/complete — Connector reports Agent execution success.
    // Result is pushed to LINE via Push Message. Push failure only affects
    // delivery_status (retryable), never re-runs the Agent, and never loses
    // the result.
    r.post('/messages/:id/complete', express.json(), async (req, res) => {
        if (!connectorAuth(req)) {
            return sendJson(res, 401, { error: 'invalid connector credentials' });
        }
        const { id } = req.params;
        const { connectorId } = req.body || {};
        const { resultText } = req.body || {};
        if (!connectorId || typeof connectorId !== 'string') {
            return sendJson(res, 400, { error: 'connectorId is required' });
        }
        try {
            const row = await effectiveRelay.reportExecutionCompleted({ id, connectorId, resultText: resultText || null });
            // Push final result to LINE. Push failure is recorded separately
            // (delivery_status = failed, retryable); Agent execution result
            // stays 'completed' and result_text is preserved.
            if (row.executionStatus === 'completed' && resultText && row.lineUserId) {
                try {
                    await lc.pushMessage(row.lineUserId, [String(resultText)]);
                    const sent = await effectiveRelay.markPushSent({ id, connectorId });
                    row.deliveryStatus = sent ? sent.deliveryStatus : row.deliveryStatus;
                } catch (e) {
                    try {
                        await effectiveRelay.markPushFailed({ id, connectorId, errorSummary: `LINE push failed: ${lc.maskError(e)}` });
                    } catch (markErr) {
                        console.warn(`[LINE] could not mark push-failed message ${id}: ${lc.maskError(markErr)}`);
                    }
                    console.warn(`[LINE] push failed for message ${id}, marked retryable`);
                    row.deliveryStatus = 'failed';
                    return sendJson(res, 200, { ok: true, pushed: false, message: row });
                }
            }
            return sendJson(res, 200, { ok: true, pushed: row.deliveryStatus === 'sent', message: row });
        } catch (err) {
            console.error(`[LINE] complete error: ${lc.maskError(err)}`);
            const status = err.status || 500;
            return sendJson(res, status, { error: err.message || 'complete failed' });
        }
    });

    // POST /api/line/messages/:id/fail — Connector reports Agent execution failure.
    // This is an Agent error (distinct from LINE delivery failure). An error
    // summary is pushed to LINE if possible.
    r.post('/messages/:id/fail', express.json(), async (req, res) => {
        if (!connectorAuth(req)) {
            return sendJson(res, 401, { error: 'invalid connector credentials' });
        }
        const { id } = req.params;
        const { connectorId, errorSummary } = req.body || {};
        if (!connectorId || typeof connectorId !== 'string') {
            return sendJson(res, 400, { error: 'connectorId is required' });
        }
        try {
            const row = await effectiveRelay.reportExecutionFailed({ id, connectorId, errorSummary: errorSummary || 'agent failed' });
            // Best-effort: inform the LINE user of the Agent failure.
            if (row.executionStatus === 'failed' && row.lineUserId) {
                try {
                    await lc.pushMessage(row.lineUserId, [`處理失敗：${String(row.errorSummary || '未知錯誤').slice(0, 500)}`]);
                    await effectiveRelay.markDeliverySent({ id, connectorId });
                } catch (e) {
                    try {
                        await effectiveRelay.markPushFailed({ id, connectorId, errorSummary: `LINE push of error failed: ${lc.maskError(e)}` });
                    } catch (markErr) {
                        console.warn(`[LINE] could not mark push-failed error message ${id}: ${lc.maskError(markErr)}`);
                    }
                }
            }
            return sendJson(res, 200, { ok: true, message: row });
        } catch (err) {
            console.error(`[LINE] fail error: ${lc.maskError(err)}`);
            const status = err.status || 500;
            return sendJson(res, status, { error: err.message || 'fail failed' });
        }
    });

    // POST /api/line/messages/:id/renew — Connector renews the claim lease
    // while a long Agent execution is still running.
    r.post('/messages/:id/renew', express.json(), async (req, res) => {
        if (!connectorAuth(req)) {
            return sendJson(res, 401, { error: 'invalid connector credentials' });
        }
        const { id } = req.params;
        const { connectorId } = req.body || {};
        if (!connectorId || typeof connectorId !== 'string') {
            return sendJson(res, 400, { error: 'connectorId is required' });
        }
        try {
            const row = await effectiveRelay.renewLease({ id, connectorId });
            return sendJson(res, 200, { ok: true, leaseExpiresAt: row.leaseExpiresAt });
        } catch (err) {
            console.error(`[LINE] renew error: ${lc.maskError(err)}`);
            const status = err.status || 500;
            return sendJson(res, status, { error: err.message || 'renew failed' });
        }
    });

    // POST /api/line/heartbeat — Connector reports online status.
    r.post('/heartbeat', express.json(), async (req, res) => {
        if (!connectorAuth(req)) {
            return sendJson(res, 401, { error: 'invalid connector credentials' });
        }
        const { connectorId } = req.body || {};
        if (!connectorId) return sendJson(res, 400, { error: 'connectorId is required' });
        try {
            await effectiveRelay.heartbeat({ connectorId });
            return sendJson(res, 200, { ok: true });
        } catch (err) {
            return sendJson(res, 500, { error: 'heartbeat failed' });
        }
    });

    // GET /api/line/status — relay + connector online status (public read).
    r.get('/status', async (_req, res) => {
        try {
            const status = await effectiveRelay.status({});
            return sendJson(res, 200, { ok: true, ...status });
        } catch (err) {
            return sendJson(res, 500, { error: 'status failed' });
        }
    });

    // GET /api/line/health — lightweight health check.
    r.get('/health', (_req, res) => {
        sendJson(res, 200, { ok: true, service: 'line-bridge-relay' });
    });

    return r;
}

// Default router for production mounting (uses env-configured relay).
const defaultRelay = LineRelay.default({ lineClient: realLineClient });
const router = createLineRouter({ relay: defaultRelay, lineClient: realLineClient });

module.exports = router;
module.exports.createLineRouter = createLineRouter;
