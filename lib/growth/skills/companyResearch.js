// Skill: company-research (v1). Turns operator-supplied public text about ONE company into evidence-linked fit facts.
import { DIMENSIONS, LEVELS } from '../fitScoring.js';
import { UNTRUSTED_NOTICE, callSkill, exactKeys, isPlain, isStr, norm, parseStrictJson, wrapUntrusted } from './common.js';

export const SKILL = Object.freeze({ name: 'company-research', version: '1', capabilities: [], maxTextChars: 6000 });

export function buildPrompt({ companyDomain, sources }) {
  return {
    systemPrompt: [
      'You extract factual signals about one company from supplied public text for a fit assessment.',
      UNTRUSTED_NOTICE,
      `Dimensions: ${DIMENSIONS.join(', ')}. Levels: ${LEVELS.join(', ')}. For teamFit give integer "teamSize" instead of a level.`,
      'Claim a signal ONLY if the text states it; "excerpt" must be copied verbatim from the cited source (max 300 chars).',
      'If the text does not support a signal, omit it. Never guess.',
      'Return {"facts":[{"dimension":string,"level":string|null,"teamSize":integer|null,"evidenceId":string,"excerpt":string}]}'
    ].join('\n'),
    userPrompt: JSON.stringify({ companyDomain, sources: sources.map((s) => ({ evidenceId: s.evidenceId, text: wrapUntrusted(s.text.slice(0, SKILL.maxTextChars)) })) })
  };
}

// Anti-fabrication: every excerpt must appear verbatim in the cited source text. Invalid facts are dropped (and
// reported); a response with unexpected structure is rejected entirely.
export function validateOutput(raw, { sources }) {
  const out = parseStrictJson(raw);
  const errors = [];
  if (!out) return { ok: false, errors: ['not a JSON object'], facts: [], dropped: [] };
  exactKeys(out, ['facts'], errors);
  if (!Array.isArray(out.facts)) errors.push('facts: must be an array');
  if (errors.length) return { ok: false, errors, facts: [], dropped: [] };
  const byId = new Map(sources.map((s) => [s.evidenceId, norm(s.text)]));
  const facts = []; const dropped = [];
  for (const f of out.facts) {
    const e = [];
    if (!isPlain(f)) { dropped.push({ reason: 'not an object' }); continue; }
    for (const k of Object.keys(f)) if (!['dimension', 'level', 'teamSize', 'evidenceId', 'excerpt'].includes(k)) e.push(`unexpected field ${k}`);
    if (!DIMENSIONS.includes(f.dimension)) e.push('unknown dimension');
    if (f.dimension === 'teamFit' ? !Number.isInteger(f.teamSize) : !LEVELS.includes(f.level)) e.push('bad level/teamSize');
    if (!byId.has(f.evidenceId)) e.push('cites a source that was not supplied');
    else if (!isStr(f.excerpt) || f.excerpt.length > 300 || !byId.get(f.evidenceId).includes(norm(f.excerpt))) e.push('excerpt is not verbatim from the cited source');
    if (e.length) dropped.push({ dimension: f.dimension, reason: e.join('; ') });
    else facts.push(f.dimension === 'teamFit' ? { dimension: 'teamFit', teamSize: f.teamSize, evidenceId: f.evidenceId, excerpt: f.excerpt } : { dimension: f.dimension, level: f.level, evidenceId: f.evidenceId, excerpt: f.excerpt });
  }
  return { ok: true, errors: [], facts, dropped };
}

export async function run({ call, companyDomain, sources }) {
  const p = buildPrompt({ companyDomain, sources });
  return validateOutput(await callSkill({ call, ...p }), { sources });
}
