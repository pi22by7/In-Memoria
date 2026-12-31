import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SQLiteDatabase } from '../storage/sqlite-db.js';
import { createConceptId, isLegacyConceptId } from '../storage/concept-id.js';
import { migrateLegacyDatabase } from '../services/legacy-migration.js';

const range = { start: 1, end: 3 };

function insert(dbPath: string, id: string, name: string, filePath: string, evolutionHistory = {}) {
  const db = new SQLiteDatabase(dbPath);
  db.insertSemanticConcept({
    id, conceptName: name, conceptType: 'function', confidenceScore: 0.8,
    relationships: {}, evolutionHistory, filePath, lineRange: range
  });
  db.close();
}

function read(dbPath: string) {
  const db = new SQLiteDatabase(dbPath);
  const concepts = db.getSemanticConcepts();
  db.close();
  return concepts;
}

describe('concept IDs', () => {
  it('are stable, and distinct for different concepts', () => {
    const concept = { name: 'a', type: 'function', filePath: './a.ts', lineRange: range };
    expect(createConceptId(concept)).toBe(createConceptId({ ...concept, filePath: 'a.ts' }));
    expect(createConceptId(concept)).not.toBe(createConceptId({ ...concept, name: 'b' }));
    expect(isLegacyConceptId(createConceptId(concept))).toBe(false);
    expect(isLegacyConceptId('concept_1798697286333')).toBe(true);
  });
});

describe('migrateLegacyDatabase', () => {
  const originalCwd = process.cwd();
  let root: string;
  let dbPath: string;
  let vectorFile: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'in-memoria-migrate-')));
    dbPath = join(root, 'in-memoria.db');
    mkdirSync(join(root, 'in-memoria-vectors.db'));
    vectorFile = join(root, 'in-memoria-vectors.db', 'data');
    writeFileSync(vectorFile, 'old vectors');
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(root, { recursive: true, force: true });
  });

  it('replaces legacy concepts, keeps history, and backs up both databases', async () => {
    const history = { changes: [{ changeType: 'modify' }] };
    insert(dbPath, 'concept_1798697286333', 'a', './a.ts', history);

    const result = await migrateLegacyDatabase(root, async path => {
      for (const name of ['a', 'b']) {
        const filePath = join(path, 'a.ts');
        insert(dbPath, createConceptId({ name, type: 'function', filePath, lineRange: range }), name, filePath);
      }
      return { success: true, insights: [] };
    });

    expect(result).toMatchObject({ status: 'migrated', conceptsBefore: 1, conceptsAfter: 2 });
    const concepts = read(dbPath);
    expect(concepts.map(c => c.conceptName).sort()).toEqual(['a', 'b']);
    expect(concepts.find(c => c.conceptName === 'a')!.evolutionHistory).toEqual(history);
    expect(read(join(result.backupDir!, 'in-memoria.db'))).toHaveLength(1);
    expect(existsSync(join(result.backupDir!, 'in-memoria-vectors.db', 'data'))).toBe(true);

    const second = await migrateLegacyDatabase(root, async () => {
      throw new Error('should not re-learn');
    });
    expect(second.status).toBe('up-to-date');
  });

  it.each([
    ['fails', { success: false, insights: ['boom'] }],
    ['finds nothing', { success: true, insights: [] }]
  ])('restores the original data when re-learning %s', async (_label, outcome) => {
    insert(dbPath, 'concept_1798697286333', 'a', './a.ts');
    await expect(migrateLegacyDatabase(root, async () => outcome)).rejects.toThrow();
    expect(read(dbPath).map(c => c.id)).toEqual(['concept_1798697286333']);
    expect(readFileSync(vectorFile, 'utf-8')).toBe('old vectors');
  });

  it('re-learns with the path the project was originally learned with', async () => {
    insert(dbPath, 'concept_1798697286333', 'a', './a.ts');
    const db = new SQLiteDatabase(dbPath);
    db.insertProjectMetadata({
      projectId: 'p', projectPath: '.', projectName: 'p', languagesDetected: [], frameworkDetected: []
    });
    db.close();

    let learnedPath = '';
    await expect(migrateLegacyDatabase(root, async path => {
      learnedPath = path;
      return { success: false, insights: ['stop'] };
    })).rejects.toThrow('stop');
    expect(learnedPath).toBe('.');
  });

  it('refuses to run twice at once', async () => {
    insert(dbPath, 'concept_1798697286333', 'a', './a.ts');
    await expect(migrateLegacyDatabase(root, async () => {
      await expect(migrateLegacyDatabase(root)).rejects.toThrow('Another migration is running');
      return { success: false, insights: ['stop'] };
    })).rejects.toThrow('stop');
    expect(existsSync(dbPath + '.migrate.lock')).toBe(false);
  });

  it('reports a missing database', async () => {
    expect((await migrateLegacyDatabase(root)).status).toBe('no-database');
  });
});
