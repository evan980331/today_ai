// LINE Messaging API client (v2).
//
// Implements only what the Bridge needs:
//   - replyMessage(replyToken, messages)  -> reply via short-lived replyToken
//   - pushMessage(to, messages)           -> push to user id (no expiry)
// Both endpoints are HTTPS only. Channel Access Token is read from
// process.env.LINE_CHANNEL_ACCESS_TOKEN at call time and is NEVER logged.
//
// Message limits (LINE Messaging API):
//   - text per message: max 2000 characters
//   - max 5 messages per request
// Longer text is chunked and truncated with an explicit notice so the bridge
// never silently drops content. Internal errors/stack traces are never
// included in messages sent to LINE.
const crypto = require('crypto');

const LINE_API_BASE = 'https://api.line.me/v2/bot';
const MAX_TEXT_CHARS = 2000;
const MAX_MESSAGES_PER_REQUEST = 5;
const REQUEST_TIMEOUT_MS = parseInt(process.env.LINE_REQUEST_TIMEOUT_MS || '15000', 10);

function channelAccessToken() {
    const token = process.env.LINE_CHANNEL_ACCESS_TOKEN || '';
    if (!token || token.includes('your_') || token.includes('CHANGE_ME')) {
        return null;
    }
    return token;
}

function isConfigured() {
    return !!channelAccessToken();
}

// Split text into LINE-safe chunks. Last chunk carries a truncation notice
// when the full text cannot fit within the per-request message cap.
function chunkText(text, { maxChars = MAX_TEXT_CHARS, maxMessages = MAX_MESSAGES_PER_REQUEST } = {}) {
    if (typeof text !== 'string' || text.length === 0) return [];
    const chunks = [];
    let remaining = text;
    while (remaining.length > 0) {
        chunks.push(remaining.slice(0, maxChars));
        remaining = remaining.slice(maxChars);
    }
    if (chunks.length > maxMessages) {
        // 保留 maxMessages-1 則完整訊息，最後一則附加截斷通知並確保
        // 不超過 LINE 單則上限（2000 字元）。
        const notice = '\n…(訊息過長，已截斷)';
        const kept = chunks.slice(0, maxMessages - 1);
        const lastLen = Math.max(0, maxChars - notice.length);
        const last = kept.length ? kept[kept.length - 1].slice(0, lastLen) + notice : notice.slice(0, maxChars);
        kept[kept.length - 1] = last;
        return kept;
    }
    return chunks;
}

function messagesToSend(texts) {
    const messages = [];
    for (const t of texts) {
        if (t && t.length > 0) messages.push({ type: 'text', text: t });
    }
    return messages;
}

function maskError(err) {
    if (!err) return 'unknown error';
    const msg = String(err.message || err);
    return msg.slice(0, 200);
}

async function lineRequest(path, { method = 'POST', body = null, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    const token = channelAccessToken();
    if (!token) {
        const err = new Error('LINE_CHANNEL_ACCESS_TOKEN not configured');
        err.code = 'LINE_NOT_CONFIGURED';
        throw err;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (timer.unref) timer.unref();
    try {
        const res = await fetch(`${LINE_API_BASE}${path}`, {
            method,
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`
            },
            body: body === null ? undefined : JSON.stringify(body),
            signal: controller.signal
        });
        const text = await res.text().catch(() => '');
        if (res.status >= 400) {
            const err = new Error(`LINE API ${res.status}: ${maskError(text || res.statusText)}`);
            err.code = `LINE_${res.status}`;
            err.status = res.status;
            throw err;
        }
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 200) }; }
        return { status: res.status, data };
    } catch (e) {
        if (e && e.code && (e.code.startsWith('LINE_') || e.code === 'LINE_NOT_CONFIGURED')) throw e;
        if (e && e.name === 'AbortError') {
            const err = new Error(`LINE API request timed out after ${timeoutMs}ms`);
            err.code = 'LINE_TIMEOUT';
            throw err;
        }
        const err = new Error(`LINE API unreachable: ${maskError(e)}`);
        err.code = 'LINE_UNREACHABLE';
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

// Reply to a webhook event using replyToken (single use, short-lived).
// Returns { ok, status, data } or throws LINE_* error.
async function replyMessage(replyToken, texts) {
    if (!replyToken || typeof replyToken !== 'string') {
        const err = new Error('replyToken is required');
        err.code = 'LINE_INVALID';
        throw err;
    }
    const messages = messagesToSend(chunkText(Array.isArray(texts) ? texts.join('\n') : String(texts)));
    if (messages.length === 0) return { ok: true, skipped: true };
    return lineRequest('/message/reply', { body: { replyToken, messages } });
}

// Push a message to a LINE user id (no expiry, preferred for final results).
async function pushMessage(to, texts) {
    if (!to || typeof to !== 'string') {
        const err = new Error('to (LINE user id) is required');
        err.code = 'LINE_INVALID';
        throw err;
    }
    const messages = messagesToSend(Array.isArray(texts) ? texts : [String(texts)]);
    if (messages.length === 0) return { ok: true, skipped: true };
    return lineRequest('/message/push', { body: { to, messages } });
}

// For tests: deterministic fingerprint of configured state without leaking secrets.
function configFingerprint() {
    const token = channelAccessToken();
    if (!token) return null;
    return crypto.createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 12);
}

module.exports = {
    LINE_API_BASE,
    MAX_TEXT_CHARS,
    MAX_MESSAGES_PER_REQUEST,
    isConfigured,
    configFingerprint,
    chunkText,
    replyMessage,
    pushMessage,
    maskError
};
