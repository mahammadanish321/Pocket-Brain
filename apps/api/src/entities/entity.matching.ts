export type EntityCandidate = { id: string; type: string; normalized_name: string; aliases: string[] };

/**
 * Deterministic entity matching. Best first:
 *   same type and same name > same type, name is a known alias > same type, any alias overlaps.
 * A different type only matches on the exact same name, and only when that is the single candidate
 * (the model sometimes labels one thing an "event" once and an "organization" the next time).
 */
export function pickEntityMatch<T extends EntityCandidate>(candidates: T[], type: string, name: string, aliases: string[]) {
  const score = (candidate: T) => {
    if (candidate.type === type) {
      if (candidate.normalized_name === name) return 4;
      if (candidate.aliases.includes(name)) return 3;
      return 2;
    }
    return candidate.normalized_name === name ? 1 : 0;
  };
  const ranked = candidates.map((candidate) => ({ candidate, score: score(candidate) })).sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best || best.score === 0) return undefined;
  if (best.score === 1 && candidates.length > 1) return undefined;
  if (best.score === 2 && !aliases.some((alias) => alias === best.candidate.normalized_name || best.candidate.aliases.includes(alias))) return undefined;
  return best.candidate;
}
