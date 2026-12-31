import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SemanticVectorDB } from '../storage/vector-db.js';

vi.mock('@huggingface/transformers', () => ({
  pipeline: async () => { throw new Error('model disabled in tests'); }
}));

describe('SemanticVectorDB metadata', () => {
  const originalCwd = process.cwd();
  let dir: string;
  let db: SemanticVectorDB;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'in-memoria-vectors-'));
    vi.stubEnv('IN_MEMORIA_VECTOR_DB_PATH', 'vectors.db');
    process.chdir(dir);
    db = new SemanticVectorDB();
    await db.initialize('test');
  });

  afterEach(async () => {
    await db.close();
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('keeps metadata, so results can be traced to and filtered by file', async () => {
    for (const filePath of ['src/a.ts', 'src/b.ts']) {
      await db.storeCodeEmbedding('alpha function', {
        id: filePath, filePath, functionName: 'alpha', language: 'typescript',
        complexity: 1, lineCount: 3, lastModified: new Date()
      });
    }

    const found = await db.findSimilarCode('alpha', 5);
    expect(found.map(r => r.metadata.filePath).sort()).toEqual(['src/a.ts', 'src/b.ts']);

    const byFile = await db.findSimilarCodeByFile('src/a.ts');
    expect(byFile).toHaveLength(1);
    expect(byFile[0].metadata).toMatchObject({ filePath: 'src/a.ts', functionName: 'alpha', lineCount: 3 });
  });
});
