import { AUTHORITY_LEVELS } from '../authority/policy.js';
import { OUTCOME_TYPES } from '../outcomes/schema.js';
import { AD_MANDATE_PROPOSAL_TYPE, currentAdMandateStatus } from '../proposals/adMandateSchema.js';

const OPPORTUNITY_DECISIONS = ['reviewed', 'pursuing', 'no-value'];

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

const STYLE = `
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 900px; margin: 2rem auto; padding: 0 1rem; color: #1a1a1a; }
  nav a { margin-right: 1rem; }
  table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
  th, td { text-align: left; padding: 0.4rem 0.6rem; border-bottom: 1px solid #ddd; font-size: 0.9rem; }
  .chain li { font-family: ui-monospace, monospace; font-size: 0.85rem; }
  form.inline { display: inline-block; margin-right: 0.5rem; }
  fieldset { margin: 1rem 0; }
  .error { color: #b00020; }
  .badge { display: inline-block; padding: 0.1rem 0.5rem; border-radius: 0.3rem; background: #eee; font-size: 0.8rem; }
`;

export function renderPage(title, bodyHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)} - e3d-corp</title>
<style>${STYLE}</style>
</head>
<body>
<nav><a href="/opportunities">Opportunities</a><a href="/proposals">Proposals</a><a href="/actions">Actions</a><a href="/outcomes">Outcomes</a><a href="/metrics">Metrics</a><a href="/pilot">Pilot</a><a href="/growth">Growth</a></nav>
<h1>${escapeHtml(title)}</h1>
${bodyHtml}
</body>
</html>`;
}

function csrfField(csrfToken) {
  return `<input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">`;
}

function renderPursuitState(opportunity) {
  return opportunity?.pursuable === true ? 'pursuable' : 'intelligence-only';
}

function renderCounterpartySummary(counterparty) {
  if (!counterparty) {
    return 'unknown (predates this field)';
  }
  if (counterparty.kind === 'none') {
    return 'none';
  }
  return counterparty.name ?? 'unknown';
}

function renderCounterpartyDetail(counterparty) {
  if (!counterparty) {
    return 'unknown (predates this field)';
  }

  return [
    `kind=${counterparty.kind}`,
    `name=${counterparty.name ?? 'null'}`,
    `contactHint=${counterparty.contactHint ?? 'null'}`
  ].join(', ');
}

export function renderOpportunitiesList(opportunities, filters) {
  const rows = opportunities
    .map(
      (o) => `<tr>
        <td><a href="/opportunities/${encodeURIComponent(o.id)}">${escapeHtml(o.title)}</a></td>
        <td>${escapeHtml(o.type)}</td>
        <td><span class="badge">${escapeHtml(o.status)}</span></td>
        <td>${escapeHtml(renderPursuitState(o))}</td>
        <td>${escapeHtml(renderCounterpartySummary(o.counterparty))}</td>
        <td>${o.score ? escapeHtml(o.score.value) : '-'}</td>
      </tr>`
    )
    .join('\n');

  return `
<form method="get" action="/opportunities">
  <label>Status <input type="text" name="status" value="${escapeHtml(filters.status ?? '')}"></label>
  <label>Type <input type="text" name="type" value="${escapeHtml(filters.type ?? '')}"></label>
  <label>Min score <input type="text" name="minScore" value="${escapeHtml(filters.minScore ?? '')}"></label>
  <button type="submit">Filter</button>
</form>
<table>
  <thead><tr><th>Title</th><th>Type</th><th>Status</th><th>Pursuit</th><th>Counterparty</th><th>Score</th></tr></thead>
  <tbody>${rows || '<tr><td colspan="6">No opportunities found.</td></tr>'}</tbody>
</table>`;
}

function renderChain(chain) {
  const items = chain
    .map(
      (event) =>
        `<li>${escapeHtml(event.occurredAt)} &mdash; [${escapeHtml(event.type)}] id=${escapeHtml(event.id)} causation=${escapeHtml(event.causationId ?? '-')} source=${escapeHtml(event.source)}<br>payload: ${escapeHtml(JSON.stringify(event.payload))}</li>`
    )
    .join('\n');
  return `<ol class="chain">${items || '<li>No events found.</li>'}</ol>`;
}

