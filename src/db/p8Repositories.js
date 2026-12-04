/**
 * P8 MCP & Integration Platform repositories (SQLite).
 *
 * All SQL lives here. Services validate and orchestrate; repositories never
 * decrypt credentials, spawn processes, or expose secret values.
 */
const crypto = require('crypto');
const { getSqliteDb } = require('./sqliteDb');

const SERVER_STATUSES = ['installed', 'starting', 'running', 'stopped', 'updating', 'disabled', 'error', 'uninstalling'];
const RISKS = ['read', 'write', 'high'];
const TRANSPORTS = ['stdio', 'streamable_http'];
const SCOPES = ['owner', 'project', 'workspace'];

function nowIso() { return new Date().toISOString(); }
function newId(prefix) { return `${prefix}_${crypto.randomBytes(12).toString('hex')}`; }
function safeJson(value, fallback) {
    if (value === null || value === undefined) return fallback;
    if (typeof value === 'object') return value;
    try { const parsed = JSON.parse(value); return parsed === null || parsed === undefined ? fallback : parsed; }
    catch { return fallback; }
}

class McpServerRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }
    _map(row) {
        if (!row) return null;
        return {
            serverId: row.server_id,
            ownerId: row.owner_id,
            name: row.name,
            slug: row.slug,
            description: row.description,
            transport: row.transport,
            scopeType: row.scope_type,
            scopeKey: row.scope_key,
            projectId: row.project_id,
            workspaceId: row.workspace_id,
            sourceKind: row.source_kind,
            sourcePath: row.source_path,
            sourceUrl: row.source_url,
            manifestHash: row.manifest_hash,
            config: safeJson(row.config_json, {}),
            version: row.version,
            status: row.status,
            riskLevel: row.risk_level,
            toolCount: row.tool_count,
            lastHealth: row.last_health,
            lastHealthAt: row.last_health_at,
            lastError: row.last_error,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }
    create({
        serverId = null, ownerId, name, slug, description = null, transport, scopeType,
        scopeKey, projectId = null, workspaceId = null, sourceKind = 'manifest',
        sourcePath = null, sourceUrl = null, manifestHash, config, riskLevel = 'write'
    }) {
        const id = serverId || newId('mcps');
        const now = nowIso();
        this._db().prepare(`
            INSERT INTO mcp_servers
              (server_id, owner_id, name, slug, description, transport, scope_type, scope_key,
               project_id, workspace_id, source_kind, source_path, source_url, manifest_hash,
               config_json, version, status, risk_level, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'installed', ?, ?, ?)
        `).run(id, ownerId, name, slug, description, transport, scopeType, scopeKey,
            projectId, workspaceId, sourceKind, sourcePath, sourceUrl, manifestHash,
            JSON.stringify(config || {}), riskLevel, now, now);
        return this.getById(id);
    }
    getById(serverId) {
        return this._map(this._db().prepare('SELECT * FROM mcp_servers WHERE server_id = ?').get(serverId));
    }
    getOwned(serverId, ownerId) {
        return this._map(this._db().prepare('SELECT * FROM mcp_servers WHERE server_id = ? AND owner_id = ?').get(serverId, ownerId));
    }
    findByName(ownerId, scopeKey, slug) {
        return this._map(this._db().prepare('SELECT * FROM mcp_servers WHERE owner_id = ? AND scope_key = ? AND slug = ?').get(ownerId, scopeKey, slug));
    }
    list({ ownerId, scopeType = null, scopeKey = null, status = null, limit = 100 } = {}) {
        const where = ['owner_id = ?'];
        const params = [ownerId];
        if (scopeType) { where.push('scope_type = ?'); params.push(scopeType); }
        if (scopeKey) { where.push('scope_key = ?'); params.push(scopeKey); }
        if (status) { where.push('status = ?'); params.push(status); }
        params.push(Math.min(Math.max(Number(limit) || 100, 1), 200));
        return this._db().prepare(`
            SELECT * FROM mcp_servers WHERE ${where.join(' AND ')}
            ORDER BY name ASC LIMIT ?
        `).all(...params).map((row) => this._map(row));
    }
    update(serverId, ownerId, patch = {}) {
        const current = this.getOwned(serverId, ownerId);
        if (!current) return null;
        const next = {
            name: patch.name === undefined ? current.name : patch.name,
            description: patch.description === undefined ? current.description : patch.description,
            config: patch.config === undefined ? current.config : patch.config,
            version: patch.version === undefined ? current.version : patch.version,
            status: patch.status === undefined ? current.status : patch.status,
            riskLevel: patch.riskLevel === undefined ? current.riskLevel : patch.riskLevel,
            manifestHash: patch.manifestHash === undefined ? current.manifestHash : patch.manifestHash,
            toolCount: patch.toolCount === undefined ? current.toolCount : patch.toolCount,
            lastHealth: patch.lastHealth === undefined ? current.lastHealth : patch.lastHealth,
            lastHealthAt: patch.lastHealthAt === undefined ? current.lastHealthAt : patch.lastHealthAt,
            lastError: patch.lastError === undefined ? current.lastError : patch.lastError
        };
        this._db().prepare(`
            UPDATE mcp_servers SET name = ?, description = ?, config_json = ?, version = ?,
              status = ?, risk_level = ?, manifest_hash = ?, tool_count = ?, last_health = ?,
              last_health_at = ?, last_error = ?, updated_at = ?
            WHERE server_id = ? AND owner_id = ?
        `).run(next.name, next.description, JSON.stringify(next.config || {}), next.version,
            next.status, next.riskLevel, next.manifestHash, next.toolCount, next.lastHealth,
            next.lastHealthAt, next.lastError, nowIso(), serverId, ownerId);
        return this.getOwned(serverId, ownerId);
    }
    setStatus(serverId, ownerId, status, extra = {}) {
        return this.update(serverId, ownerId, { ...extra, status });
    }
    remove(serverId, ownerId) {
        return this._db().prepare('DELETE FROM mcp_servers WHERE server_id = ? AND owner_id = ?').run(serverId, ownerId).changes > 0;
    }
    countByStatus(ownerId) {
        const rows = this._db().prepare('SELECT status, COUNT(*) c FROM mcp_servers WHERE owner_id = ? GROUP BY status').all(ownerId);
        const out = { total: 0 };
        for (const status of SERVER_STATUSES) out[status] = 0;
        for (const row of rows) { out[row.status] = row.c; out.total += row.c; }
        return out;
    }
    listRunning() {
        return this._db().prepare("SELECT * FROM mcp_servers WHERE status = 'running'").all().map((row) => this._map(row));
    }
    recoverInterrupted() {
        const rows = this._db().prepare("SELECT server_id, owner_id FROM mcp_servers WHERE status IN ('starting', 'updating', 'uninstalling')").all();
        const stmt = this._db().prepare("UPDATE mcp_servers SET status = 'error', last_error = 'interrupted', updated_at = ? WHERE server_id = ?");
        const now = nowIso();
        for (const row of rows) stmt.run(now, row.server_id);
        return rows;
    }
}

class McpVersionRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }
    _map(row) {
        if (!row) return null;
        return {
            serverId: row.server_id, version: row.version,
            config: safeJson(row.config_json, {}), manifestHash: row.manifest_hash,
            status: row.status, createdAt: row.created_at, activatedAt: row.activated_at
        };
    }
    create({ serverId, version, config, manifestHash, status = 'active' }) {
        this._db().prepare(`
            INSERT INTO mcp_server_versions (server_id, version, config_json, manifest_hash, status, activated_at)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(serverId, version, JSON.stringify(config || {}), manifestHash, status,
            status === 'active' ? nowIso() : null);
        return this.get(serverId, version);
    }
    get(serverId, version) {
        return this._map(this._db().prepare('SELECT * FROM mcp_server_versions WHERE server_id = ? AND version = ?').get(serverId, version));
    }
    active(serverId) {
        return this._map(this._db().prepare("SELECT * FROM mcp_server_versions WHERE server_id = ? AND status = 'active' ORDER BY version DESC LIMIT 1").get(serverId));
    }
    latest(serverId) {
        return this._map(this._db().prepare('SELECT * FROM mcp_server_versions WHERE server_id = ? ORDER BY version DESC LIMIT 1').get(serverId));
    }
    list(serverId) {
        return this._db().prepare('SELECT * FROM mcp_server_versions WHERE server_id = ? ORDER BY version DESC').all(serverId).map((r) => this._map(r));
    }
    setStatus(serverId, version, status) {
        this._db().prepare('UPDATE mcp_server_versions SET status = ?, activated_at = COALESCE(?, activated_at) WHERE server_id = ? AND version = ?')
            .run(status, status === 'active' ? nowIso() : null, serverId, version);
        return this.get(serverId, version);
    }
    supersedeAll(serverId) {
        this._db().prepare("UPDATE mcp_server_versions SET status = 'superseded' WHERE server_id = ? AND status = 'active'").run(serverId);
    }
}

class McpCredentialRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }
    _map(row, includeValue = false) {
        if (!row) return null;
        const out = {
            credentialId: row.credential_id, serverId: row.server_id, ownerId: row.owner_id,
            key: row.key, kind: row.kind, fingerprint: row.fingerprint,
            scopes: safeJson(row.scopes_json, []), expiresAt: row.expires_at,
            createdAt: row.created_at, updatedAt: row.updated_at
        };
        if (includeValue) out.encryptedValue = row.encrypted_value;
        return out;
    }
    upsert({ credentialId = null, serverId, ownerId, key, kind, encryptedValue, fingerprint, scopes = [], expiresAt = null }) {
        const existing = this._db().prepare('SELECT credential_id FROM mcp_credentials WHERE server_id = ? AND key = ?').get(serverId, key);
        const id = existing ? existing.credential_id : (credentialId || newId('mcpc'));
        const now = nowIso();
        if (existing) {
            this._db().prepare(`
                UPDATE mcp_credentials SET kind = ?, encrypted_value = ?, fingerprint = ?,
                  scopes_json = ?, expires_at = ?, updated_at = ? WHERE credential_id = ?
            `).run(kind, encryptedValue, fingerprint, JSON.stringify(scopes || []), expiresAt, now, id);
        } else {
            this._db().prepare(`
                INSERT INTO mcp_credentials
                  (credential_id, server_id, owner_id, key, kind, encrypted_value, fingerprint, scopes_json, expires_at, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(id, serverId, ownerId, key, kind, encryptedValue, fingerprint, JSON.stringify(scopes || []), expiresAt, now, now);
        }
        return this.get(id, ownerId);
    }
    get(credentialId, ownerId, includeValue = false) {
        return this._map(this._db().prepare('SELECT * FROM mcp_credentials WHERE credential_id = ? AND owner_id = ?').get(credentialId, ownerId), includeValue);
    }
    getByKey(serverId, key, ownerId, includeValue = false) {
        return this._map(this._db().prepare('SELECT * FROM mcp_credentials WHERE server_id = ? AND key = ? AND owner_id = ?').get(serverId, key, ownerId), includeValue);
    }
    list(serverId, ownerId) {
        return this._db().prepare('SELECT * FROM mcp_credentials WHERE server_id = ? AND owner_id = ? ORDER BY key ASC').all(serverId, ownerId).map((r) => this._map(r));
    }
    remove(credentialId, ownerId) {
        return this._db().prepare('DELETE FROM mcp_credentials WHERE credential_id = ? AND owner_id = ?').run(credentialId, ownerId).changes > 0;
    }
    removeForServer(serverId, ownerId) {
        return this._db().prepare('DELETE FROM mcp_credentials WHERE server_id = ? AND owner_id = ?').run(serverId, ownerId).changes;
    }
    allSecretsForServer(serverId, ownerId) {
        return this._db().prepare('SELECT * FROM mcp_credentials WHERE server_id = ? AND owner_id = ?').all(serverId, ownerId)
            .map((r) => this._map(r, true));
    }
}

class McpToolRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }
    _map(row) {
        if (!row) return null;
        return {
            toolId: row.tool_id, serverId: row.server_id, ownerId: row.owner_id,
            name: row.name, exposedName: row.exposed_name, description: row.description,
            inputSchema: safeJson(row.input_schema_json, {}), outputSchema: safeJson(row.output_schema_json, {}),
            capabilities: safeJson(row.capabilities_json, []), riskLevel: row.risk_level,
            readOnly: !!row.read_only, destructive: !!row.destructive, enabled: !!row.enabled,
            schemaHash: row.schema_hash, discoveredAt: row.discovered_at, updatedAt: row.updated_at
        };
    }
    replaceForServer(serverId, ownerId, tools = []) {
        const db = this._db();
        const now = nowIso();
        const existing = db.prepare('SELECT tool_id, name FROM mcp_tools WHERE server_id = ?').all(serverId);
        const names = new Set(tools.map((t) => t.name));
        for (const row of existing) {
            if (!names.has(row.name)) db.prepare('DELETE FROM mcp_tools WHERE tool_id = ?').run(row.tool_id);
        }
        for (const tool of tools) {
            const current = db.prepare('SELECT tool_id FROM mcp_tools WHERE server_id = ? AND name = ?').get(serverId, tool.name);
            const id = current ? current.tool_id : (tool.toolId || newId('mcpt'));
            if (current) {
                db.prepare(`
                    UPDATE mcp_tools SET exposed_name = ?, description = ?, input_schema_json = ?,
                      output_schema_json = ?, capabilities_json = ?, risk_level = ?, read_only = ?,
                      destructive = ?, enabled = 1, schema_hash = ?, updated_at = ? WHERE tool_id = ?
                `).run(tool.exposedName, tool.description || '', JSON.stringify(tool.inputSchema || {}),
                    JSON.stringify(tool.outputSchema || {}), JSON.stringify(tool.capabilities || []),
                    tool.riskLevel, tool.readOnly ? 1 : 0, tool.destructive ? 1 : 0,
                    tool.schemaHash, now, id);
            } else {
                db.prepare(`
                    INSERT INTO mcp_tools
                      (tool_id, server_id, owner_id, name, exposed_name, description, input_schema_json,
                       output_schema_json, capabilities_json, risk_level, read_only, destructive,
                       enabled, schema_hash, discovered_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
                `).run(id, serverId, ownerId, tool.name, tool.exposedName, tool.description || '',
                    JSON.stringify(tool.inputSchema || {}), JSON.stringify(tool.outputSchema || {}),
                    JSON.stringify(tool.capabilities || []), tool.riskLevel,
                    tool.readOnly ? 1 : 0, tool.destructive ? 1 : 0, tool.schemaHash, now, now);
            }
        }
        db.prepare('UPDATE mcp_servers SET tool_count = ?, updated_at = ? WHERE server_id = ?')
            .run(tools.length, now, serverId);
        return this.listForServer(serverId, ownerId);
    }
    listForServer(serverId, ownerId) {
        return this._db().prepare('SELECT * FROM mcp_tools WHERE server_id = ? AND owner_id = ? ORDER BY name ASC').all(serverId, ownerId).map((r) => this._map(r));
    }
    listForOwner(ownerId, { serverId = null, limit = 200 } = {}) {
        const params = [ownerId];
        let sql = 'SELECT * FROM mcp_tools WHERE owner_id = ?';
        if (serverId) { sql += ' AND server_id = ?'; params.push(serverId); }
        sql += ' ORDER BY server_id, name LIMIT ?';
        params.push(Math.min(Math.max(Number(limit) || 200, 1), 500));
        return this._db().prepare(sql).all(...params).map((r) => this._map(r));
    }
    getById(toolId, ownerId) {
        return this._map(this._db().prepare('SELECT * FROM mcp_tools WHERE tool_id = ? AND owner_id = ?').get(toolId, ownerId));
    }
    getByExposedName(exposedName, ownerId) {
        return this._map(this._db().prepare('SELECT * FROM mcp_tools WHERE exposed_name = ? AND owner_id = ?').get(exposedName, ownerId));
    }
    removeForServer(serverId) {
        return this._db().prepare('DELETE FROM mcp_tools WHERE server_id = ?').run(serverId).changes;
    }
    setEnabled(serverId, enabled) {
        this._db().prepare('UPDATE mcp_tools SET enabled = ?, updated_at = ? WHERE server_id = ?').run(enabled ? 1 : 0, nowIso(), serverId);
    }
}

class McpPermissionRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }
    _map(row) {
        if (!row) return null;
        return {
            permissionId: row.permission_id, ownerId: row.owner_id, workerId: row.worker_id,
            serverId: row.server_id, toolName: row.tool_name, allowed: !!row.allowed,
            maxRisk: row.max_risk, createdAt: row.created_at, updatedAt: row.updated_at
        };
    }
    upsert({ ownerId, workerId, serverId, toolName, allowed = true, maxRisk = 'write' }) {
        const existing = this._db().prepare('SELECT permission_id FROM mcp_permissions WHERE worker_id = ? AND server_id = ? AND tool_name = ?')
            .get(workerId, serverId, toolName);
        const id = existing ? existing.permission_id : newId('mcpm');
        const now = nowIso();
        if (existing) {
            this._db().prepare('UPDATE mcp_permissions SET allowed = ?, max_risk = ?, updated_at = ? WHERE permission_id = ?')
                .run(allowed ? 1 : 0, maxRisk, now, id);
        } else {
            this._db().prepare(`
                INSERT INTO mcp_permissions
                  (permission_id, owner_id, worker_id, server_id, tool_name, allowed, max_risk, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(id, ownerId, workerId, serverId, toolName, allowed ? 1 : 0, maxRisk, now, now);
        }
        return this.get(id, ownerId);
    }
    get(permissionId, ownerId) {
        return this._map(this._db().prepare('SELECT * FROM mcp_permissions WHERE permission_id = ? AND owner_id = ?').get(permissionId, ownerId));
    }
    find(workerId, serverId, toolName, ownerId) {
        return this._map(this._db().prepare('SELECT * FROM mcp_permissions WHERE worker_id = ? AND server_id = ? AND tool_name = ? AND owner_id = ?')
            .get(workerId, serverId, toolName, ownerId));
    }
    list(ownerId, { workerId = null, serverId = null, limit = 200 } = {}) {
        const where = ['owner_id = ?'];
        const params = [ownerId];
        if (workerId) { where.push('worker_id = ?'); params.push(workerId); }
        if (serverId) { where.push('server_id = ?'); params.push(serverId); }
        params.push(Math.min(Math.max(Number(limit) || 200, 1), 500));
        return this._db().prepare(`SELECT * FROM mcp_permissions WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
            .all(...params).map((r) => this._map(r));
    }
    remove(permissionId, ownerId) {
        return this._db().prepare('DELETE FROM mcp_permissions WHERE permission_id = ? AND owner_id = ?').run(permissionId, ownerId).changes > 0;
    }
    removeForServer(serverId, ownerId) {
        return this._db().prepare('DELETE FROM mcp_permissions WHERE server_id = ? AND owner_id = ?').run(serverId, ownerId).changes;
    }
}

class McpAuditRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }
    append({ ownerId, serverId, toolName, workerId = null, taskId = null, decision, reasonCode = null, riskLevel = null, approval = null, status = null, durationMs = null, errorCode = null }) {
        this._db().prepare(`
            INSERT INTO mcp_tool_audit
              (owner_id, server_id, tool_name, worker_id, task_id, decision, reason_code, risk_level, approval, status, duration_ms, error_code)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(ownerId, serverId, toolName, workerId, taskId, decision, reasonCode, riskLevel, approval, status, durationMs, errorCode);
    }
    list(ownerId, { serverId = null, limit = 100 } = {}) {
        const params = [ownerId];
        let sql = 'SELECT * FROM mcp_tool_audit WHERE owner_id = ?';
        if (serverId) { sql += ' AND server_id = ?'; params.push(serverId); }
        sql += ' ORDER BY created_at DESC, audit_id DESC LIMIT ?';
        params.push(Math.min(Math.max(Number(limit) || 100, 1), 500));
        return this._db().prepare(sql).all(...params).map((row) => ({
            auditId: row.audit_id, serverId: row.server_id, toolName: row.tool_name,
            workerId: row.worker_id, taskId: row.task_id, decision: row.decision,
            reasonCode: row.reason_code, riskLevel: row.risk_level, approval: row.approval,
            status: row.status, durationMs: row.duration_ms, errorCode: row.error_code,
            createdAt: row.created_at
        }));
    }
}

class McpHealthRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }
    append({ serverId, ownerId, status, latencyMs = null, errorCode = null }) {
        this._db().prepare(`
            INSERT INTO mcp_health_checks (server_id, owner_id, status, latency_ms, error_code)
            VALUES (?, ?, ?, ?, ?)
        `).run(serverId, ownerId, status, latencyMs, errorCode);
        this._db().prepare('DELETE FROM mcp_health_checks WHERE server_id = ? AND health_id NOT IN (SELECT health_id FROM mcp_health_checks WHERE server_id = ? ORDER BY checked_at DESC, health_id DESC LIMIT 50)')
            .run(serverId, serverId);
    }
    latest(serverId) {
        const row = this._db().prepare('SELECT * FROM mcp_health_checks WHERE server_id = ? ORDER BY checked_at DESC, health_id DESC LIMIT 1').get(serverId);
        return row ? { status: row.status, latencyMs: row.latency_ms, errorCode: row.error_code, checkedAt: row.checked_at } : null;
    }
    list(serverId, { limit = 20 } = {}) {
        return this._db().prepare('SELECT * FROM mcp_health_checks WHERE server_id = ? ORDER BY checked_at DESC, health_id DESC LIMIT ?')
            .all(serverId, Math.min(Math.max(Number(limit) || 20, 1), 100)).map((row) => ({
                status: row.status, latencyMs: row.latency_ms, errorCode: row.error_code, checkedAt: row.checked_at
            }));
    }
}

class McpPlanRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }
    create({ ownerId, kind, serverId = null, sourceKind, sourcePath = null, sourceHash, manifestHash, manifest, warnings = [], expiresAt }) {
        const id = newId('mcpp');
        this._db().prepare(`
            INSERT INTO mcp_install_plans
              (plan_id, owner_id, kind, server_id, source_kind, source_path, source_hash, manifest_hash, manifest_json, warnings_json, status, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
        `).run(id, ownerId, kind, serverId, sourceKind, sourcePath, sourceHash, manifestHash, JSON.stringify(manifest || {}), JSON.stringify(warnings || []), expiresAt);
        return this.get(id, ownerId);
    }
    _map(row) {
        if (!row) return null;
        return {
            planId: row.plan_id, ownerId: row.owner_id, kind: row.kind, serverId: row.server_id,
            sourceKind: row.source_kind, sourcePath: row.source_path, sourceHash: row.source_hash,
            manifestHash: row.manifest_hash, manifest: safeJson(row.manifest_json, {}),
            warnings: safeJson(row.warnings_json, []), status: row.status,
            expiresAt: row.expires_at, createdAt: row.created_at, consumedAt: row.consumed_at
        };
    }
    get(planId, ownerId) {
        return this._map(this._db().prepare('SELECT * FROM mcp_install_plans WHERE plan_id = ? AND owner_id = ?').get(planId, ownerId));
    }
    setStatus(planId, ownerId, status) {
        this._db().prepare('UPDATE mcp_install_plans SET status = ?, consumed_at = ? WHERE plan_id = ? AND owner_id = ?')
            .run(status, status === 'consumed' ? nowIso() : null, planId, ownerId);
        return this.get(planId, ownerId);
    }
}

class McpLifecycleRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }
    append({ serverId, ownerId, action, status, detail = {} }) {
        this._db().prepare(`INSERT INTO mcp_lifecycle_events (server_id, owner_id, action, status, detail_json) VALUES (?, ?, ?, ?, ?)`)
            .run(serverId, ownerId, action, status, JSON.stringify(detail || {}));
    }
    list(serverId, ownerId, { limit = 50 } = {}) {
        return this._db().prepare('SELECT * FROM mcp_lifecycle_events WHERE server_id = ? AND owner_id = ? ORDER BY created_at DESC, event_id DESC LIMIT ?')
            .all(serverId, ownerId, Math.min(Math.max(Number(limit) || 50, 1), 100)).map((row) => ({
                eventId: row.event_id, action: row.action, status: row.status,
                detail: safeJson(row.detail_json, {}), createdAt: row.created_at
            }));
    }
}

function p8RepositoriesFor(db) {
    return {
        mcpServers: new McpServerRepository(db),
        mcpVersions: new McpVersionRepository(db),
        mcpCredentials: new McpCredentialRepository(db),
        mcpTools: new McpToolRepository(db),
        mcpPermissions: new McpPermissionRepository(db),
        mcpAudit: new McpAuditRepository(db),
        mcpHealth: new McpHealthRepository(db),
        mcpPlans: new McpPlanRepository(db),
        mcpLifecycle: new McpLifecycleRepository(db)
    };
}

module.exports = {
    McpServerRepository, McpVersionRepository, McpCredentialRepository,
    McpToolRepository, McpPermissionRepository, McpAuditRepository,
    McpHealthRepository, McpPlanRepository, McpLifecycleRepository,
    p8RepositoriesFor, SERVER_STATUSES, RISKS, TRANSPORTS, SCOPES
};
