// Activity Bar sidebar webview: one modular shell, state pushed from the
// controller, strictly local assets and a nonce-based CSP.
const crypto = require('crypto');
const { validateMessage } = require('../messages');

function nonce() {
    return crypto.randomBytes(16).toString('base64url');
}

function buildShell({ cspSource, base, scriptNonce }) {
    return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; style-src ${cspSource} 'unsafe-inline'; font-src ${cspSource}; script-src 'nonce-${scriptNonce}' ${cspSource};">
<link rel="stylesheet" href="${base}/sidebar.css">
<title>Stella</title>
</head>
<body>
<div id="app" class="app"><div class="empty">正在載入 Stella…</div></div>
<script type="module" nonce="${scriptNonce}" src="${base}/js/app.js"></script>
</body>
</html>`;
}

class SidebarProvider {
    constructor({ host, controller, extensionUri }) {
        this.host = host;
        this.controller = controller;
        this.extensionUri = extensionUri;
        this.view = null;
    }

    resolveWebviewView(webviewView) {
        this.view = webviewView;
        const media = this.host.Uri.joinPath(this.extensionUri, 'media');
        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [media]
        };
        const base = webviewView.webview.asWebviewUri(media).toString().replace(/\/$/, '');
        webviewView.webview.html = buildShell({
            cspSource: webviewView.webview.cspSource,
            base,
            scriptNonce: nonce()
        });
        webviewView.webview.onDidReceiveMessage(async (raw) => {
            const message = validateMessage(raw);
            if (!message) return;
            try {
                await this.controller.handleMessage(message);
            } catch (error) {
                this.controller.setNotice(`操作失敗：${error.message}`, 'error');
            }
        });
        if (typeof webviewView.onDidChangeVisibility === 'function') {
            webviewView.onDidChangeVisibility(() => {
                if (webviewView.visible) this.controller.refresh({ silent: true }).catch(() => {});
            });
        }
        this.controller.attachView(this);
    }

    postState(state) {
        if (this.view && this.view.webview && typeof this.view.webview.postMessage === 'function') {
            this.view.webview.postMessage({ type: 'state', state });
        }
    }

    postMessage(message) {
        if (this.view && this.view.webview && typeof this.view.webview.postMessage === 'function') {
            this.view.webview.postMessage(message);
        }
    }
}

module.exports = { SidebarProvider, buildShell, nonce };
