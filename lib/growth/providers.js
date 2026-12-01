// CORP-GROWTH-02a: provider interface and the ONLY sanctioned way to call one.
//
// A provider object offers: id, billing ('free'|'prepaid'|'per-call-max'), estimateMaxCostMicrousd(op, args),
// getPriceQuote(op) (paid only), and operation methods discoverCompanies / findContact / verifyAddress returning
// { value, actualCostMicrousd? }. `runProviderOperation` reserves worst-case cost BEFORE invoking, settles after,
// treats an ambiguous failure as an unknown charge, and records failures. It never calls a provider that the ledger
// refused. Adapters must never be invoked directly by campaign code.
import { appendEvent } from '../events/store.js';
import { deriveIdempotencyKey, reserveSpend, settleSpend } from './ledger.js';
import { isMicrousd } from './campaignPolicy.js';

export const PROVIDER_OPERATIONS = Object.freeze(['discoverCompanies', 'findContact', 'verifyAddress', 'modelCall', 'send']);

function record(dataDir, campaignId, type, payload) {
  return appendEvent(dataDir, { type, source: 'growth.provider', subject: { type: 'campaign', id: campaignId }, payload, correlationId: `campaign:${campaignId}` });
}

export async function runProviderOperation({ dataDir, instanceConfig, provider, campaignId, operation, args = {}, intentRef, now = new Date() }) {
  if (!PROVIDER_OPERATIONS.includes(operation) || typeof provider?.[operation] !== 'function') throw new Error(`Provider does not support ${operation}`);
  if (typeof intentRef !== 'string' || intentRef === '') throw new Error('intentRef is required (it keys idempotency)');

  const maxMicrousd = provider.estimateMaxCostMicrousd?.(operation, args);
  if (!isMicrousd(maxMicrousd)) return { ok: false, refused: { code: 'unknown-cost', reason: 'provider gave no reliable maximum cost' } };

  const reservation = await reserveSpend(dataDir, instanceConfig, {
    campaignId, providerId: provider.id, operation, maxMicrousd,
    idempotencyKey: deriveIdempotencyKey(campaignId, `${provider.id}:${operation}`, intentRef),
    priceQuote: maxMicrousd > 0 ? provider.getPriceQuote?.(operation) : undefined
  }, { now });
  if (!reservation.granted) return { ok: false, refused: reservation };
  if (reservation.replayed && reservation.state !== 'reserved') {
    return { ok: false, refused: { code: 'already-attempted', reason: `this operation already ran (${reservation.state}); not repeating a paid call` } };
  }

  let result;
  try {
    result = await provider[operation](args);
  } catch (error) {
    // Only an adapter that vouches the call failed before any charge (notCharged) lets us settle at zero.
    // Anything else is ambiguous: worst case stays reserved until a human resolves it.
    const notCharged = error?.notCharged === true;
    await settleSpend(dataDir, { reservationId: reservation.reservationId, actualMicrousd: notCharged ? 0 : undefined });
    record(dataDir, campaignId, 'growth.provider.failed', { providerId: provider.id, operation, reservationId: reservation.reservationId, ambiguous: !notCharged, message: String(error?.message ?? error).slice(0, 200) });
    return { ok: false, failed: true, ambiguous: !notCharged };
  }

  const actual = result?.actualCostMicrousd;
  await settleSpend(dataDir, { reservationId: reservation.reservationId, actualMicrousd: actual === undefined ? (maxMicrousd === 0 ? 0 : undefined) : actual });
  record(dataDir, campaignId, 'growth.provider.completed', { providerId: provider.id, operation, reservationId: reservation.reservationId, actualMicrousd: actual ?? null });
  return { ok: true, value: result?.value, actualMicrousd: actual ?? null };
}
