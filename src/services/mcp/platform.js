/**
 * P8 platform composition root. One runtime/catalog per Core process.
 */
const { RegistryService } = require('./registryService');
const { CredentialManager } = require('./credentialManager');
const { InstallerService } = require('./installerService');
const { McpRuntime } = require('./mcpRuntime');
const { McpToolCatalog } = require('./toolCatalog');
const { PermissionManager } = require('./permissionManager');
const { HealthService } = require('./healthService');
const { LifecycleService } = require('./lifecycleService');
const { OAuthService } = require('./oauthService');

class McpPlatform {
    constructor({ db = null, workspaceService = null, secretStore = null, fetchImpl = null } = {}) {
        this.db = db;
        this.workspaceService = workspaceService;
        this.registry = new RegistryService({ db, workspaceService });
        this.credentials = new CredentialManager({ db, secretStore });
        this.runtime = new McpRuntime({ credentials: this.credentials });
        this.permissions = new PermissionManager({ db, workers: new (require('../worker/workerRegistry').WorkerRegistry)({ db }) });
        this.health = new HealthService({ db, runtime: this.runtime, credentials: this.credentials });
        this.catalog = new McpToolCatalog({ db, runtime: this.runtime, permissions: this.permissions });
        this.installer = new InstallerService({ db, workspaceService, registry: this.registry });
        this.lifecycle = new LifecycleService({
            db, registry: this.registry, credentials: this.credentials, runtime: this.runtime,
            catalog: this.catalog, health: this.health, workspaceService
        });
        this.oauth = new OAuthService({ fetchImpl });
    }

    recoverInterrupted() { return this.lifecycle.recoverInterrupted(); }
    shutdown() { return this.lifecycle.shutdown(); }
}

let singleton = null;

function defaultMcpPlatform() {
    if (!singleton) singleton = new McpPlatform();
    return singleton;
}

function setDefaultMcpPlatformForTests(platform) {
    singleton = platform || null;
}

module.exports = { McpPlatform, defaultMcpPlatform, setDefaultMcpPlatformForTests };
