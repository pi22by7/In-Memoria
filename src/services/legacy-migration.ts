import Database from 'better-sqlite3';
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import { basename, isAbsolute, join, resolve, sep } from 'path';
import { config } from '../config/config.js';
import { createConceptId, isLegacyConceptId } from '../storage/concept-id.js';
import { LearningService } from './learning-service.js';

export interface LegacyMigrationResult {
  status: 'migrated' | 'up-to-date' | 'no-database';
  conceptsBefore: number;
  conceptsAfter: number;
  backupDir?: string;
}

interface ConceptRow {
  id: string;
  concept_name: string;
  concept_type: string;
  file_path: string | null;
  line_range: string | null;
  evolution_history: string | null;
}

type Relearn = (path: string) => Promise<{ success: boolean; insights: string[] }>;

const relearnProject: Relearn = path => LearningService.learnFromCodebase(path, { force: true });

/**
 * Rebuild a database written before 0.6.1. Concepts lost to ID collisions were never
 * saved, so the project has to be learned again rather than converted in place.
 *
 * Changes the working directory to the project, because the vector database and
 * previously stored relative file paths are resolved against it.
 */
export async function migrateLegacyDatabase(
  projectPath: string,
  relearn: Relearn = relearnProject
): Promise<LegacyMigrationResult> {
  const root = resolve(projectPath);
  const dbPath = config.getDatabasePath(root);

  if (!existsSync(dbPath)) {
    return { status: 'no-database', conceptsBefore: 0, conceptsAfter: 0 };
  }

  const lockPath = resolve(dbPath + '.migrate.lock');
  try {
    writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error('Another migration is running. If it was interrupted, delete ' + lockPath + ' and try again.');
  }

  try {
    return await rebuildDatabase(root, resolve(dbPath), relearn);
  } finally {
    rmSync(lockPath, { force: true });
  }
}

async function rebuildDatabase(root: string, dbPath: string, relearn: Relearn): Promise<LegacyMigrationResult> {
  process.chdir(root);
  // Same lookup as SemanticVectorDB.initialize(), which does not use the configured storage directory.
  const vectorPath = resolve(process.env.IN_MEMORIA_VECTOR_DB_PATH || 'in-memoria-vectors.db');
  const ownsDatabase = resolve(dbPath).startsWith(root + sep);
  const ownsVectors = vectorPath.startsWith(root + sep);

  // A shared database can hold other projects' concepts, which must be left alone.
  // Relative paths there are ambiguous, so only absolute ones are treated as ours.
  const belongsToProject = (row: ConceptRow) =>
    ownsDatabase ||
    (row.file_path !== null && isAbsolute(row.file_path) && resolve(row.file_path).startsWith(root + sep));

  const backupDir = join(root, '.in-memoria', 'cache', 'backup-' + Date.now());
  const dbBackup = join(backupDir, basename(dbPath));
  const vectorBackup = join(backupDir, basename(vectorPath));

  let before: ConceptRow[];
  let learnPath = root;
  const source = new Database(dbPath);
  try {
    before = readConcepts(source).filter(belongsToProject);
    if (!before.some(row => isLegacyConceptId(row.id))) {
      return { status: 'up-to-date', conceptsBefore: before.length, conceptsAfter: before.length };
    }
    if (ownsDatabase) {
      // Reuse the path the project was learned with: feature maps are keyed by it, and the
      // scanner skips any path containing "tmp", "temp" or "cache", even in parent folders.
      const projects = source.prepare('SELECT project_path FROM project_metadata').all() as Array<{ project_path: string }>;
      learnPath = projects.find(project => resolve(project.project_path) === root)?.project_path ?? root;
    }
    mkdirSync(backupDir, { recursive: true });
    await source.backup(dbBackup);
  } finally {
    source.close();
  }

  const movedVectors = ownsVectors && existsSync(vectorPath);
  if (movedVectors) {
    renameSync(vectorPath, vectorBackup);
  }

  try {
    const result = await relearn(learnPath);
    if (!result.success) {
      throw new Error(result.insights.join('\n') || 'Learning failed');
    }

    const conceptsAfter = finalize(dbPath, before, belongsToProject);
    return { status: 'migrated', conceptsBefore: before.length, conceptsAfter, backupDir };
  } catch (error) {
    for (const suffix of ['-wal', '-shm']) {
      rmSync(dbPath + suffix, { force: true });
    }
    copyFileSync(dbBackup, dbPath);
    if (movedVectors) {
      // Windows can release the database files slightly after close().
      rmSync(vectorPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      renameSync(vectorBackup, vectorPath);
    }
    throw error;
  }
}

function readConcepts(db: Database.Database): ConceptRow[] {
  return db.prepare(
    'SELECT id, concept_name, concept_type, file_path, line_range, evolution_history FROM semantic_concepts'
  ).all() as ConceptRow[];
}

function finalize(
  dbPath: string,
  before: ConceptRow[],
  belongsToProject: (row: ConceptRow) => boolean
): number {
  const db = new Database(dbPath);
  try {
    return db.transaction(() => {
      const rows = readConcepts(db).filter(belongsToProject);
      const legacy = rows.filter(row => isLegacyConceptId(row.id));
      const kept = rows.length - legacy.length;
      if (kept === 0) {
        throw new Error('Re-learning found no concepts');
      }

      const setHistory = db.prepare('UPDATE semantic_concepts SET evolution_history = ? WHERE id = ?');
      for (const row of before) {
        if (!row.file_path || !row.line_range || !row.evolution_history || row.evolution_history === '{}') {
          continue;
        }
        setHistory.run(row.evolution_history, createConceptId({
          name: row.concept_name,
          type: row.concept_type,
          filePath: row.file_path,
          lineRange: JSON.parse(row.line_range)
        }));
      }

      const remove = db.prepare('DELETE FROM semantic_concepts WHERE id = ?');
      for (const row of legacy) {
        remove.run(row.id);
      }
      return kept;
    })();
  } finally {
    db.close();
  }
}
