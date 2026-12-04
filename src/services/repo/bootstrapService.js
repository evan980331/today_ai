/**
 * Safe repository bootstrap: plan → exact hash approval → apply → rollback.
 *
 * Writes only inside the owner's Workspace root, never follows a symlink out of
 * it, never overwrites an existing file, and rollback removes only files whose
 * content still matches what this bootstrap wrote.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { p9RepositoriesFor } = require('../../db/p9Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { WorkspaceService } = require('../workspaceService');
const { RepoTemplateRegistry } = require('./templateRegistry');

const PLAN_TTL_MS = 15 * 60 * 1000;
const MAX_FILES = 50;
const MAX_BYTES = 512 * 1024;
const SAFE_PATH_RE = /^[A-Za-z0-9._\-\/]{1,200}$/;

function repoError(code, message, status = 400) {
    return Object.assign(new Error(message), { code, status });
}

function assertSafeRelativePath(relative) {
    if (typeof relative !== 'string' || !SAFE_PATH_RE.test(relative)) throw repoError('REPO_PATH_INVALID', 'template path is invalid');
    if (relative.startsWith('/') || relative.includes('\\') || relative.split('/').some((part) => part === '..' || part === '.' || part === '')) {
        throw repoError('REPO_PATH_INVALID', 'template path escapes the workspace');
    }
    return relative;
}

function stablePlanHash({ workspaceId, templateId, version, files }) {
    return crypto.createHash('sha256').update(JSON.stringify({
        workspaceId, templateId, version,
        files: files.map((file) => ({ path: file.path, sha256: file.sha256 }))
    })).digest('hex');
}

class RepoBootstrapService {
    constructor({ db = null, workspaces = null, templates = null, fsImpl = fs, ttlMs = PLAN_TTL_MS } = {}) {
        this.db = db;
        this.workspaces = workspaces || WorkspaceService.default();
        this.templates = templates || new RepoTemplateRegistry();
        this.fs = fsImpl;
        this.ttlMs = ttlMs;
    }

    _repos() { return p9RepositoriesFor(this.db || getSqliteDb()); }

    templatesList() { return this.templates.list(); }

    async _root(workspaceId, ownerId) {
        const workspace = await this.workspaces.getById(workspaceId, ownerId);
        const root = path.resolve(workspace.rootPath);
        await this.fs.promises.mkdir(root, { recursive: true });
        return root;
    }

    _absolute(root, relative) {
        assertSafeRelativePath(relative);
        const target = path.resolve(root, relative);
        const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
        if (target !== root && !target.startsWith(prefix)) throw repoError('REPO_PATH_INVALID', 'template path escapes the workspace');
        return target;
    }

    async plan({ ownerId, workspaceId, templateId, variables = {} } = {}) {
        if (!ownerId) throw repoError('REPO_OWNER_REQUIRED', 'owner is required', 401);
        const root = await this._root(workspaceId, ownerId);
        const rendered = this.templates.render(templateId, variables);
        if (rendered.files.length > MAX_FILES) throw repoError('REPO_TEMPLATE_TOO_LARGE', 'template has too many files');
        let total = 0;
        const files = [];
        for (const file of rendered.files) {
            const absolute = this._absolute(root, file.path);
            total += file.bytes;
            if (total > MAX_BYTES) throw repoError('REPO_TEMPLATE_TOO_LARGE', 'template exceeds the size limit');
            let conflict = false;
            try {
                const stat = await this.fs.promises.lstat(absolute);
                conflict = true; // any existing entry, including a symlink, is a conflict
                if (stat.isSymbolicLink()) conflict = true;
            } catch (err) {
                if (err.code !== 'ENOENT') throw err;
            }
            files.push({ path: file.path, content: file.content, sha256: file.sha256, bytes: file.bytes, conflict });
        }
        const planHash = stablePlanHash({
            workspaceId, templateId: rendered.id, version: rendered.version, files
        });
        const bootstrap = this._repos().bootstraps.create({
            ownerId, workspaceId, templateId: rendered.id, templateVersion: rendered.version,
            plan: { files: files.map(({ content, ...rest }) => rest), variables },
            planHash, files, ttlMs: this.ttlMs
        });
        return {
            bootstrapId: bootstrap.bootstrapId,
            templateId: rendered.id,
            templateVersion: rendered.version,
            workspaceId,
            planHash,
            approvalHash: planHash,
            conflicts: files.filter((file) => file.conflict).map((file) => file.path),
            files: files.map(({ content, ...rest }) => rest),
            expiresAt: bootstrap.expiresAt,
            canApply: files.every((file) => !file.conflict)
        };
    }

    async apply({ ownerId, bootstrapId, approvalHash } = {}) {
        const bootstrap = this._repos().bootstraps.getOwned(bootstrapId, ownerId);
        if (!bootstrap) throw repoError('REPO_BOOTSTRAP_NOT_FOUND', 'bootstrap plan not found', 404);
        if (bootstrap.status !== 'planned') throw repoError('REPO_BOOTSTRAP_STATE', `bootstrap is ${bootstrap.status}`, 409);
        if (Date.now() > Date.parse(bootstrap.expiresAt)) throw repoError('REPO_BOOTSTRAP_EXPIRED', 'bootstrap plan expired', 409);
        if (typeof approvalHash !== 'string' || approvalHash !== bootstrap.planHash) {
            throw repoError('REPO_APPROVAL_HASH_MISMATCH', 'exact plan hash is required', 409);
        }
        const root = await this._root(bootstrap.workspaceId, ownerId);
        const created = [];
        try {
            for (const file of bootstrap.files) {
                const absolute = this._absolute(root, file.path);
                // Re-check at apply time: another process may have created it.
                try {
                    await this.fs.promises.lstat(absolute);
                    throw repoError('REPO_FILE_EXISTS', `refusing to overwrite ${file.path}`, 409);
                } catch (err) {
                    if (err.code !== 'ENOENT') throw err;
                }
                await this.fs.promises.mkdir(path.dirname(absolute), { recursive: true });
                const temp = `${absolute}.comet-${crypto.randomBytes(4).toString('hex')}.tmp`;
                await this.fs.promises.writeFile(temp, file.content, { encoding: 'utf8', mode: 0o600 });
                await this.fs.promises.rename(temp, absolute);
                created.push(absolute);
            }
            return this._repos().bootstraps.markApplied(bootstrapId);
        } catch (err) {
            for (const absolute of created.reverse()) {
                try { await this.fs.promises.unlink(absolute); } catch { /* best effort */ }
            }
            throw err;
        }
    }

    async rollback({ ownerId, bootstrapId } = {}) {
        const bootstrap = this._repos().bootstraps.getOwned(bootstrapId, ownerId);
        if (!bootstrap) throw repoError('REPO_BOOTSTRAP_NOT_FOUND', 'bootstrap not found', 404);
        if (bootstrap.status !== 'applied') throw repoError('REPO_BOOTSTRAP_STATE', `bootstrap is ${bootstrap.status}`, 409);
        const root = await this._root(bootstrap.workspaceId, ownerId);
        const removed = [];
        const skipped = [];
        for (const file of bootstrap.files) {
            const absolute = this._absolute(root, file.path);
            let content;
            try { content = await this.fs.promises.readFile(absolute); } catch { skipped.push(file.path); continue; }
            const digest = crypto.createHash('sha256').update(content).digest('hex');
            if (digest !== file.sha256) { skipped.push(file.path); continue; }
            await this.fs.promises.unlink(absolute);
            removed.push(file.path);
        }
        const record = this._repos().bootstraps.markRolledBack(bootstrapId);
        return { bootstrap: record, removed, skipped };
    }

    get(ownerId, bootstrapId) {
        const row = this._repos().bootstraps.getOwned(bootstrapId, ownerId);
        if (!row) throw repoError('REPO_BOOTSTRAP_NOT_FOUND', 'bootstrap not found', 404);
        return row;
    }

    list(ownerId, options = {}) { return this._repos().bootstraps.list(ownerId, options); }
}

module.exports = {
    RepoBootstrapService, stablePlanHash, assertSafeRelativePath, PLAN_TTL_MS
};
