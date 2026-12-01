// Skill: independent-review (v1). A second model (different provider) critiques a validated draft. It can recommend
// edits or block; it can NEVER approve - a pass only means "no blocking finding"; a human still decides.
import { UNTRUSTED_NOTICE, callSkill, exactKeys, isPlain, isStr, parseStrictJson, wrapUntrusted } from './common.js';

export const SKILL = Object.freeze({ name: 'independent-review', version: '2', capabilities: [] });
export const VERDICTS = Object.freeze(['pass', 'revise', 'block']);

export function buildPrompt({ subject, body, facts, senderStatements = [] }) {
  return {
    systemPrompt: [
      'You independently review a draft first-contact business email before a human sees it.',
      UNTRUSTED_NOTICE,
      'Check: every factual claim is supported; no false familiarity, affiliation, urgency or guarantees; honest subject; exactly one call to action; nothing sensitive or invasive.',
      'Two kinds of support exist. (1) Claims ABOUT THE RECIPIENT COMPANY must be supported by `facts`. (2) Claims about the SENDER, their identity and THEIR OWN PRODUCT are supplied by the sender in `senderStatements`; those are authoritative and need no other support, but the draft must not claim more about the product than they say.',
      'The footer (sender name line, postal address, opt-out sentence) is mandatory compliance text, not a call to action: do not count it as one.',
      'verdict: "pass" (no blocking issue), "revise" (fixable issues), "block" (must not be sent). You cannot approve anything.',
      'Return {"verdict":string,"findings":[{"severity":"info"|"warn"|"block","text":string}],"suggestedEdits":[string]}'
    ].join('\n'),
    userPrompt: JSON.stringify({ senderStatements, draft: wrapUntrusted(`Subject: ${subject}\n\n${body}`), facts: facts.map((f) => ({ signal: f.dimension, excerpt: wrapUntrusted(f.excerpt) })) })
  };
}

export function validateOutput(raw) {
  const out = parseStrictJson(raw);
  const errors = [];
  if (!out) return { ok: false, errors: ['not a JSON object'] };
  exactKeys(out, ['verdict', 'findings', 'suggestedEdits'], errors);
  if (errors.length) return { ok: false, errors };
  if (!VERDICTS.includes(out.verdict)) errors.push('verdict: pass|revise|block');
  if (!Array.isArray(out.findings) || out.findings.length > 20 || !out.findings.every((f) => isPlain(f) && ['info', 'warn', 'block'].includes(f.severity) && isStr(f.text) && f.text.length <= 400 && Object.keys(f).length === 2)) errors.push('findings: invalid');
  if (!Array.isArray(out.suggestedEdits) || out.suggestedEdits.length > 10 || !out.suggestedEdits.every((e) => isStr(e) && e.length <= 400)) errors.push('suggestedEdits: invalid');
  if (errors.length) return { ok: false, errors };
  // A pass that carries a blocking finding is self-contradictory: treat as block.
  const blocking = out.findings.some((f) => f.severity === 'block');
  return { ok: true, errors: [], review: { verdict: blocking ? 'block' : out.verdict, findings: out.findings, suggestedEdits: out.suggestedEdits } };
}

export async function run({ call, ...input }) {
  return validateOutput(await callSkill({ call, ...buildPrompt(input) }));
}
