// Sidebar webview shell: CSP, local resources and message routing.
const test = require('node:test');
const assert = require('node:assert');
const { SidebarProvider, buildShell } = require('../src/views/sidebar');

const TASK = `task_${'a'.repeat(24)}`;

function fakeWebview() {
    const listeners = [];
    const sent = [];
    const webview = {
        html: '',
        options: null,
        sent,
        cspSource: 'vscode-webview://test',
        asWebviewUri: (uri) => ({ toString: () => String(uri) }),
        onDidReceiveMessage: (fn) => { listeners.push(fn); return { dispose() {} }; },
        postMessage: (message) => { sent.push(message); },
        _listeners: listeners
    };
    return webview;
}

test.describe('sidebar webview shell', () => {
    test('1. shell has a nonce CSP, local stylesheet and module entry', () => {
        const html = buildShell({ cspSource: 'vscode-webview://abc', base: 'vscode-webview://abc/media', scriptNonce: 'NONCE123' });
        assert.match(html, /default-src 'none'/);
        assert.match(html, /script-src 'nonce-NONCE123' vscode-webview:\/\/abc/);
        assert.match(html, /style-src vscode-webview:\/\/abc/);
        assert.ok(html.includes('vscode-webview://abc/media/sidebar.css'));
        assert.ok(html.includes('vscode-webview://abc/media/js/app.js'));
        assert.ok(html.includes('type="module"'));
        assert.ok(!/https?:\/\//.test(html), 'no remote assets');
    });

    test('2. resolve limits resources to media and routes validated messages', async () => {
        const handled = [];
        const controller = {
            handleMessage: async (message) => { handled.push(message); },
            attachView: (view) => { controller.view = view; },
            refresh: async () => {},
            setNotice: () => {}
        };
        const host = {
            Uri: { joinPath: (uri, part) => `${uri}/${part}` },
            workspace: { registerTextDocumentContentProvider: () => ({ dispose() {} }) }
        };
        const provider = new SidebarProvider({ host, controller, extensionUri: 'file:///ext' });
        const webview = fakeWebview();
        const view = {
            webview,
            visible: true,
            onDidChangeVisibility: () => ({ dispose() {} })
        };
        provider.resolveWebviewView(view);
        assert.deepStrictEqual(webview.options.localResourceRoots, ['file:///ext/media']);
        assert.ok(webview.html.includes('file:///ext/media/js/app.js'));
        const listener = webview._listeners[0];
        await listener({ type: 'execute', taskId: TASK });
        assert.strictEqual(handled.length, 0, 'unknown message is ignored');
        await listener({ type: 'task/select', taskId: TASK });
        assert.strictEqual(handled.length, 1);
        assert.strictEqual(handled[0].taskId, TASK);
        provider.postState({ connection: { connected: true } });
        const sent = webview.sent[webview.sent.length - 1];
        assert.strictEqual(sent.type, 'state');
        assert.strictEqual(sent.state.connection.connected, true);
    });
});
