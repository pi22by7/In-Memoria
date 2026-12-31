import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SemanticVectorDB } from '../storage/vector-db.js';

// Stands in for the model: words about signing in share one direction, everything else another.
vi.mock('@huggingface/transformers', () => ({
  pipeline: async () => async (text: string) => {
    const data = new Float32Array(384);
    data[/login|authenticate/i.test(text) ? 0 : 1] = 1;
    data[2] = 0.25;
    return { data };
  }
}));

const metadata = (id: string, filePath: string) => ({
  id, filePath, functionName: id, language: 'typescript', complexity: 1, lineCount: 3, lastModified: new Date()
});

describe('SemanticVectorDB', () => {
  let dir: string;
  let dbPath: string;
  let db: SemanticVectorDB;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'in-memoria vectors-'));
    dbPath = join(dir, 'vectors.db');
    db = new SemanticVectorDB(undefined, dbPath);
    await db.initialize('test');
    await db.storeCodeEmbedding('authenticateUser', metadata('authenticateUser', 'src/a.ts'));
    await db.storeCodeEmbedding('renderChart', metadata('renderChart', 'src/b.ts'));
  });

  afterEach(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('stores the database at an absolute path containing spaces', () => {
    expect(existsSync(dbPath)).toBe(true);
  });

  it('ranks by meaning rather than shared keywords', async () => {
    const found = await db.findSimilarCode('login', 5);
    expect(found.map(r => r.code)).toEqual(['authenticateUser', 'renderChart']);
    expect(found[0].similarity).toBeCloseTo(1);
    expect(found[1].similarity).toBeLessThan(0.5);
  });

  it('keeps metadata, so results can be traced to and filtered by file', async () => {
    const byFile = await db.findSimilarCodeByFile('src/b.ts');
    expect(byFile).toHaveLength(1);
    expect(byFile[0].metadata).toMatchObject({ filePath: 'src/b.ts', functionName: 'renderChart', lineCount: 3 });
  });

  it('replaces an entry stored again instead of duplicating it', async () => {
    await db.storeCodeEmbedding('authenticateUser', metadata('authenticateUser', 'src/a.ts'));
    expect((await db.getCollectionStats()).count).toBe(2);
  });
});
