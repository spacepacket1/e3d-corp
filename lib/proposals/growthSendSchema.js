export const GROWTH_SEND_TYPE = 'growth-campaign-send';

// Reviewer findings are model-authored text that a human approver will read: strip control characters, markup and
// addresses so it cannot smuggle HTML/terminal escapes into any UI or into a later model prompt.
export function sanitizeFinding(text) {
  return String(text)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[address]')
    .replace(/https?:\/\/\S+/gi, '[link]')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/[<>&"'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

const hex64 = /^[0-9a-f]{64}$/;
const isStr = (v) => typeof v === 'string' && v.trim() !== '';

// A send proposal carries NO address and NO body: the exact message lives in the protected, content-addressed draft
// store and is bound here by `payloadDigest`. Unknown fields are refused so nothing can be smuggled in.
export function normalizeGrowthSendPayload(payload) {
  const errors = [];
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const allowed = ['campaignId', 'contactRef', 'payloadDigest', 'subject', 'policyDigest', 'policyVersion', 'ctaHost', 'review', 'drafterProvider', 'skills', 'limits', 'estimatedCostMicrousd'];
  const unknown = Object.keys(p).filter((k) => !allowed.includes(k));
  if (unknown.length) errors.push(`unsupported field(s): ${unknown.join(', ')}`);
  if (!isStr(p.campaignId)) errors.push('campaignId: required');
  if (!/^ct_[0-9a-f]{24}$/.test(p.contactRef ?? '')) errors.push('contactRef: opaque ref required (no addresses)');
  if (!hex64.test(p.payloadDigest ?? '')) errors.push('payloadDigest: sha256 hex required');
  if (!hex64.test(p.policyDigest ?? '')) errors.push('policyDigest: sha256 hex required');
  if (!isStr(p.subject) || p.subject.length > 80 || /@/.test(p.subject)) errors.push('subject: required, <= 80 chars, no addresses');
  if (!Number.isSafeInteger(p.policyVersion) || p.policyVersion < 1) errors.push('policyVersion: integer >= 1');
  if (!isStr(p.ctaHost) || /[/@\s]/.test(p.ctaHost)) errors.push('ctaHost: bare host required');
  if (!p.review || p.review.verdict !== 'pass' || !isStr(p.review.reviewerProvider) || !Array.isArray(p.review.findings)) errors.push('review: a passing independent review is required');
  if (!isStr(p.drafterProvider) || p.drafterProvider === p.review?.reviewerProvider) errors.push('drafterProvider: required and must differ from reviewerProvider');
  if (!p.limits || !Number.isSafeInteger(p.limits.dailySendLimit) || !Number.isSafeInteger(p.limits.totalSendLimit)) errors.push('limits: dailySendLimit/totalSendLimit required');
  if (p.estimatedCostMicrousd !== undefined && !(Number.isSafeInteger(p.estimatedCostMicrousd) && p.estimatedCostMicrousd >= 0)) errors.push('estimatedCostMicrousd: non-negative integer');
  if (errors.length) throw new Error(`Invalid ${GROWTH_SEND_TYPE} payload:\n- ${errors.join('\n- ')}`);
  return {
    campaignId: p.campaignId, contactRef: p.contactRef, payloadDigest: p.payloadDigest, subject: p.subject, policyDigest: p.policyDigest,
    policyVersion: p.policyVersion, ctaHost: p.ctaHost,
    review: { verdict: 'pass', reviewerProvider: p.review.reviewerProvider, findings: p.review.findings.slice(0, 5).map((f) => ({ severity: ['info', 'warn', 'block'].includes(f.severity) ? f.severity : 'info', text: sanitizeFinding(f.text) })) },
    drafterProvider: p.drafterProvider, skills: p.skills ?? {}, limits: { dailySendLimit: p.limits.dailySendLimit, totalSendLimit: p.limits.totalSendLimit },
    estimatedCostMicrousd: p.estimatedCostMicrousd ?? 0
  };
}
