/**
 * P8 installer: analyze -> persist reviewable plan -> explicit approval ->
 * registry entry + immutable version snapshot. Installation never starts an
 * external process; LifecycleService does that only after a separate action.
 */
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { p8RepositoriesFor } = require('../../db/p8Repositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { resolveSandboxPath } = require('../filesystem/sandbox');
const { WorkspaceService } = require('../workspaceService');
const { validationError, notFoundError, conflictError } = require('../domainErrors');
const { normalizeManifest, stableStringify } = require('./manifestAnalyzer');
const { RegistryService } = require('./registryService');

const MAX_MANIFEST_BYTES = 512 * 1024;
const PLAN_TTL_MS = 15 * 60 * 1000;

function approvalHashFor(sourceHash, manifestHash) {
    return crypto.createHash('sha256').update(`${sourceHash}:${manifestHash}`).digest('hex');
}

async function readBounded(file) {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) {
        throw Object.assign(new Error('MCP manifest is too large'), { status: 400, code: 'MCP_MANIFEST_TOO_LARGE' });
    }
    return fs.readFile(file, 'utf8');
}

function parseJson(text, label) {
    try { return JSON.parse(text); } catch {
        throw Object.assign(new Error(`${label} is not valid JSON`), { status: 400, code: 'MCP_MANIFEST_INVALID' });
    }
}

class InstallerService {
    constructor({ db = null, workspaceService = null, registry = null, now = () => Date.now() } = {}) {
        this.db = db;
        this.workspaceService = workspaceService;
        this.registry = registry || new RegistryService({ db, workspaceService });
        this.now = now;
    }

    _repos() { return p8RepositoriesFor(this.db || getSqliteDb()); }
    _workspaces() { return this.workspaceService || WorkspaceService.default(); }

    async _workspaceRoot(workspaceId, ownerId) {
        try {
            const ws = await this._workspaces().getById(workspaceId, ownerId);
            return ws.rootPath;
        } catch {
            throw notFoundError('workspace not found');
        }
    }

    async _readWorkspaceSource({ ownerId, workspaceId, relativePath = null }) {
        if (!workspaceId) throw validationError('workspaceId is required to scan a workspace');
        const root = await this._workspaceRoot(workspaceId, ownerId);
        const candidates = relativePath
            ? [{ path: relativePath, kind: null }]
            : [
                { path: 'comet.integrations.json', kind: 'manifest' },
                { path: '.mcp.json', kind: 'mcp_json' }
            ];
        for (const candidate of candidates) {
            let resolved;
            try { resolved = await resolveSandboxPath(candidate.path, { root }); }
            catch { throw Object.assign(new Error('manifest path escapes the workspace'), { status: 400, code: 'MCP_MANIFEST_PATH' }); }
            let text;
            try { text = await readBounded(resolved.absolutePath); }
            catch (err) {
                if (err && err.code === 'ENOENT' && !relativePath) continue;
                throw err;
            }
            const kind = candidate.kind || (/\.mcp\.json$/i.test(candidate.path) ? 'mcp_json' : 'manifest');
            const raw = parseJson(text, candidate.path);
            const sourceHash = crypto.createHash('sha256').update(text).digest('hex');
            let readme = null;
            try {
                const rm = await resolveSandboxPath('README.md', { root });
                const stat = await fs.stat(rm.absolutePath);
                if (stat.isFile() && stat.size <= MAX_MANIFEST_BYTES) readme = await fs.readFile(rm.absolutePath, 'utf8');
            } catch { /* README is optional */ }
            return { raw, sourceKind: kind, sourcePath: candidate.path, sourceHash, readme };
        }
        throw Object.assign(new Error('no comet.integrations.json or .mcp.json found in this workspace'), {
            status: 404, code: 'MCP_MANIFEST_NOT_FOUND'
        });
    }