export function renderOpportunityDetail(opportunity, chain, { csrfToken, error, info } = {}) {
  const evidence = (opportunity.evidence ?? []).join(', ') || '-';
  const options = OPPORTUNITY_DECISIONS.map(
    (value) => `<option value="${value}">${value}</option>`
  ).join('');

  return `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
${info ? `<p>${escapeHtml(info)}</p>` : ''}
<dl>
  <dt>id</dt><dd>${escapeHtml(opportunity.id)}</dd>
  <dt>type</dt><dd>${escapeHtml(opportunity.type)}</dd>
  <dt>status</dt><dd>${escapeHtml(opportunity.status)}</dd>
  <dt>pursuable</dt><dd>${escapeHtml(opportunity.pursuable === true ? 'true' : 'false')}</dd>
  <dt>score</dt><dd>${opportunity.score ? escapeHtml(opportunity.score.value) : '-'}</dd>
  <dt>rationale</dt><dd>${opportunity.score ? escapeHtml(opportunity.score.rationale) : '-'}</dd>
  <dt>counterparty</dt><dd>${escapeHtml(renderCounterpartyDetail(opportunity.counterparty))}</dd>
  <dt>description</dt><dd>${escapeHtml(opportunity.description)}</dd>
  <dt>evidence</dt><dd>${escapeHtml(evidence)}</dd>
  <dt>correlationId</dt><dd>${escapeHtml(opportunity.correlationId)}</dd>
  <dt>createdAt</dt><dd>${escapeHtml(opportunity.createdAt)}</dd>
</dl>
<h2>Causal chain</h2>
${renderChain(chain)}
<h2>Decide</h2>
<form method="post" action="/opportunities/${encodeURIComponent(opportunity.id)}/decide">
  ${csrfField(csrfToken)}
  <fieldset>
    <label>Decision <select name="status">${options}</select></label>
    <label>Reason <input type="text" name="reason" required></label>
    <button type="submit">Decide</button>
  </fieldset>
</form>
<h2>e3d-pilot handoff</h2>
<form method="post" action="/opportunities/${encodeURIComponent(opportunity.id)}/propose-handoff">
  ${csrfField(csrfToken)}
  <fieldset>
    <label>Target repo path <input type="text" name="repo" required></label>
    <label>Reason <input type="text" name="reason" required></label>
    <button type="submit">Propose handoff</button>
  </fieldset>
</form>
<form method="post" action="/opportunities/${encodeURIComponent(opportunity.id)}/check-shipped">
  ${csrfField(csrfToken)}
  <button type="submit">Check shipped</button>
</form>
<h2>Record an outcome</h2>
<form method="post" action="/opportunities/${encodeURIComponent(opportunity.id)}/outcomes">
  ${csrfField(csrfToken)}
  <fieldset>
    <label>Type <select name="type">${OUTCOME_TYPES.map((t) => `<option value="${t}">${t}</option>`).join('')}</select></label>
    <label>Payload (JSON) <textarea name="payload" rows="3" cols="50">{}</textarea></label>
    <button type="submit">Record outcome</button>
  </fieldset>
</form>
<p><a href="/opportunities/${encodeURIComponent(opportunity.id)}/experience">View experience record</a></p>`;
}

function summarizeProposal(proposal) {
  const parts = [`type=${proposal.type}`, `level=${proposal.authorityLevel}`];
  if (typeof proposal.payload?.amount === 'number') {
    parts.push(`amount=${proposal.payload.amount}`);
  }
  if (proposal.type === 'send-outreach' && proposal.payload?.subject) {
    parts.push(`subject=${proposal.payload.subject}`);
  }
  const recipient = proposal.payload?.to ?? proposal.payload?.recipient;
  if (recipient) {
    parts.push(`recipient=${recipient}`);
  }
  return parts.join(', ');
}

