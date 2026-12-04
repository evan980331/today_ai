// Virtual documents for VS Code's native diff editor and artifact viewer.
//
// The extension never reads Core workspace files directly: every text comes
// from the owner-scoped HTTP API and is held in this process's memory only.
class DiffProvider {
    constructor(host) {
        this.host = host;
        this.contents = new Map();
        this.counter = 0;
        this.disposable = null;
    }

    register() {
        this.disposable = this.host.workspace.registerTextDocumentContentProvider('comet-diff', {
            provideTextDocumentContent: (uri) => this.contents.get(uri.path) || ''
        });
        return this.disposable;
    }

    dispose() {
        if (this.disposable) this.disposable.dispose();
        this.contents.clear();
    }

    _uri(extension, content) {
        this.counter += 1;
        const ext = extension ? `.${String(extension).replace(/[^a-z0-9]/gi, '')}` : '.txt';
        const path = `/comet-${this.counter}${ext}`;
        this.contents.set(path, content === null || content === undefined ? '' : String(content));
        return this.host.Uri.parse(`comet-diff:${path}`);
    }

    /** Open two in-memory documents in the native diff editor. */
    async open({ original = '', modified = '', title = 'Comet Diff', language = 'plaintext' }) {
        const ext = language === 'markdown' ? 'md' : language === 'javascript' ? 'js' : language === 'typescript' ? 'ts' : 'txt';
        const left = this._uri(ext, original);
        const right = this._uri(ext, modified);
        await this.host.commands.executeCommand('vscode.diff', left, right, title);
        return { left: left.toString(), right: right.toString() };
    }
}

class ArtifactProvider {
    constructor(host) {
        this.host = host;
        this.contents = new Map();
        this.counter = 0;
        this.disposable = null;
    }

    register() {
        this.disposable = this.host.workspace.registerTextDocumentContentProvider('comet-artifact', {
            provideTextDocumentContent: (uri) => this.contents.get(uri.path) || ''
        });
        return this.disposable;
    }

    dispose() {
        if (this.disposable) this.disposable.dispose();
        this.contents.clear();
    }

    async open({ name = 'artifact.txt', content = '' }) {
        this.counter += 1;
        const safeName = String(name).split('/').pop().replace(/[^A-Za-z0-9._-]/g, '_') || 'artifact.txt';
        const path = `/comet-${this.counter}-${safeName}`;
        this.contents.set(path, String(content));
        const uri = this.host.Uri.parse(`comet-artifact:${path}`);
        const doc = await this.host.workspace.openTextDocument(uri);
        await this.host.window.showTextDocument(doc, { preview: true });
        return uri.toString();
    }
}

module.exports = { DiffProvider, ArtifactProvider };
