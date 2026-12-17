export type Signal = "keyword" | "semantic" | "entity" | "graph";

/**
 * How much each retrieval signal counts. Keyword and semantic matches are direct evidence;
 * a memory mentioning an entity named in the query is strong; one only connected through the
 * relationship graph is a weaker, contextual hit.
 */
export const SIGNAL_WEIGHTS: Record<Signal, number> = { keyword: 1, semantic: 1, entity: 0.8, graph: 0.3 };

/** Standard reciprocal-rank-fusion constant: dampens the gap between the first few ranks. */
const RRF_K = 60;

export type Ranked = { id: string; score: number; matched_by: Signal[]; recency: number };

/**
 * Weighted reciprocal rank fusion. Each list is ordered best first; a memory's score is the sum over
 * lists of weight / (60 + rank). Being found by several signals beats ranking first in only one.
 * Ties go to the more recent memory.
 */
export function fuseRankings(lists: Partial<Record<Signal, string[]>>, recency: Map<string, number> = new Map()): Ranked[] {
  const fused = new Map<string, Ranked>();
  for (const [signal, ids] of Object.entries(lists) as Array<[Signal, string[]]>) {
    ids.forEach((id, index) => {
      const entry = fused.get(id) ?? { id, score: 0, matched_by: [], recency: recency.get(id) ?? 0 };
      entry.score += SIGNAL_WEIGHTS[signal] / (RRF_K + index + 1);
      if (!entry.matched_by.includes(signal)) entry.matched_by.push(signal);
      fused.set(id, entry);
    });
  }
  return [...fused.values()].sort((a, b) => b.score - a.score || b.recency - a.recency);
}

/** Score as a share of the best possible (first in every signal), so clients can show 0-1 relevance. */
export function relevance(score: number) {
  const max = Object.values(SIGNAL_WEIGHTS).reduce((sum, weight) => sum + weight / (RRF_K + 1), 0);
  return Math.round((score / max) * 1000) / 1000;
}