function renderProposalRows(proposals) {
  return proposals
    .map(
      (p) => `<tr>
        <td><a href="/proposals/${encodeURIComponent(p.id)}">${escapeHtml(p.id)}</a></td>
        <td>${escapeHtml(p.type)}</td>
        <td>${escapeHtml(p.authorityLevel)}</td>
        <td><span class="badge">${escapeHtml(p.status)}</span></td>
        <td>${escapeHtml(summarizeProposal(p))}</td>
      </tr>`
    )
    .join('\n');
}

export function renderProposalsList(groups, filters) {
  const sections = groups
    .map((group) => {
      const heading =
        group.proposals.length > 1
          ? `<p><strong>${escapeHtml(group.label)}</strong> (${group.proposals.length} drafts, correlation ${escapeHtml(group.correlationId)})</p>`
          : '';
      return `${heading}
<table>
  <thead><tr><th>Id</th><th>Type</th><th>Level</th><th>Status</th><th>Summary</th></tr></thead>
  <tbody>${renderProposalRows(group.proposals)}</tbody>
</table>`;
    })
    .join('\n');

  return `
<form method="get" action="/proposals">
  <label>Status <input type="text" name="status" value="${escapeHtml(filters.status ?? '')}"></label>
  <label>Type <input type="text" name="type" value="${escapeHtml(filters.type ?? '')}"></label>
  <button type="submit">Filter</button>
</form>
${sections || '<table><tbody><tr><td>No proposals found.</td></tr></tbody></table>'}`;
}

export function renderActionsList(actions) {
  const rows = actions
    .map(
      (action) => `<tr>
        <td>${escapeHtml(action.occurredAt)}</td>
        <td>${escapeHtml(action.type)}</td>
        <td>${escapeHtml(action.summary)}</td>
        <td>${action.proposalId ? `<a href="/proposals/${encodeURIComponent(action.proposalId)}">${escapeHtml(action.proposalId)}</a>` : '-'}</td>
        <td>${action.opportunityId ? `<a href="/opportunities/${encodeURIComponent(action.opportunityId)}">${escapeHtml(action.opportunityId)}</a>` : '-'}</td>
      </tr>`
    )
    .join('\n');

  return `
<p>Observational log of actions that have actually fired. Approving already happened upstream at the Proposal - nothing here is itself something to approve.</p>
<table>
  <thead><tr><th>When</th><th>Type</th><th>Summary</th><th>Proposal</th><th>Opportunity</th></tr></thead>
  <tbody>${rows || '<tr><td colspan="5">No actions have fired yet.</td></tr>'}</tbody>
</table>`;
}

