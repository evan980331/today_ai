const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { makeTempDb } = require('./helpers/p15TestDb');
const { SecretStore } = require('../src/services/mcp/secretStore');
const { CredentialManager } = require('../src/services/mcp/credentialManager');
const { OAuthService } = require('../src/services/mcp/oauthService');
const { p8RepositoriesFor } = require('../src/db/p8Repositories');

const OWNER = 'owner_p8_creds';

function seedServer(db) {
    return p8RepositoriesFor(db).mcpServers.create({
        ownerId: OWNER, name: 'Cred Fixture', slug: 'cred-fixture', transport: 'stdio',
        scopeType: 'owner', scopeKey: 'owner', manifestHash: 'hash', config: { name: 'Cred Fixture' }
    });
}

test.describe('P8.3 credential store', () => {
    let ctx;
    let keyDir;
    let keyFile;
    let manager;
    let server;
    test.beforeEach(() => {
        ctx = makeTempDb('p8-creds');
        keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-key-'));
        keyFile = path.join(keyDir, 'key');
        manager = new CredentialManager({ db: ctx.db, secretStore: new SecretStore({ keyFile, env: {} }) });
        server = seedServer(ctx.db);
    });
    test.afterEach(() => {
        ctx.cleanup();
        try { fs.rmSync(keyDir, { recursive: true, force: true }); } catch { /* windows */ }
    });

    test('1. value is encrypted at rest and never returned by public views', () => {
        const secret = 'sk-test-credential-value-123456789';
        const view = manager.set({ serverId: server.serverId, ownerId: OWNER, key: 'API_KEY', value: secret });
        assert.strictEqual(view.key, 'API_KEY');
        assert.ok(!JSON.stringify(view).includes(secret));
        const raw = ctx.db.prepare('SELECT encrypted_value FROM mcp_credentials WHERE credential_id = ?').get(view.credentialId);
        assert.ok(raw.encrypted_value.startsWith('v1:'));
        assert.ok(!raw.encrypted_value.includes(secret));
        assert.deepStrictEqual(manager.resolveEnv(server.serverId, OWNER, { API_KEY: '${credential:API_KEY}' }), { API_KEY: secret });
    });

    test('2. rotate changes ciphertext and fingerprint, list remains masked', () => {
        const first = manager.set({ serverId: server.serverId, ownerId: OWNER, key: 'API_KEY', value: 'first-secret' });
        const second = manager.rotate(first.credentialId, OWNER, { value: 'second-secret' });
        assert.notStrictEqual(first.fingerprint, second.fingerprint);
        assert.deepStrictEqual(manager.list(server.serverId, OWNER).map((c) => c.key), ['API_KEY']);
        assert.ok(!JSON.stringify(manager.list(server.serverId, OWNER)).includes('second-secret'));
        assert.strictEqual(manager.resolveEnv(server.serverId, OWNER, { API_KEY: '${credential:API_KEY}' }).API_KEY, 'second-secret');
    });

    test('3. missing credential and invalid templates fail closed', () => {
        assert.throws(() => manager.resolveEnv(server.serverId, OWNER, { X: '${credential:MISSING}' }), (e) => e.code === 'MCP_CREDENTIALS_REQUIRED');
        assert.throws(() => manager.resolveEnv(server.serverId, OWNER, { X: 'literal' }), (e) => e.code === 'MCP_CREDENTIAL_TEMPLATE_INVALID');
        assert.deepStrictEqual(manager.missing(server.serverId, OWNER, [{ key: 'API_KEY', required: true }]), ['API_KEY']);
    });

    test('4. OAuth state is owner-bound and token bundle is encrypted', async () => {
        const tokenServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', (chunk) => { body += chunk; });
            req.on('end', () => {
                res.setHeader('content-type', 'application/json');
                res.end(JSON.stringify({ access_token: 'oauth-access-token', refresh_token: 'oauth-refresh-token', expires_in: 3600, token_type: 'Bearer' }));
            });
        });
        await new Promise((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
        const port = tokenServer.address().port;
        try {
        const oauth = new OAuthService({ redirectBase: 'http://127.0.0.1:3000', ttlMs: 60000 });
        const started = oauth.start({
            serverId: server.serverId, ownerId: OWNER,
            oauth: {
                authorizationUrl: `http://127.0.0.1:${port}/authorize`,
                tokenUrl: `http://127.0.0.1:${port}/token`,
                clientId: 'client', credentialKey: 'OAUTH'
            },
            credentialManager: manager
        });
        assert.ok(started.authorizationUrl.includes('code_challenge='));
        await assert.rejects(() => oauth.complete({ state: started.state, code: 'abc', ownerId: 'other', credentialManager: manager }), (e) => e.code === 'MCP_OAUTH_FORBIDDEN');
        const done = await oauth.complete({ state: started.state, code: 'abc', ownerId: OWNER, credentialManager: manager });
        assert.strictEqual(done.credentialKey, 'OAUTH');
        assert.strictEqual(manager.resolveEnv(server.serverId, OWNER, { OAUTH: '${credential:OAUTH}' }).OAUTH, 'oauth-access-token');
        const row = ctx.db.prepare('SELECT encrypted_value FROM mcp_credentials WHERE server_id = ? AND key = ?').get(server.serverId, 'OAUTH');
        assert.ok(!row.encrypted_value.includes('oauth-access-token'));
        } finally {
            await new Promise((resolve) => tokenServer.close(resolve));
        }
    });
});
