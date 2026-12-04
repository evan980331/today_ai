/**
 * Layered project configuration: builtin < owner < repository file < workspace.
 * Secrets are rejected by key name and never written to project_configs.
 */
const fs = require('fs');
const path = require('path');
const { p9RepositoriesFor } = require('../../db/p9Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { WorkspaceService } = require('../workspaceService');

const CONFIG_FILE = '.comet/config.json';
const LEGACY_FILES = ['comet.config.json', '.comet.json'];
const MAX_CONFIG_BYTES = 100 * 1024;
const SECRET_KEY_RE = /(secret|token|password|api[-_]?key|credential|authorization)/i;

const DEFAULTS = {
    version: 1,
    project: { name: null },
    workers: { defaultTaskType: 'general', requireEnabled: true },
    voice: { enabled: true, provider: 'fake', mode: 'dictate', storeTranscript: false },
    mcp: { requireExplicitGrant: true, allowHighRiskWithoutApproval: false },
    permissions: { requireApprovalForWrite: true, autoApproveRead: false }
};

function configError(code, message, status = 400) {
    return Object.assign(new Error(message), { code, status });
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertNoSecrets(value, pathParts = []) {
    if (!isPlainObject(value)) return;
    for (const [key, item] of Object.entries(value)) {
        if (SECRET_KEY_RE.test(key)) {
            throw configError('CONFIG_SECRET_REJECTED', `configuration key is not allowed: ${pathParts.concat(key).join('.')}`);
        }
        if (isPlainObject(item)) assertNoSecrets(item, pathParts.concat(key));
    }
}

function validateConfig(config) {
    if (!isPlainObject(config)) throw configError('CONFIG_INVALID', 'configuration must be an object');
    if (config.version !== undefined && config.version !== 1) throw configError('CONFIG_VERSION_UNSUPPORTED', 'only configuration version 1 is supported');
    assertNoSecrets(config);
    const json = JSON.stringify(config);
    if (Buffer.byteLength(json, 'utf8') > MAX_CONFIG_BYTES) throw configError('CONFIG_TOO_LARGE', 'configuration is too large');
    if (config.voice && config.voice.mode && !['dictate', 'task'].includes(config.voice.mode)) {
        throw configError('CONFIG_INVALID', 'voice.mode must be dictate or task');
    }
    if (config.workers && config.workers.defaultTaskType !== undefined && typeof config.workers.defaultTaskType !== 'string') {
        throw configError('CONFIG_INVALID', 'workers.defaultTaskType must be a string');
    }
    return config;
}

function deepMerge(base, override) {
    if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? base : override;
    const out = { ...base };
    for (const [key, value] of Object.entries(override)) {
        out[key] = isPlainObject(value) && isPlainObject(out[key]) ? deepMerge(out[key], value) : value;
    }
    return out;
}

class ProjectConfigService {
    constructor({ db = null, workspaces = null, fsImpl = fs } = {}) {
        this.db = db;
        this.workspaces = workspaces || WorkspaceService.default();
        this.fs = fsImpl;
    }

    _repos() { return p9RepositoriesFor(this.db || getSqliteDb()); }

    async _root(workspaceId, ownerId) {
        const workspace = await this.workspaces.getById(workspaceId, ownerId);
        return path.resolve(workspace.rootPath);
    }

    async readFileConfig(root) {
        for (const relative of [CONFIG_FILE, ...LEGACY_FILES]) {
            const absolute = path.join(root, relative);
            let stat;
            try { stat = await this.fs.promises.lstat(absolute); } catch { continue; }
            if (!stat.isFile() || stat.isSymbolicLink()) continue;
            if (stat.size > MAX_CONFIG_BYTES) throw configError('CONFIG_TOO_LARGE', `${relative} is too large`);
            let parsed;
            try { parsed = JSON.parse(await this.fs.promises.readFile(absolute, 'utf8')); }
            catch { throw configError('CONFIG_INVALID', `${relative} is not valid JSON`); }
            validateConfig(parsed);
            return { source: relative, config: parsed };
        }
        return { source: null, config: {} };
    }

    async effective({ ownerId, workspaceId } = {}) {
        const root = await this._root(workspaceId, ownerId);
        const active = this._repos().projectConfigs.active(workspaceId);
        const file = await this.readFileConfig(root);
        let merged = { ...DEFAULTS };
        // The persisted owner/workspace override is the highest layer.
        if (active) merged = deepMerge(merged, active.config);
        merged = deepMerge(merged, file.config);
        return {
            workspaceId,
            config: merged,
            layers: {
                builtin: DEFAULTS,
                persisted: active ? { version: active.version, config: active.config } : null,
                file: file.source ? { source: file.source, config: file.config } : null
            }
        };
    }

    async save({ ownerId, workspaceId, config } = {}) {
        await this._root(workspaceId, ownerId);
        const valid = validateConfig(config);
        return this._repos().projectConfigs.save({ ownerId, workspaceId, config: valid });
    }

    versions(ownerId, workspaceId) {
        return this._repos().projectConfigs.versions(workspaceId);
    }

    activate(ownerId, workspaceId, version) {
        const out = this._repos().projectConfigs.activate(workspaceId, version);
        if (!out) throw configError('CONFIG_VERSION_NOT_FOUND', 'configuration version not found', 404);
        return out;
    }

    async migrate({ ownerId, workspaceId } = {}) {
        const root = await this._root(workspaceId, ownerId);
        for (const relative of LEGACY_FILES) {
            const absolute = path.join(root, relative);
            try {
                const stat = await this.fs.promises.lstat(absolute);
                if (!stat.isFile() || stat.isSymbolicLink()) continue;
                const parsed = JSON.parse(await this.fs.promises.readFile(absolute, 'utf8'));
                validateConfig(parsed);
                return {
                    found: true, source: relative, target: CONFIG_FILE,
                    config: deepMerge(DEFAULTS, parsed),
                    writePerformed: false,
                    note: 'Review and save this configuration explicitly; migration never writes a file.'
                };
            } catch (err) {
                if (err.code === 'ENOENT') continue;
                throw err;
            }
        }
        return { found: false, source: null, target: CONFIG_FILE, config: DEFAULTS, writePerformed: false };
    }
}

module.exports = {
    ProjectConfigService, DEFAULTS, CONFIG_FILE, LEGACY_FILES, deepMerge, validateConfig, assertNoSecrets
};