export function renderProposalDetail(proposal, chain, siblings, { csrfToken, error, executed, preview } = {}) {
  const needsConfirm = proposal.status === 'approved' && proposal.authorityLevel >= AUTHORITY_LEVELS.FINANCIAL_ACTION;
  const decideForms =
    proposal.status === 'pending'
      ? `
<form class="inline" method="post" action="/proposals/${encodeURIComponent(proposal.id)}/approve">
  ${csrfField(csrfToken)}
  <label>Reason <input type="text" name="reason" required></label>
  <button type="submit">Approve${proposal.authorityLevel >= AUTHORITY_LEVELS.FINANCIAL_ACTION ? ' (requires confirm)' : ''}</button>
</form>
<form class="inline" method="post" action="/proposals/${encodeURIComponent(proposal.id)}/reject">
  ${csrfField(csrfToken)}
  <label>Reason <input type="text" name="reason" required></label>
  <button type="submit">Reject</button>
</form>`
      : '';
  const confirmForm = needsConfirm
    ? `
<form method="post" action="/proposals/${encodeURIComponent(proposal.id)}/confirm">
  ${csrfField(csrfToken)}
  <p>This proposal is authority level ${proposal.authorityLevel} and has been approved but not yet executed. Confirm to fire the action.</p>
  <button type="submit">Confirm and execute</button>
</form>`
    : '';

  // The kill switch (docs/futco-ad-mandate-spec.md section 6): surfaced
  // directly on an ad_mandate's own proposal page, only while it's actually
  // live (currentAdMandateStatus, not the possibly-stale folded status, so
  // this never offers to "suspend" a mandate that has already expired).
  const killSwitchForms =
    proposal.type === AD_MANDATE_PROPOSAL_TYPE && currentAdMandateStatus(proposal.payload) === 'active'
      ? `
<h2>Kill switch</h2>
<p>This ad_mandate is active and may be biasing autonomous decisions right now. Suspending or revoking it takes effect on the next check (autonomous decisions always re-check live status, never a cached one).</p>
<form class="inline" method="post" action="/proposals/${encodeURIComponent(proposal.id)}/suspend-mandate">
  ${csrfField(csrfToken)}
  <label>Reason <input type="text" name="reason" required></label>
  <button type="submit">Suspend</button>
</form>
<form class="inline" method="post" action="/proposals/${encodeURIComponent(proposal.id)}/revoke-mandate">
  ${csrfField(csrfToken)}
  <label>Reason <input type="text" name="reason" required></label>
  <button type="submit">Revoke (terminal)</button>
</form>`
      : '';

  const siblingSection =
    siblings.length > 1
      ? `
<h2>Sibling drafts</h2>
<p>These proposals are alternatives for the same outreach opportunity.</p>
<table>
  <thead><tr><th>Id</th><th>Status</th><th>Provider</th><th>Summary</th></tr></thead>
  <tbody>${siblings
    .map(
      (sibling) => `<tr>
        <td><a href="/proposals/${encodeURIComponent(sibling.id)}">${escapeHtml(sibling.id)}</a></td>
        <td>${escapeHtml(sibling.status)}</td>
        <td>${escapeHtml(sibling.proposedBy?.provider ?? '-')}</td>
        <td>${escapeHtml(summarizeProposal(sibling))}</td>
      </tr>`
    )
    .join('\n')}</tbody>
</table>`
      : '';

  return `
${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
${executed ? '<p><strong>Action executed.</strong></p>' : ''}
<dl>
  <dt>id</dt><dd>${escapeHtml(proposal.id)}</dd>
  <dt>type</dt><dd>${escapeHtml(proposal.type)}</dd>
  <dt>authorityLevel</dt><dd>${escapeHtml(proposal.authorityLevel)}</dd>
  <dt>status</dt><dd>${escapeHtml(proposal.status)}</dd>
  <dt>proposedBy</dt><dd>${escapeHtml(JSON.stringify(proposal.proposedBy))}</dd>
  <dt>payload</dt><dd>${escapeHtml(JSON.stringify(proposal.payload))}</dd>
  <dt>correlationId</dt><dd>${escapeHtml(proposal.correlationId)}</dd>
  <dt>createdAt</dt><dd>${escapeHtml(proposal.createdAt)}</dd>
</dl>
${siblingSection}
${preview ? `<h2>Exact message (what would be sent)</h2>\n<pre>${escapeHtml(preview)}</pre>` : ''}
<h2>Causal chain</h2>
${renderChain(chain)}
<h2>Decide</h2>
${decideForms || `<p>Status: ${escapeHtml(proposal.status)}</p>`}
${confirmForm}
${killSwitchForms}`;
}

export function renderOutcomesList(outcomes) {
  const rows = outcomes
    .map(
      (outcome) => `<tr>
        <td>${escapeHtml(outcome.occurredAt)}</td>
        <td>${escapeHtml(outcome.type)}</td>
        <td>${escapeHtml(outcome.correlationId)}</td>
        <td>${escapeHtml(JSON.stringify(outcome.payload))}</td>
      </tr>`
    )
    .join('\n');

  return `
<p>Real-world facts recorded about what actually happened - distinct from and never a substitute for approval Decisions.</p>
<table>
  <thead><tr><th>When</th><th>Type</th><th>correlationId</th><th>Payload</th></tr></thead>
  <tbody>${rows || '<tr><td colspan="4">No outcomes recorded yet.</td></tr>'}</tbody>
</table>`;
}