    async discover({ ownerId, workspaceId, relativePath = null }) {
        const source = await this._readWorkspaceSource({ ownerId, workspaceId, relativePath });
        const normalized = normalizeManifest(source.raw, { sourceKind: source.sourceKind, sourcePath: source.sourcePath });
        if (source.readme) {
            normalized.readmeSuggestions = require('./manifestAnalyzer').extractReadmeSuggestions(source.readme);
            if (normalized.readmeSuggestions.length) {
                normalized.warnings.push({ code: 'README_SUGGESTIONS', message: 'README contains commands shown for review only; none are executed' });
            }
        }
        return {
            sourceKind: source.sourceKind,
            sourcePath: source.sourcePath,
            sourceHash: source.sourceHash,
            manifestHash: normalized.manifestHash,
            warnings: normalized.warnings,
            readmeSuggestions: normalized.readmeSuggestions,
            servers: normalized.servers.map((s) => ({
                name: s.name, slug: s.slug, transport: s.transport,
                command: s.command, args: s.args, url: s.url,
                credentials: s.credentials, riskLevel: s.riskLevel
            }))
        };
    }

    async analyze({ ownerId, workspaceId = null, relativePath = null, manifest = null, sourceKind = 'manifest', scope = null }) {
        let source;
        if (manifest) {
            if (typeof manifest !== 'object' || Array.isArray(manifest)) throw validationError('manifest must be an object');
            const text = stableStringify(manifest);
            if (Buffer.byteLength(text, 'utf8') > MAX_MANIFEST_BYTES) throw Object.assign(new Error('MCP manifest is too large'), { status: 400, code: 'MCP_MANIFEST_TOO_LARGE' });
            source = {
                raw: manifest, sourceKind: sourceKind === 'mcp_json' ? 'mcp_json' : 'manifest',
                sourcePath: null, sourceHash: crypto.createHash('sha256').update(text).digest('hex'), readme: null
            };
        } else {
            source = await this._readWorkspaceSource({ ownerId, workspaceId, relativePath });
        }
        const normalized = normalizeManifest(source.raw, { sourceKind: source.sourceKind, sourcePath: source.sourcePath });
        if (source.readme) {
            normalized.readme = source.readme;
            normalized.readmeSuggestions = require('./manifestAnalyzer').extractReadmeSuggestions(source.readme);
            if (normalized.readmeSuggestions.length) {
                normalized.warnings.push({ code: 'README_SUGGESTIONS', message: 'README contains commands that are shown for review only; none are executed' });
            }
        }
        const requestedScope = scope || { scopeType: 'owner' };
        const validated = await this.registry.validateScope({ ownerId, ...requestedScope });
        const plans = [];
        for (const server of normalized.servers) {
            this.registry.assertNameAvailable(ownerId, validated.scopeKey, server.slug);
            const plan = this._repos().mcpPlans.create({
                ownerId,
                kind: 'install',
                sourceKind: source.sourceKind,
                sourcePath: source.sourcePath,
                sourceHash: source.sourceHash,
                manifestHash: normalized.manifestHash,
                manifest: {
                    server,
                    readmeSuggestions: normalized.readmeSuggestions,
                    scope: validated
                },
                warnings: normalized.warnings,
                expiresAt: new Date(this.now() + PLAN_TTL_MS).toISOString()
            });
            plans.push(this.publicPlan(plan, normalized));
        }
        return {
            sourceKind: source.sourceKind,
            sourcePath: source.sourcePath,
            sourceHash: source.sourceHash,
            manifestHash: normalized.manifestHash,
            readmeSuggestions: normalized.readmeSuggestions,
            warnings: normalized.warnings,
            plans
        };
    }

    publicPlan(plan, normalized = null) {
        const approvalHash = approvalHashFor(plan.sourceHash, plan.manifestHash);
        return {
            planId: plan.planId,
            kind: plan.kind,
            sourceKind: plan.sourceKind,
            sourcePath: plan.sourcePath,
            sourceHash: plan.sourceHash,
            manifestHash: plan.manifestHash,
            approvalHash,
            status: plan.status,
            expiresAt: plan.expiresAt,
            warnings: plan.warnings,
            server: plan.manifest.server || null,
            readmeSuggestions: normalized ? normalized.readmeSuggestions : (plan.manifest.readmeSuggestions || []),
            scope: plan.manifest.scope || null
        };
    }

