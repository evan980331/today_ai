/**
 * P6 heading/offset-aware chunker.
 *
 * Input is the extracted plain text (never raw bytes). Output chunks carry the
 * exact character offsets in that text and the heading path they belong to, so
 * a citation can point at both the source location and the section.
 *
 * Deterministic: same text + options => same chunks. No tokenizer/model needed;
 * `tokenEstimate` uses the shared P3 estimator.
 */

const { estimateTokensDefault } = require('../memory/contextBudget');

const DEFAULT_MAX_CHARS = 1200;
const DEFAULT_OVERLAP_CHARS = 150;
const MAX_MAX_CHARS = 8000;
const MAX_CHUNKS_PER_DOCUMENT = 2000;

const ATX_HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;

function lineRanges(text) {
    const ranges = [];
    let start = 0;
    for (let i = 0; i < text.length; i += 1) {
        if (text[i] === '\n') {
            const end = i > start && text[i - 1] === '\r' ? i - 1 : i;
            ranges.push({ start, end: i, text: text.slice(start, end) });
            start = i + 1;
        }
    }
    if (start <= text.length) {
        const end = text.length;
        ranges.push({ start, end, text: text.slice(start, end).replace(/\r$/, '') });
    }
    return ranges;
}

/** Split into sections by ATX headings, tracking the heading stack. */
function splitSections(text) {
    const ranges = lineRanges(text);
    const sections = [];
    const stack = [];
    let current = null;
    for (const line of ranges) {
        const match = ATX_HEADING.exec(line.text);
        if (match) {
            const level = match[1].length;
            while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
            stack.push({ level, text: match[2].trim() });
            if (current) sections.push(current);
            current = {
                heading: stack.map((entry) => entry.text).join(' > '),
                start: line.start,
                end: line.end
            };
            continue;
        }
        if (!current) {
            current = { heading: '', start: line.start, end: line.end };
        }
        current.end = line.end;
    }
    if (current) sections.push(current);
    return sections.filter((section) => section.end > section.start);
}

function snapForward(text, index, min) {
    if (index <= min) return min;
    const next = text.indexOf('\n', index);
    return next === -1 || next <= min ? index : next + 1;
}

function boundaryBefore(text, start, end, minBoundary) {
    // Prefer a paragraph break, then a line break, then the hard limit.
    const paragraph = text.lastIndexOf('\n\n', end);
    if (paragraph > minBoundary && paragraph > start) return paragraph + 2;
    const newline = text.lastIndexOf('\n', end);
    if (newline > minBoundary && newline > start) return newline + 1;
    return end;
}

function chunkSection(text, section, { maxChars, overlapChars, ordinalStart, metadata = {} }) {
    const chunks = [];
    const length = section.end - section.start;
    if (length <= 0) return chunks;
    const body = text.slice(section.start, section.end);
    if (!body.trim()) return chunks;

    let cursor = section.start;
    let ordinal = ordinalStart;
    while (cursor < section.end) {
        const hardEnd = Math.min(cursor + maxChars, section.end);
        let end = hardEnd;
        if (hardEnd < section.end) {
            end = boundaryBefore(text, cursor, hardEnd, cursor + Math.floor(maxChars * 0.5));
        }
        const content = text.slice(cursor, end);
        if (content.trim()) {
            chunks.push({
                ordinal,
                heading: section.heading,
                content: content.trim(),
                startOffset: cursor,
                endOffset: end,
                tokenEstimate: estimateTokensDefault(content),
                metadata: { ...metadata }
            });
            ordinal += 1;
        }
        if (end >= section.end) break;
        let next = snapForward(text, end - overlapChars, cursor + 1);
        if (next <= cursor) next = cursor + 1;
        cursor = next;
        if (chunks.length >= MAX_CHUNKS_PER_DOCUMENT) break;
    }
    return chunks;
}

/**
 * @param {string} text extracted document text
 * @returns {Array<{ordinal,heading,content,startOffset,endOffset,tokenEstimate,metadata}>}
 */
function chunkDocument(text, { maxChars = DEFAULT_MAX_CHARS, overlapChars = DEFAULT_OVERLAP_CHARS, metadata = {} } = {}) {
    const source = String(text === null || text === undefined ? '' : text);
    if (!source.trim()) return [];
    const size = Math.min(Math.max(Number(maxChars) || DEFAULT_MAX_CHARS, 200), MAX_MAX_CHARS);
    const overlap = Math.min(Math.max(Number(overlapChars) || 0, 0), Math.floor(size / 3));
    const sections = splitSections(source);
    const chunks = [];
    let ordinal = 0;
    for (const section of sections) {
        for (const chunk of chunkSection(source, section, {
            maxChars: size, overlapChars: overlap, ordinalStart: ordinal, metadata
        })) {
            chunks.push(chunk);
            ordinal += 1;
            if (chunks.length >= MAX_CHUNKS_PER_DOCUMENT) return chunks;
        }
    }
    return chunks;
}

module.exports = {
    chunkDocument,
    splitSections,
    DEFAULT_MAX_CHARS,
    DEFAULT_OVERLAP_CHARS,
    MAX_CHUNKS_PER_DOCUMENT,
    MAX_MAX_CHARS
};