export function renderExperience(experience) {
  return `
<dl>
  <dt>correlationId</dt><dd>${escapeHtml(experience.correlationId)}</dd>
  <dt>context</dt><dd>${escapeHtml(experience.context)}</dd>
  <dt>role</dt><dd>${escapeHtml(experience.role ?? '-')}</dd>
  <dt>model</dt><dd>${escapeHtml(experience.model ?? '-')}</dd>
  <dt>originatingEvent</dt><dd>[${escapeHtml(experience.originatingEvent.type)}] ${escapeHtml(experience.originatingEvent.id)}</dd>
  <dt>evidence</dt><dd>${experience.evidence.length} item(s)</dd>
  <dt>proposal</dt><dd>${experience.proposal ? escapeHtml(experience.proposal.type) : '-'}</dd>
  <dt>decision</dt><dd>${experience.decision ? escapeHtml(experience.decision.decision ?? experience.decision.status ?? '') : '-'}</dd>
  <dt>action</dt><dd>${experience.action ? escapeHtml(experience.action.type) : '-'}</dd>
  <dt>outcome</dt><dd>${experience.outcome ? escapeHtml(experience.outcome.type) : '-'}</dd>
  <dt>latencyMs</dt><dd>${experience.latencyMs ?? '-'}</dd>
  <dt>costEstimate</dt><dd>${experience.costEstimate ?? '-'}</dd>
</dl>`;
}

function formatRate(rate) {
  return rate === null ? 'n/a (no data)' : `${(rate * 100).toFixed(1)}%`;
}

export function renderMetrics(metrics) {
  const typeRows = Object.entries(metrics.opportunitiesDiscovered.byType)
    .map(([type, count]) => `<li>${escapeHtml(type)}: ${count}</li>`)
    .join('');
  const budgetRows = (metrics.budget ?? [])
    .map((status) =>
      status.unlimited
        ? `<li>${escapeHtml(status.provider)}: unlimited</li>`
        : `<li>${escapeHtml(status.provider)}: spent=${status.settled} allocated=${status.limit} outstanding=${status.outstanding} remaining=${status.remaining}</li>`
    )
    .join('');
  const latencyRows = Object.entries(metrics.latencyByRoleModel)
    .map(([key, ms]) => `<li>${escapeHtml(key)}: ${Math.round(ms)}ms avg</li>`)
    .join('');
  const costRows = Object.entries(metrics.costByRoleModel)
    .map(([key, cost]) => `<li>${escapeHtml(key)}: ${cost}</li>`)
    .join('');

  return `
${metrics.since ? `<p>Since: ${escapeHtml(metrics.since)}</p>` : ''}
<h2>Opportunities discovered</h2>
<p>Total: ${metrics.opportunitiesDiscovered.total}</p>
<ul>${typeRows || '<li>(none)</li>'}</ul>
<h2>Opportunity acceptance</h2>
<p>pursuing=${metrics.opportunityAcceptance.pursuing} no-value=${metrics.opportunityAcceptance.noValue} rate=${formatRate(metrics.opportunityAcceptance.rate)}</p>
<h2>Proposal rejection (human override rate)</h2>
<p>approved=${metrics.proposalRejection.approved} rejected=${metrics.proposalRejection.rejected} rate=${formatRate(metrics.proposalRejection.rate)}</p>
<h2>Outreach funnel</h2>
<p>sent=${metrics.outreach.sent} replied=${metrics.outreach.replied} (${formatRate(metrics.outreach.responseRate)})<br>
meetingsBooked=${metrics.outreach.meetingsBooked} (${formatRate(metrics.outreach.meetingBookedRate)})<br>
dealsWon=${metrics.outreach.dealsWon} (${formatRate(metrics.outreach.dealWinRate)})</p>
<h2>Revenue and cost</h2>
<p>Revenue attributable: ${metrics.revenueAttributable}</p>
<p>Useful opportunities: ${metrics.usefulOpportunityCount}</p>
<p>Cost per useful opportunity: ${metrics.costPerUsefulOpportunity === null ? 'n/a (no cost data recorded yet)' : metrics.costPerUsefulOpportunity}</p>
<h3>Budget status</h3>
<ul>${budgetRows || '<li>(no provider budgets configured)</li>'}</ul>
<h3>Latency by role/model</h3>
<ul>${latencyRows || '<li>(no data)</li>'}</ul>
<h3>Cost by role/model</h3>
<ul>${costRows || '<li>(no cost data recorded yet)</li>'}</ul>
<form method="get" action="/metrics">
  <label>Since <input type="text" name="since" value="${escapeHtml(metrics.since ?? '')}" placeholder="ISO date"></label>
  <button type="submit">Filter</button>
</form>`;
}

