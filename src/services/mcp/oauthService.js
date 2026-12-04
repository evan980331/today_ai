/**
 * P8 generic OAuth 2.0 authorization-code + PKCE helper.
 *
 * No provider-specific assumptions. A server config supplies:
 *   oauth: {
 *     authorizationUrl, tokenUrl, clientId, clientSecretKey?,
 *     credentialKey (default "oauth"), scopes: []
 *   }
 * The callback is authenticated by the normal Core session. Pending states
 * live in memory only and expire after 10 minutes.
 */
const crypto = require('crypto');
const { assertHttpUrl } = require('./urlPolicy');

function oauthError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function base64url(buf) {
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function validateOAuthConfig(oauth) {
    if (!oauth || typeof oauth !== 'object') throw oauthError(400, 'MCP_OAUTH_CONFIG_INVALID', 'oauth configuration is missing');
    const authorizationUrl = assertHttpUrl(oauth.authorizationUrl, { label: 'oauth.authorizationUrl' });
    const tokenUrl = assertHttpUrl(oauth.tokenUrl, { label: 'oauth.tokenUrl' });
    if (typeof oauth.clientId !== 'string' || !oauth.clientId.trim() || oauth.clientId.length > 500) {
        throw oauthError(400, 'MCP_OAUTH_CONFIG_INVALID', 'oauth.clientId is required');
    }
    return {
        authorizationUrl,
        tokenUrl,
        clientId: oauth.clientId.trim(),
        clientSecretKey: oauth.clientSecretKey || null,
        credentialKey: oauth.credentialKey || 'oauth',
        scopes: Array.isArray(oauth.scopes) ? oauth.scopes.filter((s) => typeof s === 'string').slice(0, 50) : []
    };
}

class OAuthService {
    constructor({ fetchImpl = null, redirectBase = null, ttlMs = 10 * 60 * 1000 } = {}) {
        this.fetchImpl = fetchImpl || globalThis.fetch;
        this.redirectBase = redirectBase || process.env.P8_OAUTH_REDIRECT_BASE || 'http://127.0.0.1:3000';
        this.ttlMs = ttlMs;
        this.pending = new Map();
    }

    callbackUrl() {
        return `${String(this.redirectBase).replace(/\/+$/, '')}/api/mcp/oauth/callback`;
    }

    start({ serverId, ownerId, oauth, credentialManager }) {
        const cfg = validateOAuthConfig(oauth);
        const state = base64url(crypto.randomBytes(24));
        const verifier = base64url(crypto.randomBytes(32));
        const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
        this.pending.set(state, {
            serverId, ownerId, verifier, cfg, expiresAt: Date.now() + this.ttlMs
        });
        // Opportunistic cleanup; no timer keeps the process alive.
        for (const [key, value] of this.pending) {
            if (value.expiresAt <= Date.now()) this.pending.delete(key);
        }
        const url = new URL(cfg.authorizationUrl);
        url.searchParams.set('response_type', 'code');
        url.searchParams.set('client_id', cfg.clientId);
        url.searchParams.set('redirect_uri', this.callbackUrl());
        url.searchParams.set('state', state);
        url.searchParams.set('code_challenge', challenge);
        url.searchParams.set('code_challenge_method', 'S256');
        if (cfg.scopes.length) url.searchParams.set('scope', cfg.scopes.join(' '));
        return {
            authorizationUrl: url.toString(),
            state,
            expiresAt: new Date(Date.now() + this.ttlMs).toISOString(),
            credentialKey: cfg.credentialKey
        };
    }

    async complete({ state, code, ownerId, credentialManager }) {
        const pending = this.pending.get(state);
        if (!pending || pending.expiresAt <= Date.now()) {
            this.pending.delete(state);
            throw oauthError(400, 'MCP_OAUTH_STATE_INVALID', 'OAuth state is invalid or expired');
        }
        // Do not consume a state on a cross-owner probe: the legitimate owner
        // must still be able to complete the flow.
        if (pending.ownerId !== ownerId) throw oauthError(403, 'MCP_OAUTH_FORBIDDEN', 'OAuth state belongs to another owner');
        this.pending.delete(state);
        if (typeof code !== 'string' || !code.trim() || code.length > 4096) {
            throw oauthError(400, 'MCP_OAUTH_CODE_INVALID', 'OAuth authorization code is invalid');
        }
        const { cfg } = pending;
        const body = new URLSearchParams({
            grant_type: 'authorization_code',
            code: code.trim(),
            client_id: cfg.clientId,
            redirect_uri: this.callbackUrl(),
            code_verifier: pending.verifier
        });
        if (cfg.clientSecretKey) {
            body.set('client_secret', credentialManager._decrypted(pending.serverId, ownerId, cfg.clientSecretKey).value);
        }
        const bundle = await this._tokenRequest(cfg.tokenUrl, body);
        credentialManager.saveOAuthBundle({
            serverId: pending.serverId,
            ownerId,
            key: cfg.credentialKey,
            bundle,
            scopes: cfg.scopes
        });
        return {
            serverId: pending.serverId,
            credentialKey: cfg.credentialKey,
            expiresAt: bundle.expires_at || null,
            scope: bundle.scope || null
        };
    }

    async _tokenRequest(tokenUrl, body) {
        if (typeof this.fetchImpl !== 'function') throw oauthError(500, 'MCP_OAUTH_UNAVAILABLE', 'fetch is unavailable');
        let res;
        try {
            res = await this.fetchImpl(tokenUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
                body: body.toString(),
                signal: AbortSignal.timeout(15000)
            });
        } catch {
            throw oauthError(502, 'MCP_OAUTH_UPSTREAM', 'OAuth token exchange failed');
        }
        let data = null;
        try { data = await res.json(); } catch { /* invalid body */ }
        if (!res.ok || !data || typeof data.access_token !== 'string' || !data.access_token) {
            throw oauthError(400, 'MCP_OAUTH_REJECTED', 'OAuth token exchange was rejected');
        }
        const expiresIn = Number(data.expires_in);
        return {
            access_token: data.access_token,
            refresh_token: typeof data.refresh_token === 'string' ? data.refresh_token : null,
            token_type: typeof data.token_type === 'string' ? data.token_type : 'Bearer',
            scope: typeof data.scope === 'string' ? data.scope : null,
            expires_at: Number.isFinite(expiresIn) && expiresIn > 0
                ? new Date(Date.now() + expiresIn * 1000).toISOString()
                : null
        };
    }

    async refresh({ tokenUrl, clientId, clientSecret, refreshToken }) {
        if (typeof refreshToken !== 'string' || !refreshToken) {
            throw oauthError(400, 'MCP_OAUTH_REFRESH_MISSING', 'OAuth refresh token is unavailable');
        }
        const body = new URLSearchParams({
            grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId
        });
        if (clientSecret) body.set('client_secret', clientSecret);
        return this._tokenRequest(tokenUrl, body);
    }

    _clearForTests() { this.pending.clear(); }
}

module.exports = { OAuthService, validateOAuthConfig, oauthError };
