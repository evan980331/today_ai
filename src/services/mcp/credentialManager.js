/**
 * P8 credential manager.
 *
 * The only module allowed to decrypt credential values for a running MCP
 * server. Public views never include plaintext or ciphertext; only key name,
 * kind, fingerprint and metadata are returned.
 */
const { p8RepositoriesFor } = require('../../db/p8Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { SecretStore } = require('./secretStore');

const KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const KINDS = ['api_key', 'bearer', 'oauth2'];
const PLACEHOLDER_RE = /^\$\{credential:([A-Za-z][A-Za-z0-9_.-]{0,63})\}$/;

function credError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function assertKey(key) {
    if (typeof key !== 'string' || !KEY_RE.test(key)) {
        throw credError(400, 'MCP_CREDENTIAL_INVALID', 'credential key must match [A-Za-z][A-Za-z0-9_.-]{0,63}');
    }
    return key;
}

function publicCredential(row) {
    if (!row) return null;
    return {
        credentialId: row.credentialId,
        serverId: row.serverId,
        key: row.key,
        kind: row.kind,
        fingerprint: row.fingerprint,
        scopes: row.scopes || [],
        expiresAt: row.expiresAt || null,
        configured: true,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt
    };
}

class CredentialManager {
    constructor({ db = null, secretStore = null } = {}) {
        this.db = db;
        this.secretStore = secretStore || new SecretStore();
    }

    _repos() { return p8RepositoriesFor(this.db || getSqliteDb()); }

    list(serverId, ownerId) {
        const rows = this._repos().mcpCredentials.list(serverId, ownerId);
        return rows.map(publicCredential);
    }

    get(credentialId, ownerId) {
        return publicCredential(this._repos().mcpCredentials.get(credentialId, ownerId));
    }

    set({ serverId, ownerId, key, kind = 'api_key', value, scopes = [], expiresAt = null }) {
        assertKey(key);
        if (!KINDS.includes(kind)) throw credError(400, 'MCP_CREDENTIAL_INVALID', 'credential kind is invalid');
        if (typeof value !== 'string' || !value.trim() || value.length > 16384) {
            throw credError(400, 'MCP_CREDENTIAL_INVALID', 'credential value must be 1..16384 characters');
        }
        const encrypted = this.secretStore.encrypt(value);
        const fingerprint = this.secretStore.fingerprint(value);
        const row = this._repos().mcpCredentials.upsert({
            serverId, ownerId, key, kind, encryptedValue: encrypted, fingerprint,
            scopes: Array.isArray(scopes) ? scopes.filter((s) => typeof s === 'string').slice(0, 50) : [],
            expiresAt: expiresAt || null
        });
        return publicCredential(row);
    }

    rotate(credentialId, ownerId, { value, kind = null, scopes = null, expiresAt = null }) {
        const current = this._repos().mcpCredentials.get(credentialId, ownerId);
        if (!current) throw credError(404, 'MCP_CREDENTIAL_NOT_FOUND', 'credential not found');
        return this.set({
            serverId: current.serverId, ownerId, key: current.key,
            kind: kind || current.kind, value,
            scopes: scopes === null ? current.scopes : scopes,
            expiresAt: expiresAt === undefined ? current.expiresAt : expiresAt
        });
    }

    remove(credentialId, ownerId) {
        const removed = this._repos().mcpCredentials.remove(credentialId, ownerId);
        if (!removed) throw credError(404, 'MCP_CREDENTIAL_NOT_FOUND', 'credential not found');
        return { removed: true, credentialId };
    }

    removeForServer(serverId, ownerId) {
        return this._repos().mcpCredentials.removeForServer(serverId, ownerId);
    }

    _decrypted(serverId, ownerId, key) {
        const row = this._repos().mcpCredentials.getByKey(serverId, key, ownerId, true);
        if (!row) throw credError(409, 'MCP_CREDENTIALS_REQUIRED', `credential "${key}" is not configured`);
        let value = this.secretStore.decrypt(row.encryptedValue);
        if (row.kind === 'oauth2') {
            try {
                const bundle = JSON.parse(value);
                value = bundle.access_token || value;
            } catch { /* an opaque token is valid for api_key/bearer */ }
        }
        return { row, value };
    }

    resolveEnv(serverId, ownerId, env = {}) {
        const out = {};
        for (const [name, template] of Object.entries(env || {})) {
            if (typeof template !== 'string') continue;
            const match = template.match(PLACEHOLDER_RE);
            if (!match) throw credError(400, 'MCP_CREDENTIAL_TEMPLATE_INVALID', `environment value for ${name} must be a credential reference`);
            out[name] = this._decrypted(serverId, ownerId, match[1]).value;
        }
        return out;
    }

    resolveHeaders(serverId, ownerId, headers = {}) {
        const out = {};
        for (const [name, template] of Object.entries(headers || {})) {
            if (typeof template !== 'string') continue;
            const match = template.match(PLACEHOLDER_RE);
            if (match) {
                out[name] = this._decrypted(serverId, ownerId, match[1]).value;
                continue;
            }
            const prefix = template.match(/^(Bearer|Basic)\s+\$\{credential:([A-Za-z][A-Za-z0-9_.-]{0,63})\}$/);
            if (prefix) {
                out[name] = `${prefix[1]} ${this._decrypted(serverId, ownerId, prefix[2]).value}`;
                continue;
            }
            if (/\$\{credential:/.test(template)) {
                throw credError(400, 'MCP_CREDENTIAL_TEMPLATE_INVALID', `header ${name} has an unsupported credential reference`);
            }
            out[name] = template;
        }
        return out;
    }

    missing(serverId, ownerId, descriptors = []) {
        const configured = new Set(this.list(serverId, ownerId).map((c) => c.key));
        return descriptors.filter((d) => d && d.required !== false && !configured.has(d.key)).map((d) => d.key);
    }

    allPlaintextForServer(serverId, ownerId) {
        const rows = this._repos().mcpCredentials.allSecretsForServer(serverId, ownerId);
        return rows.map((row) => this.secretStore.decrypt(row.encryptedValue));
    }

    saveOAuthBundle({ serverId, ownerId, key, bundle, scopes = [] }) {
        const value = JSON.stringify(bundle);
        return this.set({ serverId, ownerId, key, kind: 'oauth2', value, scopes, expiresAt: bundle.expires_at || null });
    }
}

module.exports = { CredentialManager, publicCredential, assertKey, KEY_RE, KINDS };
