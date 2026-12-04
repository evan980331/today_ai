const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { makeTempDb } = require('./helpers/p15TestDb');
const { repositoriesFor } = require('../src/db/sqliteUnitOfWork');
const { SecretStore } = require('../src/services/mcp/secretStore');
const { VoiceService } = require('../src/services/voice/voiceService');
const { FakeProvider } = require('../src/services/voice/fakeProvider');
const { RepoBootstrapService } = require('../src/services/repo/bootstrapService');
const { ProjectConfigService } = require('../src/services/repo/projectConfigService');
const { checkCompatibility } = require('../src/services/extensions/compatibility');
const { PackageVerifier, verifyEd25519 } = require('../src/services/extensions/packageVerifier');

const OWNER = 'owner_p9_voice';
const OTHER = 'owner_p9_voice_other';

function tempRoot(label) {
    return fs.mkdtempSync(path.join(os.tmpdir(), `todayai-${label}-`));
}
function fakeWorkspaces(root, ownerId = OWNER) {
    return {
        async getById(id) {
            if (id !== 'ws_p9_fixture') throw Object.assign(new Error('workspace not found'), { status: 404 });
            return { workspaceId: id, ownerId, rootPath: root };
        }
    };
}

test.describe('P9.5 voice gateway', () => {
    let ctx;
    let dir;
    let voice;
    test.beforeEach(() => {
        ctx = makeTempDb('p9-voice');
        dir = tempRoot('p9-voice-key');
        const secretStore = new SecretStore({ keyFile: path.join(dir, 'secrets.key') });
        voice = new VoiceService({ db: ctx.db, secretStore, providers: null, maxBytes: 1024 });
    });
    test.afterEach(() => {
        ctx.cleanup();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test('1. fake STT returns a transcript and never stores it by default', async () => {
        voice.setConfig(OWNER, { provider: 'fake', model: 'fake-model', mode: 'dictate' });
        const out = await voice.transcribe({ ownerId: OWNER, audio: Buffer.from('fake audio'), mimeType: 'audio/webm', source: 'test' });
        assert.strictEqual(out.transcript, 'fake transcript');
        assert.strictEqual(out.stored, false);
        const sessions = voice.sessions(OWNER);
        assert.strictEqual(sessions.length, 1);
        assert.strictEqual(sessions[0].transcript, null);
        assert.strictEqual(sessions[0].status, 'completed');
    });

    test('2. audio limits and unknown providers are rejected', async () => {
        voice.setConfig(OWNER, { provider: 'fake', model: 'fake-model' });
        await assert.rejects(
            voice.transcribe({ ownerId: OWNER, audio: Buffer.alloc(2048) }),
            (err) => err.code === 'VOICE_AUDIO_TOO_LARGE' && err.status === 413
        );
        assert.throws(
            () => voice.setConfig(OWNER, { provider: 'whisper-local' }),
            (err) => err.code === 'VOICE_PROVIDER_NOT_FOUND'
        );
    });

    test('3. Typeless credentials are encrypted at rest and never returned', () => {
        const saved = voice.setCredential(OWNER, { apiKey: 'tls_sk_test1234567890' });
        assert.strictEqual(saved.configured, true);
        assert.ok(saved.fingerprint);
        const row = ctx.db.prepare('SELECT encrypted_value, fingerprint FROM voice_credentials').get();
        assert.ok(!row.encrypted_value.includes('tls_sk_test1234567890'));
        assert.ok(row.encrypted_value.startsWith('v1'));
        const status = voice.status(OWNER);
        assert.strictEqual(status.typeless.configured, true);
        assert.ok(!JSON.stringify(status).includes('tls_sk_test1234567890'));
        assert.throws(() => voice.setCredential(OWNER, { apiKey: 'not-a-key' }), (err) => err.code === 'VOICE_CREDENTIAL_INVALID');
    });

    test('4. owner isolation applies to credentials and sessions', async () => {
        voice.setCredential(OWNER, { apiKey: 'tls_sk_owneronly1234' });
        assert.strictEqual(voice.status(OTHER).typeless.configured, false);
        voice.setConfig(OWNER, { provider: 'fake', model: 'fake-model' });
        await voice.transcribe({ ownerId: OWNER, audio: Buffer.from('a') });
        assert.strictEqual(voice.sessions(OTHER).length, 0);
    });

    test('5. provider registry supports deterministic failure injection', async () => {
        const providers = new (require('../src/services/voice/providerRegistry').VoiceProviderRegistry)({
            providers: [new FakeProvider({ failCode: 'STT_UPSTREAM' })]
        });
        const failing = new VoiceService({ db: ctx.db, secretStore: new SecretStore({ keyFile: path.join(dir, 'secrets.key') }), providers });
        failing.setConfig(OWNER, { provider: 'fake', model: 'fake-model' });
        await assert.rejects(
            failing.transcribe({ ownerId: OWNER, audio: Buffer.from('a') }),
            (err) => err.code === 'STT_UPSTREAM'
        );
        const sessions = failing.sessions(OWNER);
        assert.strictEqual(sessions[0].status, 'failed');
        assert.strictEqual(sessions[0].error_code || sessions[0].errorCode, 'STT_UPSTREAM');
    });
});

test.describe('P9.6 repository bootstrap and configuration', () => {
    let ctx;
    let root;
    let service;
    test.beforeEach(() => {
        ctx = makeTempDb('p9-repo');
        root = tempRoot('p9-repo-ws');
        const repos = repositoriesFor(ctx.db);
        const project = repos.projects.ensure({ projectId: 'proj_p9_repo_0001', name: 'P9 repo' });
        repos.workspaces.ensure({ workspaceId: 'ws_p9_fixture', projectId: project.projectId, name: 'P9 repo ws', rootPath: root, ownerId: OWNER });
        service = new RepoBootstrapService({ db: ctx.db, workspaces: fakeWorkspaces(root) });
    });
    test.afterEach(() => {
        ctx.cleanup();
        fs.rmSync(root, { recursive: true, force: true });
    });

    test('1. plan requires the exact hash, writes only inside the workspace', async () => {
        const plan = await service.plan({ ownerId: OWNER, workspaceId: 'ws_p9_fixture', templateId: 'agent-ready', variables: { projectName: 'Comet' } });
        assert.ok(plan.files.length >= 3);
        assert.strictEqual(plan.conflicts.length, 0);
        assert.ok(/^[0-9a-f]{64}$/.test(plan.planHash));
        await assert.rejects(
            service.apply({ ownerId: OWNER, bootstrapId: plan.bootstrapId, approvalHash: '0'.repeat(64) }),
            (err) => err.code === 'REPO_APPROVAL_HASH_MISMATCH'
        );
        const applied = await service.apply({ ownerId: OWNER, bootstrapId: plan.bootstrapId, approvalHash: plan.planHash });
        assert.strictEqual(applied.status, 'applied');
        assert.ok(fs.existsSync(path.join(root, 'AGENTS.md')));
        assert.ok(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8').includes('Comet'));
    });

    test('2. existing files are conflicts and are never overwritten', async () => {
        fs.writeFileSync(path.join(root, 'AGENTS.md'), 'user content');
        const plan = await service.plan({ ownerId: OWNER, workspaceId: 'ws_p9_fixture', templateId: 'agent-ready', variables: { projectName: 'Comet' } });
        assert.deepStrictEqual(plan.conflicts, ['AGENTS.md']);
        assert.strictEqual(plan.canApply, false);
        await assert.rejects(
            service.apply({ ownerId: OWNER, bootstrapId: plan.bootstrapId, approvalHash: plan.planHash }),
            (err) => err.code === 'REPO_FILE_EXISTS'
        );
        assert.strictEqual(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), 'user content');
    });

    test('3. rollback deletes only unmodified files created by this plan', async () => {
        const plan = await service.plan({ ownerId: OWNER, workspaceId: 'ws_p9_fixture', templateId: 'node-service', variables: { projectName: 'Comet' } });
        await service.apply({ ownerId: OWNER, bootstrapId: plan.bootstrapId, approvalHash: plan.planHash });
        fs.writeFileSync(path.join(root, 'src', 'service.js'), '// user changed this');
        const out = await service.rollback({ ownerId: OWNER, bootstrapId: plan.bootstrapId });
        assert.ok(out.skipped.includes('src/service.js'));
        assert.ok(out.removed.includes('test/service.test.js'));
        assert.ok(fs.existsSync(path.join(root, 'src', 'service.js')));
        assert.ok(!fs.existsSync(path.join(root, 'test', 'service.test.js')));
    });

    test('4. plans expire and are owner scoped', async () => {
        const expiring = new RepoBootstrapService({ db: ctx.db, workspaces: fakeWorkspaces(root), ttlMs: 1 });
        const plan = await expiring.plan({ ownerId: OWNER, workspaceId: 'ws_p9_fixture', templateId: 'agent-ready' });
        await new Promise((resolve) => setTimeout(resolve, 10));
        await assert.rejects(
            expiring.apply({ ownerId: OWNER, bootstrapId: plan.bootstrapId, approvalHash: plan.planHash }),
            (err) => err.code === 'REPO_BOOTSTRAP_EXPIRED'
        );
        const other = await expiring.plan({ ownerId: OTHER, workspaceId: 'ws_p9_fixture', templateId: 'agent-ready' });
        await assert.rejects(
            expiring.apply({ ownerId: OWNER, bootstrapId: other.bootstrapId, approvalHash: other.planHash }),
            (err) => err.code === 'REPO_BOOTSTRAP_NOT_FOUND'
        );
    });

    test('5. configuration layers are bounded, versioned and reject secrets', async () => {
        const config = new ProjectConfigService({ db: ctx.db, workspaces: fakeWorkspaces(root) });
        fs.mkdirSync(path.join(root, '.comet'), { recursive: true });
        fs.writeFileSync(path.join(root, '.comet', 'config.json'), JSON.stringify({ version: 1, project: { name: 'FromFile' } }));
        let effective = await config.effective({ ownerId: OWNER, workspaceId: 'ws_p9_fixture' });
        assert.strictEqual(effective.config.project.name, 'FromFile');
        assert.strictEqual(effective.layers.file.source, '.comet/config.json');
        const saved = await config.save({ ownerId: OWNER, workspaceId: 'ws_p9_fixture', config: { version: 1, voice: { mode: 'task' } } });
        assert.strictEqual(saved.version, 1);
        const versioned = await config.save({ ownerId: OWNER, workspaceId: 'ws_p9_fixture', config: { version: 1, voice: { mode: 'dictate' } } });
        assert.strictEqual(versioned.version, 2);
        await config.activate(OWNER, 'ws_p9_fixture', 1);
        effective = await config.effective({ ownerId: OWNER, workspaceId: 'ws_p9_fixture' });
        assert.strictEqual(effective.config.voice.mode, 'task');
        await assert.rejects(
            config.save({ ownerId: OWNER, workspaceId: 'ws_p9_fixture', config: { version: 1, apiKey: 'nope' } }),
            (err) => err.code === 'CONFIG_SECRET_REJECTED'
        );
    });
});

test.describe('P9.6 extension compatibility and package verification', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p9-ext'); });
    test.afterEach(() => ctx.cleanup());

    test('1. compatibility matrix is explicit about unsupported versions', () => {
        assert.strictEqual(checkCompatibility({ version: '0.7.0' }).status, 'current');
        assert.strictEqual(checkCompatibility({ version: '0.6.3' }).status, 'deprecated');
        assert.strictEqual(checkCompatibility({ version: '0.5.9' }).compatible, false);
        assert.strictEqual(checkCompatibility({ version: '1.0.0' }).compatible, false);
        assert.strictEqual(checkCompatibility({ version: '0.7.0', coreApi: '2.0' }).reason, 'CORE_API_MISMATCH');
        assert.strictEqual(checkCompatibility({ version: 'nope' }).reason, 'EXTENSION_VERSION_INVALID');
    });

    test('2. unsigned is never reported as verified', () => {
        const verifier = new PackageVerifier({ db: ctx.db });
        const digest = 'a'.repeat(64);
        const out = verifier.verify({ publisher: 'acme', name: 'comet-tools', version: '0.1.0', digest });
        assert.strictEqual(out.status, 'unsigned');
        assert.strictEqual(out.trusted, false);
        assert.throws(
            () => verifier.verify({ publisher: 'acme', name: 'x', version: '1.0.0', digest: 'short' }),
            (err) => err.code === 'EXTENSION_DIGEST_INVALID'
        );
    });

    test('3. a valid detached Ed25519 signature verifies, tampering fails', () => {
        const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
        const pem = publicKey.export({ type: 'spki', format: 'pem' });
        const digest = crypto.createHash('sha256').update('package-bytes').digest('hex');
        const signature = crypto.sign(null, Buffer.from(digest, 'hex'), privateKey).toString('base64');
        assert.deepStrictEqual(verifyEd25519({ digest, signature, publicKey: pem }), { status: 'verified', reason: null });
        const verifier = new PackageVerifier({ db: ctx.db });
        const out = verifier.verify({ publisher: 'acme', name: 'comet-tools', version: '0.2.0', digest, signature, publicKey: pem });
        assert.strictEqual(out.status, 'verified');
        assert.strictEqual(out.trusted, true);
        const tampered = crypto.createHash('sha256').update('other-bytes').digest('hex');
        assert.strictEqual(verifyEd25519({ digest: tampered, signature, publicKey: pem }).status, 'invalid');
        assert.strictEqual(verifyEd25519({ digest, signature: 'AAAA', publicKey: 'bad' }).status, 'untrusted');
    });
});
