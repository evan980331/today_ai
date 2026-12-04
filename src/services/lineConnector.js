// Today AI — LINE Bridge v1 Local Connector.
//
// A long-running, Windows-first service that polls the relay (local
// Express server by default; public HTTPS relay in production) for pending
// LINE messages, executes them through the existing agentOrchestrator
// (no new Agent system), and reports results back so they can be pushed
// to LINE via Push Message.
//
// Transport contract (HTTP polling, replaceable later with Cloudflare
// Worker / Tunnel / WebSocket without touching the Agent core):
//   POST {relayUrl}/api/line/messages/claim   {connectorId}  -> message
//   POST {relayUrl}/api/line/messages/:id/complete {connectorId, resultText?}
//   POST {relayUrl}/api/line/messages/:id/fail   {connectorId, errorSummary?}
//   POST {relayUrl}/api/line/heartbeat         {connectorId}
//
// Connector authentication: X-Connector-Secret (LINE_CONNECTOR_SECRET),
// never the web session cookie. The transport surface is limited to the
// four endpoints above — no file access, no command execution.

const crypto = require('crypto');
const { LineAgentAdapter } = require('./lineAgentAdapter');
const lineClient = require('./lineClient');

function sleep(ms, { signal } = {}) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        if (t && t.unref) t.unref();
        if (signal) {
            if (signal.aborted) { clearTimeout(t); reject(new Error('aborted')); return; }
            const onAbort = () => { clearTimeout(t); reject(new Error('aborted')); };
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

function mask(e) {
    return lineClient.maskError(e);
}

const DEFAULT_POLL_MS = 5000;
const DEFAULT_LEASE_MS = 60 * 1000;
const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30000;
const CLAIM_TIMEOUT_MS = 10000;
const REPORT_TIMEOUT_MS = 15000;
const RENEW_TIMEOUT_MS = 10000;

class LineConnector {
    constructor(opts = {}) {
        this.relayUrl = (opts.relayUrl || process.env.LINE_RELAY_URL || 'http://127.0.0.1:3001').replace(/\/+$/, '');
        this.connectorId = opts.connectorId || process.env.LINE_CONNECTOR_ID || `conn_${crypto.randomBytes(12).toString('hex')}`;
        this.connectorSecret = opts.connectorSecret || process.env.LINE_CONNECTOR_SECRET || '';
        this.pollMs = parseInt(opts.pollMs || process.env.LINE_CONNECTOR_POLL_MS || String(DEFAULT_POLL_MS), 10);
        this.leaseMs = parseInt(opts.leaseMs || process.env.LINE_LEASE_MS || String(DEFAULT_LEASE_MS), 10);
        this.agentTimeoutMs = parseInt(opts.agentTimeoutMs || process.env.AGENT_EXECUTION_TIMEOUT_MS || '600000', 10);
        this.sessionId = process.env.LINE_BRIDGE_SESSION_ID || 'line-bridge';
        this.bridgeOwner = process.env.LINE_BRIDGE_OWNER || 'line-bridge';
        this.enabled = process.env.LINE_CONNECTOR_ENABLED === 'true';
        this.adapter = new LineAgentAdapter({
            sessionId: this.sessionId,
            owner: this.bridgeOwner,
        });

        this.running = false;
        this.stopRequested = false;
        this.controller = null;
        this.backoffMs = 0;
        this.inFlight = new Map(); // messageId -> Promise
        this.lastSuccessfulPollAt = null;
        this.lastClaimedAt = null;
        this.lastError = null;
        this.stats = { polled: 0, claimed: 0, executed: 0, pushed: 0, failed: 0, errors: 0 };
    }

    // ── lifecycle ──────────────────────────────────────────────────────

    isRunning() {
        return this.running;
    }

    async start() {
        if (this.running) return this;
        if (!this.enabled) {
            console.log('[LINE Connector] disabled (LINE_CONNECTOR_ENABLED !== true)');
            return this;
        }
        if (!this.connectorSecret || this.connectorSecret.includes('your_') || this.connectorSecret.includes('CHANGE_ME')) {
            console.warn('[LINE Connector] LINE_CONNECTOR_SECRET not configured — connector will not start');
            return this;
        }
        this.running = true;
        this.stopRequested = false;
        this.controller = new AbortController();
        console.log(`[LINE Connector] started id=${this.connectorId} relay=${this.relayUrl} pollMs=${this.pollMs}`);
        // Do not await: the loop runs until stop().
        this._runLoop().catch((e) => {
            console.error(`[LINE Connector] loop fatal: ${mask(e)}`);
            this.running = false;
        });
        return this;
    }

    async stop() {
        if (!this.running) return;
        this.stopRequested = true;
        this.running = false;
        if (this.controller) {
            try { this.controller.abort(); } catch {}
        }
        // Let in-flight claims finish (bounded), then clear.
        await Promise.all(Array.from(this.inFlight.values())).catch(() => {});
        this.inFlight.clear();
        console.log('[LINE Connector] stopped');
    }

    getStatus() {
        return {
            connectorId: this.connectorId,
            running: this.running,
            enabled: this.enabled,
            pollMs: this.pollMs,
            backoffMs: this.backoffMs,
            inFlight: this.inFlight.size,
            lastSuccessfulPollAt: this.lastSuccessfulPollAt,
            lastClaimedAt: this.lastClaimedAt,
            lastError: this.lastError ? String(this.lastError).slice(0, 200) : null,
            stats: { ...this.stats }
        };
    }

    // ── main loop ──────────────────────────────────────────────────────

    async _runLoop() {
        while (this.running && !this.stopRequested) {
            try {
                await this.pollOnce();
                this.backoffMs = 0;
            } catch (e) {
                this.lastError = e;
                this.stats.errors += 1;
                const wait = Math.min(this.backoffMs === 0 ? MIN_BACKOFF_MS : this.backoffMs * 2, MAX_BACKOFF_MS);
                this.backoffMs = wait;
                console.warn(`[LINE Connector] poll failed, backoff ${wait}ms: ${mask(e)}`);
            }
            const waitMs = this.pollMs + this.backoffMs;
            try { await sleep(waitMs, { signal: this.controller.signal }); } catch { /* stop requested */ }
        }
    }

    // ── one poll cycle ─────────────────────────────────────────────────

    async pollOnce() {
        const message = await this.claimNext();
        if (!message) {
            this.lastSuccessfulPollAt = Date.now();
            await this.heartbeat();
            return;
        }
        if (this.inFlight.has(message.id)) {
            // Already being processed (defensive; claim already prevents this).
            return;
        }
        this.stats.claimed += 1;
        const task = this.processMessage(message).finally(() => {
            this.inFlight.delete(message.id);
        });
        this.inFlight.set(message.id, task);
        await task;
    }

    // ── transport ──────────────────────────────────────────────────────

    async _relay(path, { method = 'POST', body = null, timeoutMs = CLAIM_TIMEOUT_MS } = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        if (timer && timer.unref) timer.unref();
        try {
            const res = await fetch(`${this.relayUrl}${path}`, {
                method,
                headers: {
                    'Content-Type': 'application/json',
                    'X-Connector-Secret': this.connectorSecret
                },
                body: body === null ? undefined : JSON.stringify(body),
                signal: controller.signal
            });
            const text = await res.text().catch(() => '');
            if (!res.ok) {
                const err = new Error(`relay ${res.status}: ${text.slice(0, 200)}`);
                err.status = res.status;
                throw err;
            }
            let data = null;
            try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 200) }; }
            return data;
        } finally {
            clearTimeout(timer);
        }
    }

    async claimNext() {
        const data = await this._relay('/api/line/messages/claim', {
            body: { connectorId: this.connectorId },
            timeoutMs: CLAIM_TIMEOUT_MS
        });
        if (!data || data.ok !== true) return null;
        return data.message || null;
    }

    async renewLease(messageId) {
        return this._relay(`/api/line/messages/${encodeURIComponent(messageId)}/renew`, {
            body: { connectorId: this.connectorId },
            timeoutMs: RENEW_TIMEOUT_MS
        });
    }



    async reportExecutionCompleted(messageId, resultText) {
        await this._relay(`/api/line/messages/${encodeURIComponent(messageId)}/complete`, {
            body: { connectorId: this.connectorId, resultText },
            timeoutMs: REPORT_TIMEOUT_MS
        });
    }

    async reportExecutionFailed(messageId, errorSummary) {
        await this._relay(`/api/line/messages/${encodeURIComponent(messageId)}/fail`, {
            body: { connectorId: this.connectorId, errorSummary },
            timeoutMs: REPORT_TIMEOUT_MS
        });
    }

    async heartbeat() {
        try {
            await this._relay('/api/line/heartbeat', { body: { connectorId: this.connectorId }, timeoutMs: CLAIM_TIMEOUT_MS });
        } catch {
            // Heartbeat is best-effort; the next claim re-identifies us.
        }
    }

    // ── message processing ─────────────────────────────────────────────

    // 在 Agent 執行期間定期續租，避免固定租約期限導致長任務被另一個
    // Connector 重複領取。續租失敗表示另一個 Connector 已取得租約，
    // 此 Connector 應立即中止並不再回報結果。
    async _renewalLoop(messageId, { signal }) {
        while (!signal.aborted) {
            try {
                await sleep(Math.max(this.leaseMs / 2, 5000), { signal });
            } catch {
                return; // abort
            }
            if (signal.aborted) return;
            try {
                await this.renewLease(messageId);
            } catch (e) {
                // 續租失敗：租約已過期或被其他 Connector 接管。
                // 中止 Agent 執行，不再嘗試回報結果。
                console.warn(`[LINE Connector] lease renewal failed for message ${messageId}, aborting: ${mask(e)}`);
                try { signal.abort(); } catch {}
                return;
            }
        }
    }

    async processMessage(message) {
        if (!message || !message.id) return;
        const { id, lineUserId, content, resultText } = message;

        // Push-retry path: the Agent already ran and produced resultText;
        // only the LINE push failed previously. Never re-run the Agent.
        // 複用 /complete 路由：路由會以其 LINE Client 推送，並標記
        // delivery_status = sent（推送成功）或 failed/exhausted（推送失敗），
        // 結果保留，永不重跑 Agent。
        if (resultText) {
            try {
                await this.reportExecutionCompleted(id, resultText);
                this.stats.executed += 1;
            } catch (e) {
                await this.reportExecutionFailed(id, `push retry failed: ${mask(e)}`);
                this.stats.failed += 1;
            }
            return;
        }

        // Normal path: execute via the Core⇌LINE adapter, which calls the
        // formal core service (agentOrchestrator). No new Agent engine is
        // created; command policy / filesystem sandbox / workspace ownership
        // all apply exactly as for local users.
        //
        // 租約續期循環在 Agent 執行期間保護租約，避免長任務被另一個
        // Connector 重複領取；續租失敗即中止，舊 Connector 不再回報。
        const abortController = new AbortController();
        const renewalPromise = this._renewalLoop(id, { signal: abortController.signal });

        let result;
        try {
            result = await this.adapter.execute({
                messageId: id,
                content,
                timeoutMs: this.agentTimeoutMs,
                signal: abortController.signal,
            });
        } finally {
            try { abortController.abort(); } catch {}
            await renewalPromise.catch(() => {});
        }

        if (result.executionStatus === 'completed') {
            // Agent 執行成功：回報結果，delivery_status 進入 pending（等待 LINE 推送）。
            await this.reportExecutionCompleted(id, result.resultText);
            this.stats.executed += 1;
        } else {
            // Agent 執行失敗（與 LINE 送達失敗分類不同）。
            await this.reportExecutionFailed(id, result.errorSummary);
            this.stats.failed += 1;
        }
    }
}

module.exports = { LineConnector, DEFAULT_POLL_MS, DEFAULT_LEASE_MS };
