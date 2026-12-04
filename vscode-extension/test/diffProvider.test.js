// Native diff / artifact virtual documents (no VS Code host).
const test = require('node:test');
const assert = require('node:assert');
const { DiffProvider, ArtifactProvider } = require('../src/diffProvider');

function fakeHost() {
    const commands = [];
    const docs = [];
    const host = {
        commands: { executeCommand: async (...args) => { commands.push(args); } },
        Uri: {
            parse: (value) => ({
                value,
                path: value.replace(/^comet-(diff|artifact):/, ''),
                toString: () => value
            })
        },
        workspace: {
            registerTextDocumentContentProvider: (scheme, provider) => {
                host.provider = provider;
                host.scheme = scheme;
                return { dispose() {} };
            },
            openTextDocument: async (uri) => ({ uri, getText: () => '' })
        },
        window: {
            showTextDocument: async (doc, options) => { docs.push({ doc, options }); }
        }
    };
    return { host, commands, docs };
}

test.describe('native diff providers', () => {
    test('1. diff opens two virtual documents in vscode.diff', async () => {
        const { host, commands } = fakeHost();
        const provider = new DiffProvider(host);
        provider.register();
        const out = await provider.open({ original: 'before\n', modified: 'after\n', title: 'README.md', language: 'markdown' });
        assert.strictEqual(commands.length, 1);
        assert.strictEqual(commands[0][0], 'vscode.diff');
        assert.strictEqual(commands[0][3], 'README.md');
        assert.match(out.left, /^comet-diff:/);
        const left = host.Uri.parse(out.left);
        const right = host.Uri.parse(out.right);
        assert.strictEqual(host.provider.provideTextDocumentContent(left), 'before\n');
        assert.strictEqual(host.provider.provideTextDocumentContent(right), 'after\n');
        assert.strictEqual(host.scheme, 'comet-diff');
    });

    test('2. artifact viewer opens a read-only virtual document', async () => {
        const { host, docs } = fakeHost();
        const provider = new ArtifactProvider(host);
        provider.register();
        const uri = await provider.open({ name: '.comet/artifacts/a.diff', content: '+x\n' });
        assert.match(uri, /^comet-artifact:/);
        assert.strictEqual(docs.length, 1);
        assert.strictEqual(docs[0].options.preview, true);
        assert.strictEqual(host.provider.provideTextDocumentContent(host.Uri.parse(uri)), '+x\n');
        assert.strictEqual(host.scheme, 'comet-artifact');
    });
});
