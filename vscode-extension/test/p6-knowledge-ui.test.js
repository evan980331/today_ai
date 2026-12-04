// P6 — Knowledge Base sidebar: message validation, controller actions and the
// state the webview renders. Fake Core only; no network, no real workspace.
const test = require('node:test');
const assert = require('node:assert');
const { CometController } = require('../src/controller');
const { validateMessage } = require('../src/messages');

const WS = `ws_${'a'.repeat(16)}`;
const SOURCE = `kbs_${'1'.repeat(24)}`;
const DOCUMENT = `kbd_${'2'.repeat(24)}`;

function makeStore(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        get: (key, fallback) => (map.has(key) ? map.get(key) : fallback),
        update: async (key, value) => { map.set(key, value); },
        delete: async (key) => { map.delete(key); }
    };
}

function makeHost({ input = 'docs/guide.md', confirm = '移除' } = {}) {
    const config = {
        coreUrl: 'http://127.0.0.1:3000',
        taskLimit: 20,
        refreshIntervalSeconds: 0,
        autoBindRepository: false,
        fontSize: 'normal'
    };
    const calls = { warnings: [], inputs: [], errors: [] };
    const host = {
        workspace: {
            name: 'demo-repo',
            workspaceFolders: [{ uri: { fsPath: 'C:/work/demo' } }],
            getConfiguration: () => ({
                get: (key, fallback) => (key in config ? config[key] : fallback),
                update: async (key, value) => { config[key] = value; }
            })
        },
        window: {
            showWarningMessage: async (message) => { calls.warnings.push(message); return confirm; },
            showErrorMessage: (message) => { calls.errors.push(message); },
            showInformationMessage: () => {},
            showInputBox: async () => { calls.inputs.push(true); return input; },
            showQuickPick: async (items) => items[0],
            showTextDocument: async () => {}
        },
        commands: { executeCommand: async () => {} },
        ConfigurationTarget: { Global: 1 }
    };
    return { host, calls };
}

function makeClient() {
    const calls = [];
    const sources = [{
        sourceId: SOURCE, name: 'Guide', kind: 'file', sourcePath: 'docs/guide.md',
        status: 'ready', docType: 'markdown', byteSize: 120,
        index: { chunkCount: 3, lexicalStatus: 'ready', embeddingStatus: 'disabled' }
    }];
    return {
        calls,
        setCookie() {},
        setBaseUrl() {},
        async listKnowledgeSources(options) {
            calls.push(['listKnowledgeSources', options]);
            return { sources };
        },
        async knowledgeStatus() {
            calls.push(['knowledgeStatus']);
            return {
                sources: { total: 1, ready: 1, failed: 0 },
                chunks: 3,
                embeddings: 0,
                semanticSearch: false,
                embeddingProvider: { name: 'none', semantic: false, available: false }
            };
        },
        async searchKnowledge(body) {
            calls.push(['searchKnowledge', body]);
            return {
                mode: 'lexical',
                results: [{
                    chunkId: `kbc_${'3'.repeat(24)}`,
                    sourceId: SOURCE, documentId: DOCUMENT,
                    sourceName: 'Guide', sourcePath: 'docs/guide.md',
                    heading: 'Install', content: 'Run npm install', snippet: 'Run npm install',
                    score: 0.5, lexicalScore: 1, vectorScore: null,
                    citation: {
                        sourceId: SOURCE, sourceName: 'Guide', sourcePath: 'docs/guide.md',
                        documentId: DOCUMENT, documentTitle: 'Guide', documentVersion: 1,
                        chunkId: `kbc_${'3'.repeat(24)}`, ordinal: 0, heading: 'Install',
                        startOffset: 0, endOffset: 15
                    }
                }]
            };
        },
        async getKnowledgeSource(id) {
            calls.push(['getKnowledgeSource', id]);
            return { ...sources[0], document: { documentId: DOCUMENT, version: 1, charCount: 120 } };
        },
        async knowledgeChunks(documentId) {
            calls.push(['knowledgeChunks', documentId]);
            return { chunks: [{ ordinal: 0, heading: 'Install', content: 'Run npm install', startOffset: 0, endOffset: 21 }] };
        },
        async reindexKnowledgeSource(id) {
            calls.push(['reindexKnowledgeSource', id]);
            return { chunkCount: 3 };
        },
        async deleteKnowledgeSource(id) {
            calls.push(['deleteKnowledgeSource', id]);
            return { deleted: true };
        },
        async importKnowledgeFile(body) {
            calls.push(['importKnowledgeFile', body]);
            return { skipped: false, chunkCount: 4, source: { ...sources[0], name: 'guide.md' } };
        },
        async importKnowledgeText(body) {
            calls.push(['importKnowledgeText', body]);
            return { skipped: false, source: { ...sources[0], name: body.title } };
        }
    };
}

function makeController() {
    const { host, calls } = makeHost();
    const client = makeClient();
    const controller = new CometController({
        context: {
            secrets: makeStore(),
            workspaceState: makeStore(),
            globalState: makeStore()
        },
        host,
        clientFactory: () => client
    });
    controller.connected = true;
    controller.workspace = { workspaceId: WS, name: 'demo-repo' };
    controller.client = client;
    return { controller, client, hostCalls: calls };
}

