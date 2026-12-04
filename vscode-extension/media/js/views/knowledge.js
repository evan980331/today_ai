import { h, button, card, empty, section } from '../dom.js';

// Knowledge Base panel. Everything here is server data rendered with
// textContent (no innerHTML), so a malicious document can never inject markup.
export function renderKnowledge(root, state, { send }) {
    const knowledge = state.knowledge || {};
    const sources = Array.isArray(knowledge.sources) ? knowledge.sources : [];
    const results = Array.isArray(knowledge.results) ? knowledge.results : [];
    const status = knowledge.status || {};
    const detail = knowledge.detail || null;
    const pending = !!knowledge.pending;

    const sourceCounts = status.sources || {};
    const embedding = status.embeddingProvider || {};

    root.append(section('Knowledge Base', [
        h('div', { className: 'knowledge-stats' }, [
            stat('來源', sourceCounts.total || sources.length),
            stat('可用', sourceCounts.ready || 0),
            stat('片段', status.chunks || 0),
            stat('索引', embedding.name === 'none' ? '全文' : (embedding.semantic ? '混合' : '全文+向量'))
        ]),
        h('div', { className: 'row' }, [
            button(pending ? '處理中…' : '匯入 Workspace 檔案', () => send({ type: 'knowledge/importPath' }), {
                kind: 'primary', small: true, disabled: pending
            }),
            button('重新整理', () => send({ type: 'knowledge/refresh' }), { small: true, disabled: pending })
        ]),
        h('div', { className: 'row' }, [
            h('input', {
                id: 'comet-knowledge-query',
                placeholder: '搜尋知識（全文／標題／章節）…',
                value: knowledge.query || '',
                onkeydown: (event) => {
                    if (event.key !== 'Enter') return;
                    const value = event.target.value.trim();
                    if (value) send({ type: 'knowledge/search', query: value });
                }
            }),
            button('搜尋', () => {
                const input = root.querySelector('#comet-knowledge-query');
                const value = input && input.value.trim();
                if (value) send({ type: 'knowledge/search', query: value });
            }, { kind: 'primary', small: true, disabled: pending })
        ]),
        status.semanticSearch === false && embedding.name !== 'none'
            ? h('div', { className: 'footer-hint', textContent: '目前使用離線向量 Provider（非語意模型）；全文搜尋仍為主檢索路徑。' })
            : null
    ]));

    if (knowledge.query) {
        root.append(section(`搜尋結果（${results.length}）`, results.length
            ? results.map((result) => card([
                h('div', { className: 'card-title' }, [
                    h('span', { textContent: result.citation.documentTitle || result.sourceName }),
                    h('span', { className: 'meta', textContent: `分數 ${result.score}` })
                ]),
                h('div', { className: 'sub', textContent: result.snippet || result.content.slice(0, 200) }),
                h('div', { className: 'citation', textContent: citationText(result.citation) }),
                result.heading ? h('div', { className: 'citation', textContent: `章節：${result.heading}` }) : null,
                h('div', { className: 'actions' }, [
                    button('查看來源', () => send({ type: 'knowledge/select', sourceId: result.sourceId }), { small: true })
                ])
            ]))
            : [empty('沒有符合的知識片段。先匯入文件或新增筆記。')]));
    }

    root.append(section('知識來源', sources.length
        ? sources.map((source) => card([
            h('div', { className: 'card-title' }, [
                h('span', { textContent: source.name }),
                h('span', {
                    className: `pill stage-${source.status === 'ready' ? 'completed' : source.status === 'failed' ? 'failed' : 'queued'}`,
                    textContent: statusLabel(source.status)
                })
            ]),
            h('div', { className: 'sub', textContent: source.sourcePath || (source.kind === 'note' ? '手動筆記' : source.sourceId) }),
            h('div', { className: 'sub', textContent: sourceLine(source) }),
            source.errorSummary ? h('div', { className: 'sub', textContent: source.errorSummary }) : null,
            h('div', { className: 'actions' }, [
                button('查看', () => send({ type: 'knowledge/select', sourceId: source.sourceId }), { small: true }),
                button('重新索引', () => send({ type: 'knowledge/reindex', sourceId: source.sourceId }), { small: true, disabled: pending }),
                button('移除', () => send({ type: 'knowledge/remove', sourceId: source.sourceId }), { small: true, disabled: pending })
            ])
        ]))
        : [empty('尚未匯入知識。選擇「匯入 Workspace 檔案」或新增一則筆記。')]));

    if (detail && detail.source) {
        root.append(section('來源內容', [
            card([
                h('div', { className: 'card-title' }, [
                    h('span', { textContent: detail.source.name }),
                    h('span', { className: 'meta', textContent: detail.source.docType || '' })
                ]),
                h('div', { className: 'citation', textContent: detail.source.sourcePath || detail.source.sourceId }),
                h('div', { className: 'sub', textContent: detail.source.document
                    ? `文件 v${detail.source.document.version} · ${detail.source.document.charCount} 字元 · ${detail.chunks.length} 片段`
                    : '尚未建立文件' })
            ]),
            ...(detail.chunks || []).slice(0, 20).map((chunk) => h('div', { className: 'knowledge-chunk' }, [
                h('div', { className: 'citation', textContent: `#${chunk.ordinal + 1}${chunk.heading ? ` · ${chunk.heading}` : ''} · 位移 ${chunk.startOffset}-${chunk.endOffset}` }),
                h('div', { textContent: chunk.content })
            ]))
        ]));
    }

    root.append(section('新增筆記', [
        h('label', { className: 'field' }, [
            h('span', { textContent: '標題' }),
            h('input', { id: 'comet-knowledge-title', placeholder: '例如：部署注意事項' })
        ]),
        h('label', { className: 'field' }, [
            h('span', { textContent: '內容（Markdown 或純文字）' }),
            h('textarea', { id: 'comet-knowledge-content', rows: '5', placeholder: '# 標題\n\n可被檢索的知識內容…' })
        ]),
        h('div', { className: 'row' }, [
            button('加入知識庫', () => {
                const title = root.querySelector('#comet-knowledge-title');
                const content = root.querySelector('#comet-knowledge-content');
                const titleValue = title && title.value.trim();
                const contentValue = content && content.value.trim();
                if (!titleValue || !contentValue) return;
                send({ type: 'knowledge/addNote', title: titleValue, content: contentValue });
            }, { kind: 'primary', small: true, disabled: pending })
        ]),
        h('div', { className: 'footer-hint', textContent: '文件內容一律視為不可信資料，只作為 Worker 的參考知識，不會成為系統指令。' })
    ]));
}

function stat(label, value) {
    return h('div', { className: 'knowledge-stat' }, [
        h('span', { className: 'knowledge-stat-value', textContent: String(value) }),
        h('span', { className: 'knowledge-stat-label', textContent: label })
    ]);
}

function statusLabel(status) {
    return {
        ready: '已索引', failed: '失敗', indexing: '索引中', pending: '待索引', deleted: '已刪除'
    }[status] || status || '未知';
}

function sourceLine(source) {
    const parts = [];
    if (source.index) {
        parts.push(`${source.index.chunkCount || 0} 片段`);
        if (source.index.embeddingStatus && source.index.embeddingStatus !== 'disabled') {
            parts.push(`向量 ${source.index.embeddingStatus}`);
        }
    }
    if (source.byteSize) parts.push(`${source.byteSize} bytes`);
    return parts.join(' · ') || source.sourceId;
}

function citationText(citation) {
    const bits = [];
    if (citation.sourcePath) bits.push(citation.sourcePath);
    bits.push(`document ${citation.documentId}`);
    bits.push(`chunk ${citation.chunkId}`);
    bits.push(`v${citation.documentVersion}`);
    return bits.join(' · ');
}