    getPlan(planId, ownerId) {
        const plan = this._repos().mcpPlans.get(planId, ownerId);
        if (!plan) throw notFoundError('MCP install plan not found');
        return plan;
    }

    _assertApprovable(plan, { approve, approvalHash }) {
        if (plan.status !== 'pending') throw conflictError(`MCP plan is ${plan.status}`);
        if (new Date(plan.expiresAt).getTime() <= this.now()) {
            this._repos().mcpPlans.setStatus(plan.planId, plan.ownerId, 'expired');
            throw conflictError('MCP install plan expired; analyze again');
        }
        if (approve !== true) throw validationError('explicit approval is required');
        const expected = approvalHashFor(plan.sourceHash, plan.manifestHash);
        if (typeof approvalHash !== 'string' || approvalHash !== expected) {
            throw Object.assign(new Error('approval hash does not match the reviewed plan'), { status: 409, code: 'MCP_PLAN_HASH_MISMATCH' });
        }
    }

    install(planId, { ownerId, approve = false, approvalHash = null }) {
        const repos = this._repos();
        const plan = this.getPlan(planId, ownerId);
        this._assertApprovable(plan, { approve, approvalHash });
        const server = plan.manifest.server;
        const scope = plan.manifest.scope || { scopeType: 'owner', scopeKey: 'owner', projectId: null, workspaceId: null };
        this.registry.assertNameAvailable(ownerId, scope.scopeKey, server.slug);
        const created = repos.mcpServers.create({
            ownerId, name: server.name, slug: server.slug, description: server.description,
            transport: server.transport, scopeType: scope.scopeType, scopeKey: scope.scopeKey,
            projectId: scope.projectId, workspaceId: scope.workspaceId,
            sourceKind: plan.sourceKind, sourcePath: plan.sourcePath,
            manifestHash: plan.manifestHash, config: server, riskLevel: server.riskLevel || 'write'
        });
        repos.mcpVersions.create({
            serverId: created.serverId, version: 1, config: server,
            manifestHash: plan.manifestHash, status: 'active'
        });
        repos.mcpPlans.setStatus(planId, ownerId, 'consumed');
        repos.mcpLifecycle.append({
            serverId: created.serverId, ownerId, action: 'install', status: 'installed',
            detail: { sourceKind: plan.sourceKind, sourcePath: plan.sourcePath }
        });
        return this.registry.view(created.serverId, ownerId);
    }

    async analyzeUpdate({ serverId, ownerId, workspaceId = null, relativePath = null, manifest = null, sourceKind = 'manifest' }) {
        const server = this.registry.get(serverId, ownerId);
        let source;
        if (manifest) {
            const text = stableStringify(manifest);
            source = { raw: manifest, sourceKind, sourcePath: null, sourceHash: crypto.createHash('sha256').update(text).digest('hex'), readme: null };
        } else {
            source = await this._readWorkspaceSource({ ownerId, workspaceId, relativePath });
        }
        const normalized = normalizeManifest(source.raw, { sourceKind: source.sourceKind, sourcePath: source.sourcePath });
        const match = normalized.servers.find((s) => s.slug === server.slug);
        if (!match) throw validationError(`updated manifest does not contain server "${server.slug}"`);
        const plan = this._repos().mcpPlans.create({
            ownerId, kind: 'update', serverId, sourceKind: source.sourceKind,
            sourcePath: source.sourcePath, sourceHash: source.sourceHash,
            manifestHash: normalized.manifestHash,
            manifest: { server: match, scope: {
                scopeType: server.scopeType, scopeKey: server.scopeKey,
                projectId: server.projectId, workspaceId: server.workspaceId
            }, readmeSuggestions: normalized.readmeSuggestions },
            warnings: normalized.warnings,
            expiresAt: new Date(this.now() + PLAN_TTL_MS).toISOString()
        });
        return this.publicPlan(plan, normalized);
    }
}

module.exports = { InstallerService, approvalHashFor, MAX_MANIFEST_BYTES, PLAN_TTL_MS };
