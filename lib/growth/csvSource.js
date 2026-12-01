// Operator-supplied CSV source (free, manual). Columns: company,domain,email,name,title,source_url,jurisdiction,
// verification_status,verified_at,permitted. Missing cells stay null; nothing is guessed or fabricated. The operator
// attests (by `permitted=yes`) that they may use the row for business-contact outreach; absent => research-only.
import { canonicalDomain } from './identity.js';

export function parseCsv(text) {
  const rows = [];
  let row = []; let cell = ''; let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 1; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell); cell = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

export function candidatesFromCsv(text, { importedAt = new Date(), providerId = 'operator-csv' } = {}) {
  const [header, ...rows] = parseCsv(text);
  if (!header) return { candidates: [], rejected: [] };
  const cols = header.map((h) => h.trim().toLowerCase());
  const candidates = []; const rejected = [];
  rows.forEach((cells, i) => {
    const r = Object.fromEntries(cols.map((c, j) => [c, (cells[j] ?? '').trim() || null]));
    const domain = canonicalDomain(r.domain ?? '');
    if (!domain) { rejected.push({ line: i + 2, reason: 'invalid or missing domain' }); return; }
    candidates.push({
      companyName: r.company ?? null, companyDomain: domain, email: r.email ?? null, name: r.name ?? null, title: r.title ?? null, jurisdiction: r.jurisdiction ?? null,
      verification: r.verification_status ? { status: r.verification_status, verifiedAt: r.verified_at, provider: providerId } : null,
      evidence: [{
        providerId, sourceUrl: r.source_url ?? null, retrievedAt: importedAt.toISOString(),
        permittedUse: r.permitted?.toLowerCase() === 'yes' ? 'business-contact-outreach' : 'market-research-only',
        license: { id: 'operator-attested' }, excerpt: null, companyDomain: domain
      }]
    });
  });
  return { candidates, rejected };
}
