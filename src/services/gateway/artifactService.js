// Safe artifact presentation for Gateway results. Bytes stay in the workspace;
// SQLite only stores metadata. Download links are signed, expiring and bound to
// the owner. Secrets, traversal and symlink escapes are rejected.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');

const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
const MAX_LINK_TTL_SEC = 15 * 60;
const SENSITIVE = [
    /^\.env(\..*)?$/i, /^\.git$/i, /^node_modules$/i, /^id_(rsa|ed25519|ecdsa)$/i,
    /\.(pem|key|p12|pfx)$/i, /^credentials(\..*)?$/i, /^secrets?(\..*)?$/i,
    /^\.ssh$/i, /^\.aws$/i
];

function artifactError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function normalizeRel(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    const rel = value.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel || rel.startsWith('/') || rel.includes('\0')) return null;
    const parts = rel.split('/');
    if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
    if (parts.some((p) => SENSITIVE.some((re) => re.test(p)))) return null;
    return parts.join('/');
}

function mimeFor(rel) {
    const ext = path.extname(rel).toLowerCase();
    return {
        '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
        '.js': 'text/javascript', '.ts': 'text/typescript', '.css': 'text/css',
        '.html': 'text/html', '.csv': 'text/csv', '.png': 'image/png',
        '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.pdf': 'application/pdf'
    }[ext] || 'application/octet-stream';
}

class ArtifactPresentationService {
    constructor({ db = null, env = process.env } = {}) {
        this.db = db;
        this.env = env;
    }

    _uow(fn) { return withUnitOfWork(fn, { db: this.db }); }

    /** Collect declared artifacts/changed files from checkpoints and Task metadata. */
    syncTask(taskId, ownerId, { projectId, workspaceId } = {}) {
        const task = this._uow((repos) => repos.tasks.getByOwner(taskId, ownerId));
        if (!task) return [];
        const project = projectId || task.projectId;
        const workspace = workspaceId || task.workspaceId;
        if (!workspace) return [];
        const rows = this.db
            ? this.db.prepare('SELECT state_payload_json FROM agent_checkpoints WHERE task_id = ?').all(taskId)
            : this._uow((repos) => repos.tasks._getDb().prepare('SELECT state_payload_json FROM agent_checkpoints WHERE task_id = ?').all(taskId));
        const declared = new Set();
        const add = (value) => {
            const rel = normalizeRel(value);
            if (rel) declared.add(rel);
        };
        for (const row of rows) {
            let state = {};
            try { state = JSON.parse(row.state_payload_json || '{}'); } catch { state = {}; }
            for (const key of ['artifacts', 'changedFiles']) {
                for (const item of Array.isArray(state[key]) ? state[key] : []) {
                    add(item && typeof item === 'object' ? item.path : item);
                }
            }
        }
        const metadata = task.metadata || {};
        for (const key of ['artifacts', 'changedFiles']) {
            for (const item of Array.isArray(metadata[key]) ? metadata[key] : []) {
                add(item && typeof item === 'object' ? item.path : item);
            }
        }
        const ws = this._uow((repos) => repos.workspaces.getById(workspace));
        if (!ws || (ws.ownerId && ws.ownerId !== ownerId)) return [];
        const out = [];
        for (const rel of declared) {
            const safe = this._safeFile(ws.rootPath, rel);
            if (!safe) continue;
            out.push(this._uow((repos) => repos.gatewayArtifacts.upsert({
                taskId, ownerId, projectId: project, workspaceId: workspace,
                relPath: rel, sizeBytes: safe.size, mimeType: mimeFor(rel),
                purpose: 'task-output'
            })));
        }
        return out;
    }

    list(taskId, ownerId, context = {}) {
        if (context.projectId && context.workspaceId) {
            try { this.syncTask(taskId, ownerId, context); } catch { /* metadata only */ }
        }
        return this._uow((repos) => repos.gatewayArtifacts.listByTask(taskId, ownerId))
            .map((item) => this.toPublic(item));
    }

    toPublic(item, { withLink = true } = {}) {
        const link = withLink ? this.createDownloadUrl(item) : null;
        return {
            artifactId: item.artifactId,
            taskId: item.taskId,
            relPath: item.relPath,
            sizeBytes: item.sizeBytes,
            mimeType: item.mimeType,
            purpose: item.purpose,
            createdAt: item.createdAt,
            downloadUrl: link
        };
    }

    _secret() {
        return this.env.GATEWAY_ARTIFACT_SECRET || '';
    }

