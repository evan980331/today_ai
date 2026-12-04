/**
 * P6 PDF parser — dependency-free text extraction.
 *
 * Scope, stated honestly:
 * - supports standard PDFs whose page content is text drawn with Tj/TJ operators,
 *   including FlateDecode-compressed content streams (the common case).
 * - does NOT perform OCR, so image-only/scanned PDFs fail with
 *   KNOWLEDGE_PARSE_UNSUPPORTED instead of returning garbage.
 * - encrypted PDFs are rejected; font CMaps/embedded encodings beyond Latin-1
 *   may yield partial text. A richer extractor can be registered later through
 *   the parser registry without touching the ingestion pipeline.
 *
 * No new dependency is added and no external process is spawned.
 */

const zlib = require('zlib');

const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 2_000_000;

function parseError(code, message) {
    return Object.assign(new Error(message), { status: 400, code });
}

function unescapePdfString(value) {
    let out = '';
    for (let i = 0; i < value.length; i += 1) {
        const ch = value[i];
        if (ch !== '\\') { out += ch; continue; }
        const next = value[i + 1];
        if (next === undefined) break;
        i += 1;
        switch (next) {
            case 'n': out += '\n'; break;
            case 'r': out += '\r'; break;
            case 't': out += '\t'; break;
            case 'b': out += '\b'; break;
            case 'f': out += '\f'; break;
            case '(': out += '('; break;
            case ')': out += ')'; break;
            case '\\': out += '\\'; break;
            case '\n': break;
            case '\r': if (value[i + 1] === '\n') i += 1; break;
            default:
                if (/[0-7]/.test(next)) {
                    let octal = next;
                    while (octal.length < 3 && /[0-7]/.test(value[i + 1] || '')) {
                        octal += value[i + 1];
                        i += 1;
                    }
                    out += String.fromCharCode(parseInt(octal, 8));
                } else {
                    out += next;
                }
        }
    }
    return out;
}

function decodeHexString(hex) {
    const clean = String(hex).replace(/[^0-9A-Fa-f]/g, '');
    let out = '';
    for (let i = 0; i + 1 < clean.length; i += 2) {
        out += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16));
    }
    return out;
}

function decodeLiteral(literal) {
    const inner = literal.slice(1, -1);
    // PDFDocEncoding is close enough to Latin-1 for the extractable subset.
    return unescapePdfString(inner);
}

/** Turn one content stream into plain text using text-show operators. */
function extractFromContentStream(content) {
    const parts = [];
    const token = /(\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>)\s*(Tj|TJ|'|")|\[((?:\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>|[^\]])*)\]\s*TJ|(T\*|Td|TD|ET)/g;
    let match;
    while ((match = token.exec(content)) !== null) {
        if (match[0].startsWith('[')) {
            const array = match[3] || '';
            const item = /\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>|-?\d+(?:\.\d+)?/g;
            let piece;
            while ((piece = item.exec(array)) !== null) {
                const value = piece[0];
                if (value.startsWith('(')) parts.push(decodeLiteral(value));
                else if (value.startsWith('<')) parts.push(decodeHexString(value));
                else if (Number(value) < -120) parts.push(' ');
            }
            continue;
        }
        if (match[5]) { parts.push('\n'); continue; }
        const literal = match[1];
        if (!literal) continue;
        parts.push(literal.startsWith('(') ? decodeLiteral(literal) : decodeHexString(literal));
        if (match[2] === "'" || match[2] === '"') parts.push('\n');
    }
    return parts.join('');
}

function streamBuffers(raw) {
    const out = [];
    const re = /stream\r?\n/g;
    let match;
    while ((match = re.exec(raw)) !== null) {
        const start = match.index + match[0].length;
        const end = raw.indexOf('endstream', start);
        if (end === -1) break;
        let data = Buffer.from(raw.slice(start, end), 'latin1');
        if (data.length >= 2 && data[data.length - 2] === 0x0d && data[data.length - 1] === 0x0a) {
            data = data.subarray(0, data.length - 2);
        } else if (data.length >= 1 && (data[data.length - 1] === 0x0a || data[data.length - 1] === 0x0d)) {
            data = data.subarray(0, data.length - 1);
        }
        try {
            out.push(zlib.inflateSync(data));
        } catch {
            out.push(data);
        }
        re.lastIndex = end;
    }
    return out;
}

class PdfParser {
    constructor() {
        this.name = 'pdf';
    }

    supports(docType) {
        return docType === 'pdf';
    }

    parse({ buffer, name = '' } = {}) {
        if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
            throw parseError('KNOWLEDGE_PARSE_INVALID', 'PDF content is empty');
        }
        if (buffer.length > MAX_PDF_BYTES) {
            throw parseError('KNOWLEDGE_PARSE_TOO_LARGE', `PDF exceeds ${MAX_PDF_BYTES} bytes`);
        }
        const header = buffer.subarray(0, 8).toString('latin1');
        if (!header.startsWith('%PDF-')) {
            throw parseError('KNOWLEDGE_PARSE_INVALID', 'not a PDF document');
        }
        const raw = buffer.toString('latin1');
        if (/\/Encrypt\b/.test(raw)) {
            throw parseError('KNOWLEDGE_PARSE_UNSUPPORTED', 'encrypted PDF is not supported');
        }
        const texts = [];
        for (const stream of streamBuffers(raw)) {
            const content = stream.toString('latin1');
            if (!/\b(BT|Tj|TJ)\b/.test(content)) continue;
            const text = extractFromContentStream(content);
            if (text.trim()) texts.push(text);
        }
        const joined = texts.join('\n\n')
            .replace(/\r\n?/g, '\n')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        if (!joined) {
            throw parseError('KNOWLEDGE_PARSE_UNSUPPORTED',
                'PDF has no extractable text layer (scanned/image-only PDFs need OCR)');
        }
        if (joined.length > MAX_EXTRACTED_CHARS) {
            throw parseError('KNOWLEDGE_PARSE_TOO_LARGE',
                `extracted PDF text exceeds ${MAX_EXTRACTED_CHARS} characters`);
        }
        return {
            text: joined,
            title: name ? name.replace(/\.[^.]+$/, '') : '',
            metadata: { pages: (raw.match(/\/Type\s*\/Page\b/g) || []).length || null }
        };
    }
}

module.exports = { PdfParser, extractFromContentStream, streamBuffers, MAX_PDF_BYTES };
