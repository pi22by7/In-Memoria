import { createHash } from 'crypto';
import { resolve } from 'path';

export interface ConceptIdentity {
  name: string;
  type: string;
  filePath: string;
  lineRange: { start: number; end: number };
}

/**
 * Derive a stable ID from what a concept is and where it lives.
 *
 * The Rust extractors use a millisecond timestamp as the ID, so concepts extracted
 * in the same millisecond overwrote each other when stored. The absolute path keeps
 * IDs distinct when several projects share one storage directory.
 */
export function createConceptId(concept: ConceptIdentity): string {
  const key = JSON.stringify([
    resolve(concept.filePath),
    concept.type,
    concept.name,
    concept.lineRange.start,
    concept.lineRange.end
  ]);
  return 'concept_' + createHash('sha256').update(key).digest('hex').slice(0, 24);
}

export function isLegacyConceptId(id: string): boolean {
  return !/^concept_[0-9a-f]{24}$/.test(id);
}
