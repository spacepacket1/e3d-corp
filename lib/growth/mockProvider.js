// Deterministic mock provider for development and tests. No network, no real data.
export function createMockProvider({ id = 'mock-enrich', billing = 'per-call-max', costMicrousd = 1_000_000, companies = [], contacts = {}, verification = {}, failOn = {}, now = () => new Date() } = {}) {
  const calls = [];
  const maybeFail = (op) => {
    const mode = failOn[op];
    if (mode === 'throw') throw new Error(`${op} failed`);
    if (mode === 'notCharged') throw Object.assign(new Error(`${op} rejected before charge`), { notCharged: true });
  };
  return {
    id, billing, calls,
    estimateMaxCostMicrousd: (op) => (billing === 'free' ? 0 : costMicrousd),
    getPriceQuote: () => ({ asOf: now().toISOString(), ttlSeconds: 300 }),
    async discoverCompanies(args) { calls.push(['discoverCompanies', args]); maybeFail('discoverCompanies'); return { value: companies, actualCostMicrousd: billing === 'free' ? 0 : costMicrousd }; },
    async findContact(args) { calls.push(['findContact', args]); maybeFail('findContact'); return { value: contacts[args.companyDomain] ?? null, actualCostMicrousd: billing === 'free' ? 0 : costMicrousd }; },
    async verifyAddress(args) { calls.push(['verifyAddress', args]); maybeFail('verifyAddress'); return { value: verification[args.email] ?? { status: 'unknown' }, actualCostMicrousd: billing === 'free' ? 0 : costMicrousd }; }
  };
}