const show = (v) => (v === null || v === undefined ? 'n/a' : escapeHtml(v));

// The Pilot summary page (docs/pilot-monitor.md). `summary` is lib/pilot/summary.js buildPilotSummary().
export function renderPilot(summary) {
  if (!summary.available) {
    return `<p>No Pilot metrics sampled yet.${summary.lastDegradedAt ? ` The last attempt failed at ${escapeHtml(summary.lastDegradedAt)}: ${escapeHtml(summary.lastDegradedReason ?? 'unavailable')}.` : ''}</p>`;
  }
  const r = summary.revenue;
  const u = summary.usage;
  const h = summary.health;
  const alarms = Array.isArray(h.billingAlarms) ? h.billingAlarms : [];
  const funnelRows = summary.funnel
    .map((f) => `<tr><td>${escapeHtml(f.key)}</td><td>${show(f.value)}</td><td>${show(f.yesterday)}</td><td>${f.delta === null ? 'n/a' : `${f.delta >= 0 ? '+' : ''}${escapeHtml(f.delta)}`}</td></tr>`)
    .join('');
  const oppRows = summary.opportunities
    .map((o) => `<tr><td>${o.score?.value !== undefined ? o.score.value.toFixed(2) : '?.??'}</td><td><a href="/opportunities/${escapeHtml(o.id)}">${escapeHtml(o.title)}</a></td><td>${escapeHtml(o.type)}</td></tr>`)
    .join('');
  return `
<p>Sampled ${escapeHtml(summary.sampledAt)} (${escapeHtml(summary.sampleAgeMinutes)} min ago)${summary.stale ? ' <span class="error">- STALE, the monitor may be failing</span>' : ''}</p>
<h2>Funnel</h2>
<table><thead><tr><th>Metric</th><th>Now</th><th>~24h ago</th><th>Change</th></tr></thead><tbody>${funnelRows}</tbody></table>
<h2>Usage</h2>
<p>Debates ${show(u.debatesWindow)} (window) / ${show(u.debates7d)} (7d); credits spent ${show(u.creditsSpentWindow)} / ${show(u.creditsSpent7d)}; errors ${show(u.errorsWindow)}</p>
<h2>Revenue</h2>
<p>Packs sold ${show(r.packsSoldWindow)} = $${show(r.packsRevenueUsdWindow)} (7d $${show(r.packsRevenueUsd7d)}); MRR $${show(r.mrrUsd)}; refunds ${show(r.refundsWindow)}; open disputes ${show(r.disputesOpen)}; frozen subscriptions ${show(r.frozenSubscriptions)}</p>
<h2>Health</h2>
<p>Billing alarms: ${alarms.length === 0 ? '0' : escapeHtml(`${alarms.length}: ${alarms.slice(0, 5).map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join('; ')}`)}<br>
Last webhook ${show(h.lastWebhookAgeMinutes)} min ago; last debate ${show(h.lastDebateAgeMinutes)} min ago</p>
<h2>Open Pilot opportunities</h2>
${summary.opportunities.length === 0 ? '<p>(none)</p>' : `<table><thead><tr><th>Score</th><th>Title</th><th>Type</th></tr></thead><tbody>${oppRows}</tbody></table>`}`;
}

