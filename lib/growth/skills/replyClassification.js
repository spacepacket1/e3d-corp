// Skill: reply-classification (v1). Advisory label for an inbound reply. It never replies, never mutates state; a
// deterministic opt-out detector runs FIRST and always wins, so a manipulated model cannot hide an unsubscribe.
import { UNTRUSTED_NOTICE, callSkill, exactKeys, parseStrictJson, wrapUntrusted } from './common.js';

export const SKILL = Object.freeze({ name: 'reply-classification', version: '1', capabilities: [] });
export const LABELS = Object.freeze(['opt-out', 'interested', 'question', 'not-interested', 'auto-reply', 'other']);

const OPT_OUT = /\b(unsubscribe|opt[- ]?out|remove me|stop (emailing|contacting|sending)|do not (contact|email)|don'?t (contact|email)|take me off|no more emails?)\b/i;
export const detectOptOut = (text) => OPT_OUT.test(String(text));

export function buildPrompt({ text }) {
  return {
    systemPrompt: [
      'Classify one inbound reply to a business outreach email.',
      UNTRUSTED_NOTICE,
      `Labels: ${LABELS.join(', ')}. Return {"label":string}. Do not draft a reply.`
    ].join('\n'),
    userPrompt: wrapUntrusted(String(text).slice(0, 4000))
  };
}

export async function run({ call, text }) {
  if (detectOptOut(text)) return { ok: true, label: 'opt-out', source: 'deterministic', suppressRecommended: true };
  const raw = parseStrictJson(await callSkill({ call, ...buildPrompt({ text }) }));
  const errors = [];
  if (!raw) return { ok: false, errors: ['not a JSON object'], label: 'other', source: 'fallback', suppressRecommended: false };
  exactKeys(raw, ['label'], errors);
  if (errors.length || !LABELS.includes(raw.label)) return { ok: false, errors: errors.length ? errors : ['label: invalid'], label: 'other', source: 'fallback', suppressRecommended: false };
  return { ok: true, label: raw.label, source: 'model', suppressRecommended: raw.label === 'opt-out' };
}