    createDownloadUrl(item, ttlSec = 300) {
        if (!item || !this._secret()) return null;
        const exp = Math.floor(Date.now() / 1000) + Math.min(Math.max(ttlSec, 30), MAX_LINK_TTL_SEC);
        const payload = `${item.artifactId}.${exp}.${item.ownerId}`;
        const sig = crypto.createHmac('sha256', this._secret()).update(payload).digest('base64url');
        return `/api/gateway/artifacts/download?token=${encodeURIComponent(`${payload}.${sig}`)}`;
    }

    resolveDownload(token) {
        if (!token || typeof token !== 'string' || !this._secret()) {
            throw artifactError(404, 'GATEWAY_ARTIFACT_NOT_FOUND', 'artifact link is not available');
        }
        const parts = String(token).split('.');
        if (parts.length !== 4) throw artifactError(401, 'GATEWAY_ARTIFACT_TOKEN_INVALID', 'invalid artifact link');
        const [artifactId, expRaw, ownerId, sig] = parts;
        const exp = Number(expRaw);
        if (!Number.isInteger(exp) || exp < Math.floor(Date.now() / 1000)) {
            throw artifactError(401, 'GATEWAY_ARTIFACT_TOKEN_EXPIRED', 'artifact link expired');
        }
        const payload = `${artifactId}.${exp}.${ownerId}`;
        const expected = crypto.createHmac('sha256', this._secret()).update(payload).digest('base64url');
        const a = Buffer.from(sig || '');
        const b = Buffer.from(expected);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
            throw artifactError(401, 'GATEWAY_ARTIFACT_TOKEN_INVALID', 'invalid artifact link');
        }
        const item = this._uow((repos) => repos.gatewayArtifacts.get(artifactId, ownerId));
        if (!item) throw artifactError(404, 'GATEWAY_ARTIFACT_NOT_FOUND', 'artifact not found');
        const ws = this._uow((repos) => repos.workspaces.getById(item.workspaceId));
        if (!ws || (ws.ownerId && ws.ownerId !== ownerId)) {
            throw artifactError(404, 'GATEWAY_ARTIFACT_NOT_FOUND', 'artifact workspace not found');
        }
        const safe = this._safeFile(ws.rootPath, item.relPath);
        if (!safe) throw artifactError(403, 'GATEWAY_ARTIFACT_FORBIDDEN', 'artifact path is not accessible');
        return { artifact: item, absolutePath: safe.absolutePath, size: safe.size };
    }

    /** Owner-scoped text content for the IDE artifact viewer. */
    readArtifact({ artifactId, ownerId, taskId = null } = {}) {
        const item = this._uow((repos) => repos.gatewayArtifacts.get(artifactId, ownerId));
        if (!item || (taskId && item.taskId !== taskId)) {
            throw artifactError(404, 'GATEWAY_ARTIFACT_NOT_FOUND', 'artifact not found');
        }
        const ws = this._uow((repos) => repos.workspaces.getById(item.workspaceId));
        if (!ws || (ws.ownerId && ws.ownerId !== ownerId)) {
            throw artifactError(404, 'GATEWAY_ARTIFACT_NOT_FOUND', 'artifact workspace not found');
        }
        const safe = this._safeFile(ws.rootPath, item.relPath);
        if (!safe) throw artifactError(403, 'GATEWAY_ARTIFACT_FORBIDDEN', 'artifact path is not accessible');
        const MAX = 512 * 1024;
        if (safe.size > MAX) {
            throw artifactError(413, 'GATEWAY_ARTIFACT_TOO_LARGE', 'artifact is too large to open');
        }
        const buf = fs.readFileSync(safe.absolutePath);
        if (buf.includes(0)) {
            throw artifactError(415, 'GATEWAY_ARTIFACT_BINARY', 'binary artifact cannot be opened as text');
        }
        return {
            artifactId: item.artifactId,
            taskId: item.taskId,
            relPath: item.relPath,
            mimeType: item.mimeType,
            sizeBytes: item.sizeBytes,
            content: buf.toString('utf8')
        };
    }

    _safeFile(rootPath, rel) {
        const norm = normalizeRel(rel);
        if (!norm) return null;
        try {
            const root = fs.realpathSync(rootPath);
            const candidate = path.resolve(root, norm);
            const real = fs.realpathSync(candidate);
            if (real !== root && !real.startsWith(root + path.sep)) return null;
            const stat = fs.statSync(real);
            if (!stat.isFile() || stat.size > MAX_ARTIFACT_BYTES) return null;
            return { absolutePath: real, size: stat.size };
        } catch {
            return null;
        }
    }
}

module.exports = { ArtifactPresentationService, artifactError, normalizeRel };