// ---- validation -----------------------------------------------------------

test('knowledge messages are allowlisted and bounded', () => {
    assert.deepEqual(validateMessage({ type: 'knowledge/refresh' }), { type: 'knowledge/refresh' });
    assert.equal(validateMessage({ type: 'knowledge/search', query: '  deploy  ' }).query, 'deploy');
    assert.equal(validateMessage({ type: 'knowledge/search', query: '' }), null);
    assert.equal(validateMessage({ type: 'knowledge/search', query: 'x'.repeat(301) }), null);
    assert.equal(validateMessage({ type: 'knowledge/search', query: 'q', ownerId: 'x' }).ownerId, undefined);

    assert.equal(validateMessage({ type: 'knowledge/select', sourceId: SOURCE }).sourceId, SOURCE);
    assert.equal(validateMessage({ type: 'knowledge/select', sourceId: '../etc/passwd' }), null);
    assert.equal(validateMessage({ type: 'knowledge/reindex', sourceId: 'kbs_short' }), null);
    assert.equal(validateMessage({ type: 'knowledge/remove', sourceId: SOURCE }).sourceId, SOURCE);
    assert.equal(validateMessage({ type: 'knowledge/importPath', path: 'docs/a.md' }).path, 'docs/a.md');
    assert.equal(validateMessage({ type: 'knowledge/importPath', path: '' }), null);
    assert.equal(validateMessage({ type: 'knowledge/importPath', path: 'a\u0000b' }), null);
    assert.equal(validateMessage({ type: 'knowledge/addNote', title: 'T', content: 'C' }).content, 'C');
    assert.equal(validateMessage({ type: 'knowledge/addNote', title: '', content: 'C' }), null);
    assert.equal(validateMessage({ type: 'knowledge/addNote', title: 'T', content: '   ' }), null);
    assert.equal(validateMessage({ type: 'knowledge/addNote', title: 'T', content: 'x'.repeat(20001) }), null);
});

// ---- controller -----------------------------------------------------------

test('knowledge tab loads sources and exposes them to the webview state', async () => {
    const { controller, client } = makeController();
    await controller.refreshKnowledge();
    const state = controller.buildState();
    assert.equal(state.knowledge.sources.length, 1);
    assert.equal(state.knowledge.sources[0].sourceId, SOURCE);
    assert.equal(state.knowledge.status.chunks, 3);
    assert.ok(client.calls.some(([name]) => name === 'listKnowledgeSources'));
});

test('knowledge search, select, reindex and remove drive Core calls', async () => {
    const { controller, client, hostCalls } = makeController();
    await controller.handleMessage({ type: 'knowledge/search', query: 'install' });
    assert.equal(controller.buildState().knowledge.results.length, 1);
    assert.equal(controller.buildState().knowledge.query, 'install');

    await controller.handleMessage({ type: 'knowledge/select', sourceId: SOURCE });
    const detail = controller.buildState().knowledge.detail;
    assert.equal(detail.source.sourceId, SOURCE);
    assert.equal(detail.chunks.length, 1);
    assert.equal(detail.chunks[0].heading, 'Install');

    await controller.handleMessage({ type: 'knowledge/reindex', sourceId: SOURCE });
    assert.ok(client.calls.some(([name, id]) => name === 'reindexKnowledgeSource' && id === SOURCE));

    await controller.handleMessage({ type: 'knowledge/remove', sourceId: SOURCE });
    assert.ok(hostCalls.warnings.length >= 1);
    assert.ok(client.calls.some(([name, id]) => name === 'deleteKnowledgeSource' && id === SOURCE));
    assert.equal(controller.buildState().knowledge.selectedSourceId, null);
});

test('knowledge import prompts for a workspace relative path and reports result', async () => {
    const { controller, client, hostCalls } = makeController();
    await controller.handleMessage({ type: 'knowledge/importPath' });
    assert.equal(hostCalls.inputs.length, 1);
    const call = client.calls.find(([name]) => name === 'importKnowledgeFile');
    assert.deepEqual(call[1], { workspaceId: WS, path: 'docs/guide.md' });
    assert.match(controller.notice.text, /已匯入/);
});

test('knowledge note adds a source through the Core API', async () => {
    const { controller, client } = makeController();
    await controller.handleMessage({ type: 'knowledge/addNote', title: 'Runbook', content: '# Deploy' });
    const call = client.calls.find(([name]) => name === 'importKnowledgeText');
    assert.equal(call[1].title, 'Runbook');
    assert.equal(call[1].workspaceId, WS);
    assert.match(controller.notice.text, /已新增知識/);
});

test('knowledge import without a bound workspace is refused locally', async () => {
    const { controller, client } = makeController();
    controller.workspace = null;
    await controller.handleMessage({ type: 'knowledge/importPath' });
    assert.equal(client.calls.filter(([name]) => name === 'importKnowledgeFile').length, 0);
    assert.match(controller.notice.text, /請先綁定 Workspace/);
});
