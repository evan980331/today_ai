/**
 * P6 plain-text parser: Markdown, TXT, JSON, source code and HTML.
 *
 * Bytes are decoded here (BOM-aware UTF-8/UTF-16, strict UTF-8 validation) and
 * binary content is rejected before any parser sees it. A parser returns
 * extracted plain text plus metadata; it never executes or evaluates content
 * (JSON is parsed as data only, HTML is stripped, never rendered).
 */

const MAX_TEXT_CHARS = 2_000_000;

function parseError(code, message) {
    return Object.assign(new Error(message), { status: 400, code });
}

function isProbablyBinary(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
    const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
    for (const byte of sample) {
        if (byte === 0) return true;
    }
    let control = 0;
    for (const byte of sample) {
        if (byte < 9 || (byte > 13 && byte < 32)) control += 1;
    }
    return control / sample.length > 0.3;
}

function decodeTextBuffer(buffer) {
    if (!Buffer.isBuffer(buffer)) throw parseError('KNOWLEDGE_PARSE_INVALID', 'content must be a Buffer');
    if (isProbablyBinary(buffer)) {
        throw parseError('KNOWLEDGE_PARSE_BINARY', 'binary content cannot be parsed as text');
    }
    if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
        return buffer.subarray(2).toString('utf16le');
    }
    if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
        const swapped = Buffer.from(buffer.subarray(2));
        swapped.swap16();
        return swapped.toString('utf16le');
    }
    const text = buffer.toString('utf8');
    if (text.includes('\u0000')) {
        throw parseError('KNOWLEDGE_PARSE_BINARY', 'binary content cannot be parsed as text');
    }
    // A high replacement-character ratio means the bytes are not UTF-8 text.
    const replacements = (text.match(/\ufffd/g) || []).length;
    if (text.length > 0 && replacements / text.length > 0.02) {
        throw parseError('KNOWLEDGE_PARSE_ENCODING', 'unsupported text encoding (expected UTF-8)');
    }
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function stripHtml(html) {
    return String(html)
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<\/(p|div|section|article|li|h[1-6]|tr|br)>/gi, '\n')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

class TextParser {
    constructor() {
        this.name = 'text';
    }

    supports(docType) {
        return ['markdown', 'text', 'json', 'code', 'html'].includes(docType);
    }

    parse({ buffer, docType = 'text', name = '' } = {}) {
        let text = decodeTextBuffer(buffer);
        const metadata = {};
        if (docType === 'json') {
            try {
                const value = JSON.parse(text);
                text = JSON.stringify(value, null, 2);
                metadata.jsonRoot = Array.isArray(value) ? 'array' : typeof value;
            } catch {
                throw parseError('KNOWLEDGE_PARSE_INVALID', 'invalid JSON document');
            }
        } else if (docType === 'html') {
            const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text);
            if (titleMatch) metadata.htmlTitle = stripHtml(titleMatch[1]).slice(0, 300);
            text = stripHtml(text);
        }
        if (text.length > MAX_TEXT_CHARS) {
            throw parseError('KNOWLEDGE_PARSE_TOO_LARGE',
                `document text exceeds ${MAX_TEXT_CHARS} characters`);
        }
        if (!text.trim()) throw parseError('KNOWLEDGE_PARSE_EMPTY', 'document has no extractable text');
        return { text, title: name ? name.replace(/\.[^.]+$/, '') : '', metadata };
    }
}

module.exports = { TextParser, decodeTextBuffer, isProbablyBinary, stripHtml, MAX_TEXT_CHARS };
