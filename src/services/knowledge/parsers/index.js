/**
 * P6 parser architecture.
 *
 * A parser is a small object:
 *   { name, supports(docType), parse({buffer, docType, name}) -> {text,title,metadata} }
 *
 * The registry owns format detection and lookup. Adding DOCX/EPUB later means
 * registering another parser; the ingestion pipeline does not change.
 */

const path = require('path');
const { TextParser } = require('./textParser');
const { PdfParser } = require('./pdfParser');

const CODE_EXTENSIONS = new Set([
    'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt',
    'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'swift', 'scala', 'sh', 'bash',
    'ps1', 'sql', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'xml', 'css', 'scss',
    'vue', 'svelte', 'dockerfile', 'gradle'
]);

const DOC_TYPE_BY_EXTENSION = {
    md: 'markdown', markdown: 'markdown', mdx: 'markdown',
    txt: 'text', text: 'text', log: 'text', csv: 'text', tsv: 'text',
    json: 'json', jsonl: 'json', ndjson: 'json',
    pdf: 'pdf',
    html: 'html', htm: 'html', xhtml: 'html'
};

const MIME_BY_DOC_TYPE = {
    markdown: 'text/markdown',
    text: 'text/plain',
    json: 'application/json',
    pdf: 'application/pdf',
    html: 'text/html',
    code: 'text/plain'
};

const SUPPORTED_EXTENSIONS = new Set([
    ...Object.keys(DOC_TYPE_BY_EXTENSION), ...CODE_EXTENSIONS
]);

function extensionOf(name) {
    const base = String(name || '').split(/[\\/]/).pop() || '';
    if (!base.includes('.')) return base.toLowerCase() === 'dockerfile' ? 'dockerfile' : '';
    return base.split('.').pop().toLowerCase();
}

function detectDocType(name, mimeType = null) {
    const ext = extensionOf(name);
    if (DOC_TYPE_BY_EXTENSION[ext]) return DOC_TYPE_BY_EXTENSION[ext];
    if (CODE_EXTENSIONS.has(ext)) return 'code';
    const mime = String(mimeType || '').toLowerCase();
    if (mime.includes('markdown')) return 'markdown';
    if (mime.includes('json')) return 'json';
    if (mime.includes('pdf')) return 'pdf';
    if (mime.includes('html')) return 'html';
    if (mime.startsWith('text/')) return 'text';
    return null;
}

function isSupportedDocument(name, mimeType = null) {
    if (detectDocType(name, mimeType)) return true;
    return SUPPORTED_EXTENSIONS.has(extensionOf(name));
}

class ParserRegistry {
    constructor(parsers = []) {
        this.parsers = [];
        for (const parser of parsers) this.register(parser);
    }

    register(parser) {
        if (!parser || typeof parser.parse !== 'function' || typeof parser.supports !== 'function') {
            throw new Error('parser must implement supports() and parse()');
        }
        this.parsers.push(parser);
        return this;
    }

    forDocType(docType) {
        const found = this.parsers.find((parser) => parser.supports(docType));
        if (!found) {
            throw Object.assign(new Error(`no parser registered for ${docType}`), {
                status: 400, code: 'KNOWLEDGE_PARSE_UNSUPPORTED'
            });
        }
        return found;
    }

    list() {
        return this.parsers.map((parser) => parser.name);
    }

    parse({ buffer, docType, name = '', mimeType = null }) {
        const type = docType || detectDocType(name, mimeType);
        if (!type) {
            throw Object.assign(new Error('unsupported document type'), {
                status: 400, code: 'KNOWLEDGE_UNSUPPORTED_TYPE'
            });
        }
        return { ...this.forDocType(type).parse({ buffer, docType: type, name, mimeType }), docType: type };
    }
}

function createDefaultParserRegistry() {
    return new ParserRegistry([new TextParser(), new PdfParser()]);
}

function defaultParserRegistry() {
    if (!defaultParserRegistry._instance) {
        defaultParserRegistry._instance = createDefaultParserRegistry();
    }
    return defaultParserRegistry._instance;
}

module.exports = {
    ParserRegistry,
    createDefaultParserRegistry,
    defaultParserRegistry,
    detectDocType,
    isSupportedDocument,
    extensionOf,
    MIME_BY_DOC_TYPE,
    SUPPORTED_EXTENSIONS,
    CODE_EXTENSIONS,
    TextParser,
    PdfParser,
    path
};