// CORP-GROWTH-05b: customer-acquisition dashboard. Read-only except for the pause kill switch; approvals and
// confirmations still happen ONLY on the existing proposal pages (no alternate endpoint). Resume is CLI-only.
const usd = (micro) => (typeof micro === 'number' ? `$${(micro / 1e6).toFixed(2)}` : 'n/a');
export function renderGrowth(campaigns, { csrfToken, error, enabled } = {}) {
  if (!enabled) return '<p>Customer acquisition is <strong>disabled</strong> for this instance (<code>acquisition.enabled</code> is not true). No paid or external action can run.</p>';
  if (campaigns.length === 0) return '<p>No campaigns configured.</p>';
  return `${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}` + campaigns.map(({ report, ledger, pending }) => {
    const c = report.counts;
    return `
<h2>${escapeHtml(report.campaignId)} ${report.paused ? `<span class="error">PAUSED: ${escapeHtml(report.pauseReason ?? '')}</span>` : ''}</h2>
<p>mode ${escapeHtml(ledger.mode ?? 'n/a')}; activated ${escapeHtml(ledger.activated)}${ledger.activated && !ledger.policyCurrent ? ' <span class="error">(STALE: policy changed since approval)</span>' : ''}; cohort (accepted sends) ${escapeHtml(report.cohortSize)}</p>
<h3>Ledger</h3>
<p>approved cap ${usd(ledger.approvedCapMicrousd)}; committed ${usd(ledger.committedMicrousd)}; reserved ${usd(ledger.reservedMicrousd)}; remaining ${usd(ledger.remainingMicrousd)}; unknown charges ${escapeHtml(ledger.unknownCharges)}; cost per activated user ${report.spend.costPerActivatedUserMicrousd === 'n/a' ? 'n/a' : usd(report.spend.costPerActivatedUserMicrousd)}</p>
<h3>Funnel (approved is not delivered is not activated)</h3>
<table><thead><tr><th>discovered</th><th>eligible</th><th>qualified</th><th>approved</th><th>attempted</th><th>accepted</th><th>delivered</th><th>replies</th><th>opt-outs</th><th>bounces (hard)</th><th>complaints</th><th>registrations</th><th>activated</th><th>retained 7d</th><th>paid</th></tr></thead>
<tbody><tr>${[c.discovered, c.eligible, c.qualified, c.approved, c.attempted, c.accepted, c.delivered, c.replies, c.optOuts, c.hardBounces, c.complaints, c.attributableRegistrations, c.activatedUsers, c.retainedUsers, c.paidConversions].map((v) => `<td>${escapeHtml(v)}</td>`).join('')}</tr></tbody></table>
${c.unresolvedSends > 0 ? `<p class="error">${escapeHtml(c.unresolvedSends)} send(s) with an unresolved outcome block further sends - resolve on the CLI.</p>` : ''}
<p>Unattributed traffic: ${escapeHtml(Object.keys(report.unattributedByKind).length ? JSON.stringify(report.unattributedByKind) : 'none')}${report.integrity.telemetryReceived ? '' : ' - no product telemetry received yet, so outcome figures are unmeasured, not zero'}. Small cohorts are directional only.</p>
<h3>Pending decisions</h3>
${pending.length === 0 ? '<p>(none)</p>' : `<ul>${pending.map((p) => `<li><a href="/proposals/${encodeURIComponent(p.id)}">${escapeHtml(p.type)} ${escapeHtml(p.id)}</a> (${escapeHtml(p.status)})</li>`).join('')}</ul>`}
${report.paused ? '<p>Resume is a deliberate CLI action (<code>growth resume</code>).</p>' : `<form class="inline" method="post" action="/growth/${encodeURIComponent(report.campaignId)}/pause">
  ${csrfField(csrfToken)}
  <label>Reason <input type="text" name="reason" required></label>
  <button type="submit">Pause campaign (kill switch)</button>
</form>`}`;
  }).join('\n');
}
