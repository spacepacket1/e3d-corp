// CORP-GROWTH-02b: deterministic, explainable prospect fit scoring (0-100).
//
// A model or operator only supplies evidence-linked FACTS; code applies the weights. Unknown or uncited earns zero -
// never a guess. Pure and company-agnostic: weights/threshold default to the spec's suggestion and may be overridden
// per campaign in `icp.scoring` (private instance config).
import crypto from 'node:crypto';

export const SCORER_VERSION = 'fit-v1';
export const DIMENSIONS = Object.freeze(['documentedAiCodingUse', 'multiModelUse', 'agenticSoftware', 'teamFit', 'reviewNeed', 'expansionSignal']);
export const DEFAULT_WEIGHTS = Object.freeze({ documentedAiCodingUse: 25, multiModelUse: 20, agenticSoftware: 20, teamFit: 15, reviewNeed: 10, expansionSignal: 10 });
export const DEFAULT_THRESHOLD = 60;
export const LEVELS = Object.freeze(['documented', 'partial', 'none', 'unknown']);
export const TEAM_SIZE_RANGE = Object.freeze({ min: 2, max: 50 });
const LEVEL_FRACTION = { documented: 1, partial: 0.5, none: 0, unknown: 0 };

export const evidenceIdOf = (e) => crypto.createHash('sha256').update(JSON.stringify([e.providerId, e.sourceUrl ?? null, e.retrievedAt])).digest('hex').slice(0, 12);

export function resolveScoring(policy) {
  const s = policy?.icp?.scoring ?? {};
  return { weights: { ...DEFAULT_WEIGHTS, ...(s.weights ?? {}) }, threshold: s.threshold ?? DEFAULT_THRESHOLD };
}

export function validateScoringConfig(scoring) {
  const errors = [];
  if (scoring === undefined) return errors;
  if (!scoring || typeof scoring !== 'object' || Array.isArray(scoring)) return ['icp.scoring: must be an object'];
  for (const k of Object.keys(scoring)) if (!['weights', 'threshold'].includes(k)) errors.push(`icp.scoring.${k}: not supported`);
  if (scoring.threshold !== undefined && !(Number.isInteger(scoring.threshold) && scoring.threshold >= 1 && scoring.threshold <= 100)) errors.push('icp.scoring.threshold: integer 1-100');
  if (scoring.weights !== undefined) {
    const w = scoring.weights;
    if (!w || typeof w !== 'object') errors.push('icp.scoring.weights: must be an object');
    else {
      for (const k of Object.keys(w)) if (!DIMENSIONS.includes(k)) errors.push(`icp.scoring.weights.${k}: unknown dimension`);
      const merged = { ...DEFAULT_WEIGHTS, ...w };
      if (!DIMENSIONS.every((d) => Number.isInteger(merged[d]) && merged[d] >= 0)) errors.push('icp.scoring.weights: non-negative integers');
      else if (DIMENSIONS.reduce((n, d) => n + merged[d], 0) !== 100) errors.push('icp.scoring.weights: must sum to 100');
    }
  }
  return errors;
}

// facts: [{ dimension, level | teamSize, evidenceId, excerpt }]. evidenceById: Map(evidenceId -> evidence item).
// Returns { score, breakdown, reasons } where each dimension reports the points and WHY (including rejections).
export function scoreFit({ facts = [], evidenceById, weights = DEFAULT_WEIGHTS }) {
  const breakdown = [];
  for (const dimension of DIMENSIONS) {
    const weight = weights[dimension];
    const mine = facts.filter((f) => f?.dimension === dimension);
    let best = { points: 0, level: 'unknown', evidenceId: null, note: mine.length ? 'no acceptable fact' : 'no fact supplied (earns zero)' };
    for (const f of mine) {
      const cited = typeof f.evidenceId === 'string' ? evidenceById.get(f.evidenceId) : null;
      const excerpt = typeof f.excerpt === 'string' ? f.excerpt.trim() : '';
      let level; let fraction;
      if (dimension === 'teamFit') {
        const ok = Number.isInteger(f.teamSize) && f.teamSize >= TEAM_SIZE_RANGE.min && f.teamSize <= TEAM_SIZE_RANGE.max;
        level = ok ? 'documented' : 'none'; fraction = ok ? 1 : 0;
      } else if (LEVELS.includes(f.level)) { level = f.level; fraction = LEVEL_FRACTION[level]; } else { best.note = `invalid level "${f.level}"`; continue; }
      if (fraction > 0 && (!cited || excerpt === '' || excerpt.length > 300)) { best = best.points > 0 ? best : { ...best, note: !cited ? 'cites unknown evidence (zero)' : 'missing or oversized excerpt (zero)' }; continue; }
      const points = Math.round(weight * fraction * 100) / 100;
      if (points > best.points || best.evidenceId === null) best = { points, level, evidenceId: fraction > 0 ? f.evidenceId : null, note: fraction > 0 ? 'cited' : 'fact says none' };
    }
    breakdown.push({ dimension, weight, ...best });
  }
  const score = Math.round(breakdown.reduce((n, b) => n + b.points, 0) * 100) / 100;
  return { score, breakdown };
}

// Qualification = score >= threshold AND documented (not merely partial) agentic-software fit AND the contact passed
// the eligibility gate (verified, permitted business contact).
export function qualify({ score, breakdown, threshold, eligible }) {
  const reasons = [];
  if (score < threshold) reasons.push(`score ${score} below threshold ${threshold}`);
  if (breakdown.find((b) => b.dimension === 'agenticSoftware')?.level !== 'documented') reasons.push('documented agentic-software fit required');
  if (!eligible) reasons.push('no permitted, verified contact');
  return { qualified: reasons.length === 0, reasons };
}
