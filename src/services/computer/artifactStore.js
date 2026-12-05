/**
 * P10 artifact store.
 *
 * Screenshots, downloads and uploads never enter the event payload or the
 * database; only a controlled relative path, digest and size are recorded.
 *
 * Guards (all fail-closed):
 * - the base directory is fixed at construction (never caller supplied per write);
 * - a relative path may not escape it (path traversal, absolute path, `..`);
 * - the resolved parent's real path must stay inside the base (symlink escape);
 * - an existing file is never overwritten (`wx`), and names are generated;
 * - only whitelisted extensions and a bounded size are accepted.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { p10RepositoriesFor } = require('../../db/p10Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');

const MAX_BYTES = 8 * 1024 * 1024;
const ALLOWED_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.pdf', '.txt', '.json', '.csv']);
const CONTENT_TYPES = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
    '.pdf': 'application/pdf', '.txt': 'text/plain', '.json': 'application/json', '.csv': 'text/csv'
};

function artifactError(code, message, status = 400) {
    return Object.assign(new Error(message), { status, code });
}

function safeExt(filename, fallback = '.png') {
    const ext = path.extname(String(filename || '')).toLowerCase();
    if (!ext) return fallback;
    return ALLOWED_EXT.has(ext) ? ext : null;
}

function isInside(base, target) {
    const rel = path.relative(base, target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

class ComputerArtifactStore {
    constructor({ db = null, baseDir = null, sandbox = null } = {}) {
        this.db = db;
        this.baseDir = path.resolve(baseDir || path.join(process.cwd(), 'data', 'computer-artifacts'));
        this.sandbox = sandbox;
    }

    _repos() { return p10RepositoriesFor(this.db || getSqliteDb()); }

    ensureBase() {
        fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
        return this.baseDir;
    }

    /** Resolve a caller-supplied relative path, refusing every escape attempt. */
    resolve(relPath) {
        if (typeof relPath !== 'string' || !relPath.trim()) {
            throw artifactError('COMPUTER_ARTIFACT_PATH_INVALID', 'artifact path is required');
        }
        if (relPath.includes('\0')) throw artifactError('COMPUTER_ARTIFACT_PATH_INVALID', 'artifact path is invalid');
        if (path.isAbsolute(relPath) || /^[A-Za-z]:[\\/]/.test(relPath)) {
            throw artifactError('COMPUTER_ARTIFACT_PATH_INVALID', 'absolute artifact paths are not allowed');
        }
        const target = path.resolve(this.baseDir, relPath);
        if (!isInside(this.baseDir, target)) {
            throw artifactError('COMPUTER_ARTIFACT_PATH_INVALID', 'artifact path escapes the artifact directory');
        }
        return target;
    }

    _assertNoSymlinkEscape(target) {
        const parent = path.dirname(target);
        let realParent;
        try { realParent = fs.realpathSync(parent); } catch {
            throw artifactError('COMPUTER_ARTIFACT_PATH_INVALID', 'artifact directory is missing');
        }
        const realBase = fs.realpathSync(this.baseDir);
        if (!isInside(realBase, realParent)) {
            throw artifactError('COMPUTER_ARTIFACT_PATH_SYMLINK', 'artifact directory resolves outside the store');
        }
        try {
            const stat = fs.lstatSync(target);
            if (stat.isSymbolicLink()) {
                throw artifactError('COMPUTER_ARTIFACT_PATH_SYMLINK', 'artifact target is a symlink');
            }
        } catch (err) {
            if (err && err.code === 'ENOENT') return;
            if (err && err.code === 'COMPUTER_ARTIFACT_PATH_SYMLINK') throw err;
            throw err;
        }
    }

    /**
     * Persist bytes under a generated name. `data.buffer` is the only accepted
     * payload; a caller cannot choose the final path.
     */
    save({ ownerId, sessionId = null, actionId = null, kind, buffer, filename = null, contentType = null, source = null } = {}) {
        if (!ownerId) throw artifactError('COMPUTER_OWNER_REQUIRED', 'ownerId is required', 401);
        if (!['screenshot', 'download', 'upload'].includes(kind)) {
            throw artifactError('COMPUTER_ARTIFACT_KIND_INVALID', 'unsupported artifact kind');
        }
        if (!Buffer.isBuffer(buffer) || !buffer.length) {
            throw artifactError('COMPUTER_ARTIFACT_EMPTY', 'artifact buffer is empty');
        }
        if (buffer.length > MAX_BYTES) {
            throw artifactError('COMPUTER_ARTIFACT_TOO_LARGE', `artifact exceeds ${MAX_BYTES} bytes`, 413);
        }
        const ext = safeExt(filename, kind === 'screenshot' ? '.png' : '.txt');
        if (!ext) throw artifactError('COMPUTER_ARTIFACT_TYPE_INVALID', 'artifact extension is not allowed');

        // Each session writes into its own subdirectory, so two sessions can
        // never collide on a name and a session's files are easy to audit.
        if (sessionId && this.sandbox) {
            const existing = this._repos().computerArtifacts.bytesForSession(sessionId);
            this.sandbox.assertArtifactBudget({ existingBytes: existing, incomingBytes: buffer.length });
        }

        this.ensureBase();
        const name = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`;
        const relPath = sessionId ? path.posix.join('sessions', sessionId, name) : name;
        const target = this.resolve(relPath);
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        this._assertNoSymlinkEscape(target);

        fs.writeFileSync(target, buffer, { flag: 'wx', mode: 0o600 });
        const digest = crypto.createHash('sha256').update(buffer).digest('hex');
        return this._repos().computerArtifacts.create({
            ownerId, sessionId, actionId, kind, relPath, sha256: digest,
            bytes: buffer.length, contentType: contentType || CONTENT_TYPES[ext] || 'application/octet-stream',
            source
        });
    }

    /** Read an owned artifact after re-checking containment and size. */
    read(artifactId, ownerId) {
        const record = this._repos().computerArtifacts.getOwned(artifactId, ownerId);
        if (!record) throw artifactError('COMPUTER_ARTIFACT_NOT_FOUND', 'artifact not found', 404);
        const target = this.resolve(record.relPath);
        this._assertNoSymlinkEscape(target);
        const stat = fs.statSync(target);
        if (!stat.isFile()) throw artifactError('COMPUTER_ARTIFACT_NOT_FOUND', 'artifact file is missing', 404);
        if (stat.size > MAX_BYTES) throw artifactError('COMPUTER_ARTIFACT_TOO_LARGE', 'artifact is too large', 413);
        const buffer = fs.readFileSync(target);
        return {
            artifact: record,
            buffer,
            contentBase64: buffer.toString('base64')
        };
    }

    list(sessionId) {
        return this._repos().computerArtifacts.listForSession(sessionId);
    }
}

module.exports = {
    ComputerArtifactStore,
    MAX_BYTES,
    ALLOWED_EXT,
    CONTENT_TYPES,
    safeExt,
    isInside,
    artifactError
};
