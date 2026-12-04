/**
 * Detached Ed25519 package verifier.
 *
 * This is verification, not a marketplace or a publisher PKI. With no configured
 * public key the result is `unsigned`, never "trusted". A signature that does
 * not verify is `invalid`/`untrusted` and must not be installed.
 */
const crypto = require('crypto');
const { p9RepositoriesFor } = require('../../db/p9Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');

const DIGEST_RE = /^[0-9a-f]{64}$/i;

function verifierError(code, message, status = 400) {
    return Object.assign(new Error(message), { code, status });
}

function verifyEd25519({ digest, signature, publicKey }) {
    if (!publicKey) return { status: 'unsigned', reason: 'NO_PUBLIC_KEY' };
    if (typeof publicKey !== 'string' || !publicKey.includes('BEGIN PUBLIC KEY')) {
        return { status: 'untrusted', reason: 'PUBLIC_KEY_INVALID' };
    }
    if (typeof signature !== 'string' || !signature.trim()) {
        return { status: 'unsigned', reason: 'NO_SIGNATURE' };
    }
    try {
        const key = crypto.createPublicKey(publicKey);
        const ok = crypto.verify(null, Buffer.from(digest, 'hex'), key, Buffer.from(signature, 'base64'));
        return ok ? { status: 'verified', reason: null } : { status: 'invalid', reason: 'SIGNATURE_MISMATCH' };
    } catch {
        return { status: 'invalid', reason: 'SIGNATURE_INVALID' };
    }
}

class PackageVerifier {
    constructor({ db = null } = {}) { this.db = db; }
    _repos() { return p9RepositoriesFor(this.db || getSqliteDb()); }

    verify({ publisher, name, version, digest, signature = null, publicKey = null, coreApi = null } = {}) {
        if (typeof publisher !== 'string' || !publisher.trim()) throw verifierError('EXTENSION_PUBLISHER_REQUIRED', 'publisher is required');
        if (typeof name !== 'string' || !name.trim()) throw verifierError('EXTENSION_NAME_REQUIRED', 'name is required');
        if (typeof version !== 'string' || !version.trim()) throw verifierError('EXTENSION_VERSION_REQUIRED', 'version is required');
        if (typeof digest !== 'string' || !DIGEST_RE.test(digest)) throw verifierError('EXTENSION_DIGEST_INVALID', 'digest must be a sha256 hex string');
        const result = verifyEd25519({ digest, signature, publicKey });
        const saved = this._repos().extensionPackages.save({
            publisher: publisher.trim().slice(0, 120), name: name.trim().slice(0, 120),
            version: version.trim().slice(0, 40), digest: digest.toLowerCase(),
            signature: signature || null, status: result.status, coreApi
        });
        return { ...saved, reason: result.reason, trusted: result.status === 'verified' };
    }

    list(options = {}) { return this._repos().extensionPackages.list(options); }
}

module.exports = { PackageVerifier, verifyEd25519, DIGEST_RE };
