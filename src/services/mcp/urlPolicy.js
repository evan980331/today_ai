/**
 * URL policy for MCP transports and OAuth endpoints.
 *
 * Remote endpoints must be HTTPS. Plain HTTP is allowed only for loopback
 * development servers. Link-local, private network literals and embedded
 * credentials are rejected to reduce SSRF/credential leakage.
 */
function isLoopbackHost(hostname) {
    const h = String(hostname || '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

function isPrivateLiteral(hostname) {
    const h = String(hostname || '').toLowerCase();
    if (/^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
    const m = h.match(/^172\.(\d{1,3})\./);
    if (m) {
        const second = Number(m[1]);
        if (second >= 16 && second <= 31) return true;
    }
    return false;
}

function assertHttpUrl(raw, { label = 'url', allowLoopbackHttp = true } = {}) {
    let url;
    try { url = new URL(String(raw)); } catch {
        throw Object.assign(new Error(`${label} is not a valid URL`), { status: 400, code: 'MCP_URL_INVALID' });
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw Object.assign(new Error(`${label} must use https (or http on loopback)`), { status: 400, code: 'MCP_URL_INSECURE' });
    }
    if (url.username || url.password) {
        throw Object.assign(new Error(`${label} must not contain credentials`), { status: 400, code: 'MCP_URL_CREDENTIALS' });
    }
    if (url.protocol === 'http:' && !(allowLoopbackHttp && isLoopbackHost(url.hostname))) {
        throw Object.assign(new Error(`${label} must use https unless it is loopback`), { status: 400, code: 'MCP_URL_INSECURE' });
    }
    if (!isLoopbackHost(url.hostname) && isPrivateLiteral(url.hostname)) {
        throw Object.assign(new Error(`${label} must not target a private network address`), { status: 400, code: 'MCP_URL_PRIVATE' });
    }
    return url.toString();
}

module.exports = { assertHttpUrl, isLoopbackHost, isPrivateLiteral };
