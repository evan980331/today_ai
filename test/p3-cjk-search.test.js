// P3.1: offline CJK retrieval (whole words, partial words, mixed, tags, isolation).
const test = require('node:test');
const assert = require('node:assert');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { ProjectMemoryService } = require('../src/services/memory/projectMemoryService');
const { cjkTokens, buildMatchExpression } = require('../src/db/memoryRepositories');

const OWNER = 'owner_cjk';
const PROJECT = 'proj_cjk';
const OTHER = 'proj_cjk_other';

function seed(db) {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'CJK project' });
        repos.projects.ensure({ projectId: OTHER, name: 'Other project' });
    }, { db });
}

test.describe('P3.1 CJK full-text retrieval', () => {
    let ctx;
    let mem;
    test.beforeEach(() => {
        ctx = makeTempDb('p3cjk');
        seed(ctx.db);
        mem = new ProjectMemoryService({ db: ctx.db });
    });
    test.afterEach(() => ctx.cleanup());

    function add(overrides = {}) {
        return mem.create(Object.assign({
            ownerId: OWNER,
            projectId: PROJECT,
            category: 'architecture',
            title: 'SQLite 是本機唯一寫入權威',
            content: '所有核心寫入都經過 SQLite WAL，Neon 只做非同步同步。',
            tags: ['架構', 'sqlite']
        }, overrides));
    }

    test('1. bigrams cover CJK runs and ignore the Latin gap', () => {
        assert.deepStrictEqual(cjkTokens('跨Session記憶隔離'), ['跨', '記憶', '憶隔', '隔離']);
        assert.ok(buildMatchExpression('記憶隔離'));
        assert.strictEqual(buildMatchExpression('權'), null);
    });

    test('2. a whole Chinese phrase is found', () => {
        add();
        const rows = mem.search(OWNER, { query: '唯一寫入權威', projectId: PROJECT });
        assert.strictEqual(rows.length, 1);
    });

    test('3. partial Chinese words are found through bigrams', () => {
        add();
        assert.strictEqual(mem.search(OWNER, { query: '寫入', projectId: PROJECT }).length, 1);
        assert.strictEqual(mem.search(OWNER, { query: '核心寫', projectId: PROJECT }).length, 1);
        assert.strictEqual(mem.search(OWNER, { query: '同步', projectId: PROJECT }).length, 1);
    });

    test('4. a single Chinese character falls back to substring search', () => {
        add();
        assert.strictEqual(mem.search(OWNER, { query: '權', projectId: PROJECT }).length, 1);
        assert.strictEqual(mem.search(OWNER, { query: '不存在字', projectId: PROJECT }).length, 0);
    });

    test('5. mixed Chinese + English query matches the same row', () => {
        add();
        assert.strictEqual(mem.search(OWNER, { query: 'SQLite 寫入', projectId: PROJECT }).length, 1);
        assert.strictEqual(mem.search(OWNER, { query: 'Neon 同步', projectId: PROJECT }).length, 1);
        assert.strictEqual(mem.search(OWNER, { query: 'Neon 寫入權威', projectId: PROJECT }).length, 1);
    });

    test('6. tags are searchable in Chinese and English', () => {
        add();
        assert.strictEqual(mem.search(OWNER, { query: '架構', projectId: PROJECT }).length, 1);
        assert.strictEqual(mem.search(OWNER, { query: 'sqlite', projectId: PROJECT }).length, 1);
    });

    test('7. another project (and another owner) cannot retrieve the row', () => {
        add();
        assert.strictEqual(mem.search(OWNER, { query: '寫入', projectId: OTHER }).length, 0);
        assert.strictEqual(mem.search('owner_other', { query: '寫入', projectId: PROJECT }).length, 0);
    });

    test('8. global memory is visible from a project, project memory is not', () => {
        const global = mem.create({
            ownerId: OWNER, level: 'global', category: 'preference',
            title: '偏好', content: '使用者偏好繁體中文回覆。'
        });
        add({ title: '僅限本專案', content: '這是專案內部的中文記憶。' });
        const hits = mem.search(OWNER, { query: '中文', projectId: PROJECT });
        assert.ok(hits.some(r => r.memoryId === global.memoryId));
        assert.strictEqual(mem.search(OWNER, { query: '僅限本專案', projectId: OTHER }).length, 0);
    });

    test('9. updates and deletes keep the CJK index consistent', () => {
        const row = add();
        mem.update(row.memoryId, OWNER, { expectedVersion: row.version, content: '內容改成談到記憶體回收。' });
        assert.strictEqual(mem.search(OWNER, { query: '記憶體', projectId: PROJECT }).length, 1);
        assert.strictEqual(mem.search(OWNER, { query: 'Neon 同步', projectId: PROJECT }).length, 0);
        mem.remove(row.memoryId, OWNER);
        assert.strictEqual(mem.search(OWNER, { query: '記憶體', projectId: PROJECT }).length, 0);
        assert.deepStrictEqual(mem.indexConsistency(), { entries: 0, indexed: 0, missing: 0, orphans: 0, ok: true });
    });
});
