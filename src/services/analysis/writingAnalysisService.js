/**
 * Deterministic writing-risk analysis (heuristic).
 *
 * This is an explainable signal, not proof of authorship and not a model claim.
 * The external ai_detector project is research-only; no Python/model is loaded.
 */
const MAX_TEXT = 50000;

const AI_PHRASES = [
    'it is important to note', 'in conclusion', 'furthermore', 'moreover',
    'delve into', 'a testament to', 'in the realm of', 'plays a crucial role',
    '值得注意的是', '綜上所述', '此外', '首先', '其次', '最後'
];

function sentencesOf(text) {
    return text.split(/[.!?。！？\n]+/).map((part) => part.trim()).filter(Boolean);
}

function analyzeWriting(text) {
    if (typeof text !== 'string' || !text.trim()) {
        throw Object.assign(new Error('text is required'), { code: 'ANALYSIS_TEXT_REQUIRED', status: 400 });
    }
    const input = text.slice(0, MAX_TEXT);
    const sentences = sentencesOf(input);
    const words = input.trim().split(/\s+/).filter(Boolean);
    const lengths = sentences.map((sentence) => sentence.length);
    const mean = lengths.length ? lengths.reduce((sum, n) => sum + n, 0) / lengths.length : 0;
    const variance = lengths.length
        ? lengths.reduce((sum, n) => sum + (n - mean) ** 2, 0) / lengths.length
        : 0;
    const stdev = Math.sqrt(variance);
    const lower = input.toLowerCase();
    const foundPhrases = AI_PHRASES.filter((phrase) => lower.includes(phrase));
    const listLines = input.split('\n').filter((line) => /^\s*[-*]|\d+\.\s/.test(line)).length;
    const longSentenceRatio = sentences.length
        ? sentences.filter((sentence) => sentence.length > 120).length / sentences.length
        : 0;
    const repeatedStarts = new Map();
    for (const sentence of sentences) {
        const start = sentence.split(/\s+/).slice(0, 2).join(' ').toLowerCase();
        if (start) repeatedStarts.set(start, (repeatedStarts.get(start) || 0) + 1);
    }
    const repeatRatio = sentences.length
        ? Math.max(0, ...Array.from(repeatedStarts.values())) / sentences.length
        : 0;

    const signals = [];
    let score = 0;
    if (foundPhrases.length) { score += Math.min(0.35, foundPhrases.length * 0.08); signals.push({ code: 'formulaic_phrases', count: foundPhrases.length, phrases: foundPhrases.slice(0, 8) }); }
    if (sentences.length >= 4 && stdev < 25) { score += 0.2; signals.push({ code: 'uniform_sentence_length', stdev: Number(stdev.toFixed(1)) }); }
    if (longSentenceRatio > 0.3) { score += 0.15; signals.push({ code: 'long_sentences', ratio: Number(longSentenceRatio.toFixed(2)) }); }
    if (listLines >= 3) { score += 0.1; signals.push({ code: 'list_heavy', lines: listLines }); }
    if (repeatRatio > 0.4 && sentences.length >= 4) { score += 0.15; signals.push({ code: 'repeated_sentence_starts', ratio: Number(repeatRatio.toFixed(2)) }); }
    if (words.length < 12) { score = Math.min(score, 0.2); signals.push({ code: 'short_text_low_confidence' }); }
    score = Math.max(0, Math.min(1, Number(score.toFixed(3))));

    return {
        score,
        band: score >= 0.7 ? 'high' : score >= 0.4 ? 'mixed' : 'low',
        signals,
        metrics: {
            characters: input.length,
            words: words.length,
            sentences: sentences.length,
            meanSentenceLength: Number(mean.toFixed(1)),
            sentenceLengthStdev: Number(stdev.toFixed(1))
        },
        confidence: words.length < 12 ? 'low' : sentences.length < 3 ? 'medium' : 'heuristic',
        disclaimer: 'This is an explainable heuristic signal, not proof of AI authorship. Review the text and context.'
    };
}

module.exports = { analyzeWriting, AI_PHRASES, MAX_TEXT };
