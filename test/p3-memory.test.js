// P3: project memory CRUD, lifecycle, conflicts, FTS, isolation, backup.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const Database = require('better-sqlite3');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { ProjectMemoryService } = require('../src/services/memory/projectMemoryService');
const { SqliteBackupService, CORE_TABLES } = require('../src/services/sqliteBackupService');

const OWNER = 'owner_p3_memory';
const PROJECT = 'proj_p3_memory';

function seedProject(db) {
    return withUnitOfWork((repos) => repos.projects.ensure({ projectId: PROJECT, name: 'P3 memory' }), { db });
}

test.describe('P3 project memory', () => {
    let ctx;
    let mem;
    test.beforeEach(() => {
        ctx = makeTempDb('p3m');
        seedProject(ctx.db);
        mem = new ProjectMemoryService({ db: ctx.db });
    });
    test.afterEach(() => ctx.cleanup());

    test('1. create defaults to candidate with provenance, tags and version 1', () => {
        const row = mem.create({
            ownerId: OWNER, projectId: PROJECT, category: 'architecture', title: 'SQLite is the write authority',
            content: 'All core writes go through SQLite WAL.', tags: ['sqlite', 'architecture'],
            source: { kind: 'task', taskId: 'task_x' }
        });
        assert.match(row.memoryId, /^mem_[0-9a-f]{24}$/);
        assert.strictEqual(row.status, 'candidate');
        assert.strictEqual(row.version, 1);
        assert.deepStrictEqual(row.tags, ['sqlite', 'architecture']);
        assert.strictEqual(row.source.kind, 'task');
        assert.strictEqual(row.level, 'project');
    });

    test('2. project/global/task scoping is enforced, never guessed', () => {
        assert.throws(() => mem.create({ ownerId: OWNER, level: 'project', title: 't', content: 'c' }), (e) => e.code === 'VALIDATION_ERROR');
        assert.throws(() => mem.create({ ownerId: OWNER, projectId: 'proj_missing', title: 't', content: 'c' }), (e) => e.code === 'NOT_FOUND');
        const global = mem.create({ ownerId: OWNER, level: 'global', title: 'global fact', content: 'applies everywhere' });
        assert.strictEqual(global.projectId, null);
        assert.throws(() => mem.create({ ownerId: OWNER, projectId: PROJECT, title: '', content: 'c' }), (e) => e.code === 'VALIDATION_ERROR');
        assert.throws(() => mem.create({ ownerId: OWNER, title: 'x', content: 'y', status: 'verified', confidence: 2 }), (e) => e.code === 'VALIDATION_ERROR');
    });

    test('3. updates use CAS and reject stale writers', () => {
        const row = mem.create({ ownerId: OWNER, projectId: PROJECT, title: 'CAS', content: 'v1' });
        const updated = mem.update(row.memoryId, OWNER, { expectedVersion: row.version, content: 'v2' });
        assert.strictEqual(updated.version, 2);
        assert.throws(() => mem.update(row.memoryId, OWNER, { expectedVersion: 1, content: 'v3' }), (e) => e.code === 'CONFLICT');
        assert.strictEqual(mem.get(row.memoryId, OWNER).content, 'v2');
    });

    test('4. lifecycle transitions are explicit and terminal-aware', () => {
        const row = mem.create({ ownerId: OWNER, projectId: PROJECT, title: 'lifecycle', content: 'x' });
        const verified = mem.setStatus(row.memoryId, OWNER, { status: 'verified', expectedVersion: row.version });
        assert.strictEqual(verified.status, 'verified');
        const contested = mem.setStatus(row.memoryId, OWNER, { status: 'contested', expectedVersion: verified.version });
        assert.strictEqual(contested.status, 'contested');
        const deprecated = mem.setStatus(row.memoryId, OWNER, { status: 'deprecated', expectedVersion: contested.version });
        assert.strictEqual(deprecated.status, 'deprecated');
        assert.throws(() => mem.setStatus(row.memoryId, OWNER, { status: 'verified', expectedVersion: deprecated.version }), (e) => e.code === 'CONFLICT');
    });

    test('5. contradictory entries are flagged contested with an open conflict', () => {
        const a = mem.create({ ownerId: OWNER, projectId: PROJECT, category: 'decision', title: 'Serialize with lock', content: 'Use a global mutex around every write.' });
        const b = mem.create({ ownerId: OWNER, projectId: PROJECT, category: 'decision', title: 'Serialize with lock', content: 'Use a global mutex around every write, and also every read.' });
        const conflicts = mem.detectConflicts(OWNER, { projectId: PROJECT });
        assert.strictEqual(conflicts.length, 1);
        assert.strictEqual(mem.get(a.memoryId, OWNER).status, 'contested');
        assert.strictEqual(mem.get(b.memoryId, OWNER).status, 'contested');
        assert.strictEqual(mem.listConflicts(OWNER, { projectId: PROJECT }).length, 1);
    });

    test('6. resolving a conflict deprecates the rejected entry', () => {
        const a = mem.create({ ownerId: OWNER, projectId: PROJECT, category: 'decision', title: 'X', content: 'A says yes' });
        const b = mem.create({ ownerId: OWNER, projectId: PROJECT, category: 'decision', title: 'X', content: 'A says no' });
        const [conflict] = mem.detectConflicts(OWNER, { projectId: PROJECT });
        const resolved = mem.resolveConflict(conflict.conflictId, OWNER, { resolution: 'keep_memory' });
        assert.strictEqual(resolved.status, 'resolved');
        const kept = mem.get(conflict.memoryId, OWNER);
        const rejected = mem.get(conflict.conflictingMemoryId, OWNER);
        assert.notStrictEqual(kept.memoryId, rejected.memoryId);
        assert.strictEqual(kept.status, 'contested');
        assert.strictEqual(rejected.status, 'deprecated');
        assert.ok([a.memoryId, b.memoryId].includes(kept.memoryId));
        assert.throws(() => mem.resolveConflict(conflict.conflictId, OWNER, { resolution: 'keep_memory' }), (e) => e.code === 'CONFLICT');
    });

    test('7. English FTS search ranks verified knowledge first', () => {
        mem.create({ ownerId: OWNER, projectId: PROJECT, title: 'Queue design', content: 'SQLite queue with leases and priority.', importance: 2 });
        const important = mem.create({ ownerId: OWNER, projectId: PROJECT, title: 'Queue invariants', content: 'Only one active SQLite queue row per task.', importance: 5 });
        mem.setStatus(important.memoryId, OWNER, { status: 'verified', expectedVersion: important.version });
        const results = mem.search(OWNER, { query: 'SQLite queue', projectId: PROJECT });
        assert.ok(results.length >= 2);
        assert.strictEqual(results[0].status, 'verified');
        assert.strictEqual(results[0].memoryId, important.memoryId);
    });

    test('8. Chinese and mixed queries find substrings', () => {
        mem.create({ ownerId: OWNER, projectId: PROJECT, title: '本機資料庫', content: 'SQLite WAL 是本機唯一寫入權威，不得雙寫 Neon。' });
        assert.strictEqual(mem.search(OWNER, { query: '唯一寫入', projectId: PROJECT }).length, 1);
        assert.strictEqual(mem.search(OWNER, { query: 'WAL', projectId: PROJECT }).length, 1);
        assert.strictEqual(mem.search(OWNER, { query: '不存在的字', projectId: PROJECT }).length, 0);
    });

    test('9. the FTS index is consistent and can be rebuilt', () => {
        mem.create({ ownerId: OWNER, projectId: PROJECT, title: 'Indexed', content: 'searchable content' });
        assert.strictEqual(mem.indexConsistency().ok, true);
        ctx.db.prepare('DELETE FROM memory_fts').run();
        const broken = mem.indexConsistency();
        assert.strictEqual(broken.ok, false);
        assert.strictEqual(broken.missing, 1);
        const rebuilt = mem.rebuildIndex();
        assert.strictEqual(rebuilt.ok, true);
        assert.strictEqual(mem.search(OWNER, { query: 'searchable', projectId: PROJECT }).length, 1);
    });

    test('10. delete removes the entry, its index row and its conflicts', () => {
        const a = mem.create({ ownerId: OWNER, projectId: PROJECT, category: 'fact', title: 'Dup', content: 'one' });
        mem.create({ ownerId: OWNER, projectId: PROJECT, category: 'fact', title: 'Dup', content: 'two' });
        assert.strictEqual(mem.detectConflicts(OWNER, { projectId: PROJECT }).length, 1);
        assert.deepStrictEqual(mem.remove(a.memoryId, OWNER), { memoryId: a.memoryId, deleted: true });
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM memory_entries WHERE memory_id = ?').get(a.memoryId).c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM memory_fts WHERE memory_id = ?').get(a.memoryId).c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM memory_conflicts').get().c, 0);
        assert.throws(() => mem.get(a.memoryId, OWNER), (e) => e.code === 'NOT_FOUND');
    });

    test('11. memory is owner-isolated', () => {
        const row = mem.create({ ownerId: OWNER, projectId: PROJECT, title: 'private', content: 'secret sauce' });
        assert.throws(() => mem.get(row.memoryId, 'other_owner'), (e) => e.code === 'NOT_FOUND');
        assert.throws(() => mem.remove(row.memoryId, 'other_owner'), (e) => e.code === 'NOT_FOUND');
        assert.strictEqual(mem.search('other_owner', { query: 'secret' }).length, 0);
    });

    test('12. retrieval respects status priority and the token budget', () => {
        const verified = mem.create({ ownerId: OWNER, projectId: PROJECT, title: 'Verified fact', content: 'short' });
        mem.setStatus(verified.memoryId, OWNER, { status: 'verified', expectedVersion: verified.version });
        for (let i = 0; i < 5; i++) {
            mem.create({ ownerId: OWNER, projectId: PROJECT, title: `Candidate ${i}`, content: 'x'.repeat(400) });
        }
        const out = mem.retrieve({ ownerId: OWNER, projectId: PROJECT, tokenBudget: 60 });
        assert.strictEqual(out.items[0].status, 'verified');
        assert.ok(out.tokens <= 60);
        assert.ok(out.items.length < 6);
    });

    test('13. memory works without DATABASE_URL and survives backup/restore', () => {
        delete process.env.DATABASE_URL;
        const row = mem.create({ ownerId: OWNER, projectId: PROJECT, title: 'Backup me', content: 'durable knowledge' });
        const svc = new SqliteBackupService({ dbPath: ctx.dbPath, backupDir: path.join(ctx.dir, 'backups'), retention: 3 });
        const backup = svc.createBackup({ label: 'p3' });
        assert.strictEqual(backup.ok, true);
        assert.ok(backup.tables.includes('memory_entries'));
        assert.ok(backup.tables.includes('memory_conflicts'));
        assert.deepStrictEqual(backup.tables.sort(), CORE_TABLES.slice().sort());
        assert.strictEqual(backup.migrationVersion, 14);

        const restoredPath = path.join(ctx.dir, 'restored.db');
        const target = new SqliteBackupService({ dbPath: restoredPath, backupDir: path.join(ctx.dir, 'backups'), retention: 3 });
        const restored = target.restoreBackup(backup.path);
        assert.strictEqual(restored.restored, true);
        const db = new Database(restoredPath, { readonly: true });
        try {
            assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM memory_entries WHERE memory_id = ?').get(row.memoryId).c, 1);
            assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM memory_fts WHERE memory_id = ?').get(row.memoryId).c, 1);
        } finally {
            db.close();
        }
    });
});
