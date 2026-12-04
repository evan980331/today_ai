// Project Comet — Stella VS Code extension entry point.
//
// Only a small palette surface remains: Open Stella, Connect, Set Core URL,
// Logout and Refresh. Daily work happens in the sidebar webview and talks to
// the formal Core HTTP API with the user's own session cookie.
const vscode = require('vscode');
const { CometController, SECRET_COOKIE } = require('./controller');
const { SidebarProvider } = require('./views/sidebar');
const { DiffProvider, ArtifactProvider } = require('./diffProvider');

function activate(context) {
    const controller = new CometController({ context, host: vscode });
    const sidebar = new SidebarProvider({ host: vscode, controller, extensionUri: context.extensionUri });
    const diff = new DiffProvider(vscode);
    const artifact = new ArtifactProvider(vscode);
    diff.register();
    artifact.register();
    controller.setProviders({ sidebar, diff, artifact });

    const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    statusBar.command = 'comet.open';
    statusBar.show();

    const renderStatus = (state) => {
        if (state.connection && state.connection.connected) {
            statusBar.text = `$(rocket) Stella: ${state.connection.username || 'connected'}`;
            statusBar.tooltip = '開啟 Project Comet Stella';
            statusBar.backgroundColor = undefined;
        } else {
            statusBar.text = '$(debug-disconnect) Stella: 未連線';
            statusBar.tooltip = '開啟 Stella 並登入 Project Comet Core';
            statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
        }
    };
    renderStatus(controller.buildState());
    const originalPush = controller.pushState.bind(controller);
    controller.pushState = () => {
        originalPush();
        renderStatus(controller.buildState());
    };

    const register = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
    register('comet.open', () => vscode.commands.executeCommand('comet.sidebar.focus'));
    register('comet.connect', () => controller.promptConnect());
    register('comet.setCoreUrl', () => controller.setCoreUrl());
    register('comet.logout', () => controller.logout());
    register('comet.refresh', () => controller.refresh({ silent: false }));
    register('comet.voice.dictate', async () => {
        await vscode.commands.executeCommand('comet.sidebar.focus');
        if (sidebar && typeof sidebar.postMessage === 'function') sidebar.postMessage({ type: 'voice/start' });
    });

    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider('comet.sidebar', sidebar, {
            webviewOptions: { retainContextWhenHidden: true }
        }),
        { dispose: () => controller.dispose() },
        { dispose: () => diff.dispose() },
        { dispose: () => artifact.dispose() },
        statusBar
    );

    controller.initialize().catch((error) => {
        controller.setNotice(`Stella 初始化失敗：${error.message}`, 'error');
    });
}

function deactivate() { /* resources are disposed through context subscriptions */ }

module.exports = { activate, deactivate, SECRET_COOKIE };
