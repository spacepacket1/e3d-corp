// Skill: message-draft (v1). Drafts ONE short, truthful first-contact email. The model never writes the CTA URL, the
// opt-out line, the postal address or the sender identity - deterministic code adds those, so they cannot be altered.
import { UNTRUSTED_NOTICE, callSkill, exactKeys, isStr, parseStrictJson, wrapUntrusted } from './common.js';

export const SKILL = Object.freeze({ name: 'message-draft', version: '1', capabilities: [], limits: { subject: 80, body: 900, minBody: 40 } });
export const CTA_TOKEN = '{{CTA}}';

const BAD = [
  [/\b(guarantee[sd]?|100%|risk[- ]free|act now|limited[- ]time|don'?t miss)\b/i, 'overclaim or pressure language'],
  [/\b(as (we )?discussed|following up|circling back|our (last |previous )?(call|conversation|chat|email)|we (spoke|met|talked)|saw you at|great (to )?(meeting|meet) you)\b/i, 'false familiarity'],
  [/\b(on behalf of|partner(ed|ing)? with|official(ly)?|endorsed by|sponsored by|in partnership)\b/i, 'false affiliation'],
  [/\b(ssn|social security|medical|diagnos|religio|political|ethnic|sexual orientation|immigration)\b/i, 'sensitive attribute'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, 'contains an email address'],
  [/https?:\/\/|www\./i, 'contains a URL (the CTA is added by code)'],
  [/\[[^\]]*\]|\{\{(?!CTA\}\})[^}]*\}\}|<[^>]+>/, 'contains a placeholder or markup'],
  [/!{2,}/, 'stacked exclamation marks']
];

export function buildPrompt({ companyName, companyDomain, product, facts, senderName }) {
  return {
    systemPrompt: [
      `You draft ONE short first-contact business email about ${product.pitch}, from ${senderName}.`,
      UNTRUSTED_NOTICE,
      `Rules: truthful, plain, no flattery, no pressure, no pretending to know the recipient or to have written before, no claims beyond the supplied facts. Mention the company only by name. Exactly one call to action: write the literal token ${CTA_TOKEN} once where the sign-up link belongs.`,
      `Subject <= ${SKILL.limits.subject} chars, honest, not a fake reply/forward. Body ${SKILL.limits.minBody}-${SKILL.limits.body} chars. No URLs, addresses or signatures. Do NOT sign off or write your name at the end: the sender name, postal address and opt-out line are appended automatically after your text.`,
      'Return {"subject":string,"body":string,"citedEvidenceIds":[string]} citing the evidence ids of the facts you used.'
    ].join('\n'),
    userPrompt: JSON.stringify({ companyName, companyDomain, facts: facts.map((f) => ({ evidenceId: f.evidenceId, signal: f.dimension, excerpt: wrapUntrusted(f.excerpt) })) })
  };
}

export function validateOutput(raw, { knownEvidenceIds }) {
  const out = parseStrictJson(raw);
  const errors = [];
  if (!out) return { ok: false, errors: ['not a JSON object'] };
  exactKeys(out, ['subject', 'body', 'citedEvidenceIds'], errors);
  if (errors.length) return { ok: false, errors };
  const { subject, body, citedEvidenceIds } = out;
  if (!isStr(subject) || subject.length > SKILL.limits.subject || /[\r\n]/.test(subject)) errors.push(`subject: required, single line, <= ${SKILL.limits.subject}`);
  else if (/^\s*(re|fwd?|fw)\s*:/i.test(subject)) errors.push('subject: fakes a reply/forward');
  else if (/[A-Z]{6,}/.test(subject.replace(/\b(AI|API|MCP|LLM)\b/g, ''))) errors.push('subject: shouting');
  if (!isStr(body) || body.length < SKILL.limits.minBody || body.length > SKILL.limits.body) errors.push(`body: ${SKILL.limits.minBody}-${SKILL.limits.body} chars`);
  else {
    const hits = body.split(CTA_TOKEN).length - 1;
    if (hits !== 1) errors.push(`body: must contain ${CTA_TOKEN} exactly once (found ${hits})`);
  }
  for (const text of [subject, typeof body === 'string' ? body.split(CTA_TOKEN).join(' ') : '']) {
    if (typeof text !== 'string') continue;
    for (const [re, why] of BAD) if (re.test(text)) errors.push(`rejected: ${why}`);
  }
  if (!Array.isArray(citedEvidenceIds) || citedEvidenceIds.length === 0 || !citedEvidenceIds.every((id) => knownEvidenceIds.has(id))) errors.push('citedEvidenceIds: at least one, all must be real evidence of this contact');
  return errors.length ? { ok: false, errors: [...new Set(errors)] } : { ok: true, errors: [], draft: { subject: subject.trim(), body: body.trim(), citedEvidenceIds: [...new Set(citedEvidenceIds)] } };
}

export async function run({ call, ...input }) {
  const p = buildPrompt(input);
  return validateOutput(await callSkill({ call, ...p }), { knownEvidenceIds: input.knownEvidenceIds });
}
