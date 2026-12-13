export const endpointCosts = Object.freeze({
  search_events: 1,
  get_event_listings: 1,
  get_market_batch: 1,
  get_event_demand: 1,
  get_events_sold_sample: 1
});

export function emptyLedger() {
  return { version: 1, remaining: null, blockedUntil: 0, days: {}, endpoints: {} };
}

function validCredits(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function spendableCredits(ledger, policy, timestamp = Date.now()) {
  if (timestamp < ledger.blockedUntil) return 0;
  const date = new Date(timestamp).toISOString().slice(0, 10);
  const month = date.slice(0, 7);
  const monthUsed = Object.entries(ledger.days)
    .filter(([day]) => day.startsWith(month))
    .reduce((total, [, spend]) => total + spend, 0);
  return Math.max(0, Math.min(policy.daily - (ledger.days[date] ?? 0),
    policy.monthly - monthUsed, (ledger.remaining ?? policy.initial) - policy.reserve));
}

// Per-endpoint consecutive failures persist across workflow runs. The
// shared cooldown also prevents a different endpoint spending credits
// during an outage. Authentication/credit errors need operator review.
export function failureDelayMs(status, failures, retryAfter = 0) {
  const minimum = [401, 402, 403].includes(status) ? 86400000
    : status === 429 ? Math.min(3600000, 60000 * 2 ** Math.min(6, failures - 1))
    : Math.min(3600000, 300000 * 2 ** Math.min(4, failures - 1));
  return Math.max(minimum, Number.isSafeInteger(retryAfter) && retryAfter >= 0 ? retryAfter : 0);
}

export function createBudgetedRequest({
  ledger, policy, persist, transport, now = Date.now, trustHeaders = false, watch = false
}) {
  if (ledger.version !== 1 || !ledger.days || !ledger.endpoints
    || !Object.entries(ledger.days).every(([day, amount]) =>
      /^\d{4}-\d{2}-\d{2}$/.test(day) && validCredits(amount))
    || !Object.values(ledger.endpoints).every(usage => usage
      && ['estimated', 'actual', 'accounted', 'unverified'].every(key => validCredits(usage[key])))
    || (ledger.failures !== undefined && (!ledger.failures || typeof ledger.failures !== 'object'
      || Array.isArray(ledger.failures) || !Object.entries(ledger.failures).every(([key, n]) =>
        Object.hasOwn(endpointCosts, key) && validCredits(n) && n <= 20)))
    || !validCredits(ledger.blockedUntil)
    || (ledger.remaining !== null && !validCredits(ledger.remaining))
    || !['initial', 'daily', 'monthly', 'reserve'].every(key => validCredits(policy[key]))) {
    throw new Error('Invalid TicketSwap credit configuration');
  }

  let queue = Promise.resolve();
  let storageFailed = false;
  const pending = new Map();
  const cache = new Map();

  async function save() {
    try {
      await persist(ledger);
    } catch {
      storageFailed = true;
      throw new Error('Could not save TicketSwap credit usage');
    }
  }

  async function run(endpoint, params, key, cost) {
    const timestamp = now();
    const saved = cache.get(key);
    if (saved && timestamp < saved.expiresAt) return saved.value;
    cache.delete(key);
    if (storageFailed) throw new Error('TicketSwap credit storage unavailable');
    if (timestamp < ledger.blockedUntil) throw new Error('TicketSwap checks temporarily paused');

    const date = new Date(timestamp).toISOString().slice(0, 10);
    const remaining = ledger.remaining ?? policy.initial;
    if (spendableCredits(ledger, policy, timestamp) < cost) {
      throw new Error('TicketSwap credit budget exhausted');
    }

    // Persist the conservative debit before issuing a request. An interrupted
    // run consumes its estimate even if the final charge is unavailable.
    ledger.remaining = remaining - cost;
    ledger.days[date] = (ledger.days[date] ?? 0) + cost;
    const usage = ledger.endpoints[endpoint] ??= {
      estimated: 0, actual: 0, accounted: 0, unverified: 0
    };
    usage.estimated += cost;
    usage.accounted += cost;
    usage.unverified += 1;
    await save();

    let feedback;
    let value;
    let failure;
    try {
      value = await transport(endpoint, params, response => { feedback = response; });
    } catch (error) {
      failure = error;
    }

    const charged = trustHeaders && validCredits(feedback?.charged) ? feedback.charged : null;
    if (charged !== null) {
      usage.actual += charged;
      usage.unverified -= 1;
      usage.accounted += charged - cost;
      ledger.days[date] += charged - cost;
      ledger.remaining = Math.max(0, remaining - charged);
    }
    if (trustHeaders && validCredits(feedback?.remaining)) {
      // Explicit funding changes require an operator reconciliation.
      ledger.remaining = Math.min(ledger.remaining, feedback.remaining);
    }
    if (feedback?.status === 402) ledger.remaining = 0;
    const failures = ledger.failures?.[endpoint] ?? 0;
    if (failure) {
      ledger.failures ??= {};
      ledger.failures[endpoint] = Math.min(20, failures + 1);
      const delay = failureDelayMs(feedback?.status, ledger.failures[endpoint], feedback?.retryAfterMs);
      ledger.blockedUntil = Math.max(ledger.blockedUntil, Math.min(Number.MAX_SAFE_INTEGER, now() + delay));
    } else if (failures) {
      delete ledger.failures[endpoint];
    }
    if (failure || failures || charged !== null || (trustHeaders && validCredits(feedback?.remaining))) {
      await save();
    }
    if (failure) throw failure;

    cache.set(key, { value, expiresAt: now() + 5 * 60000 });
    return value;
  }

  return function request(endpoint, params) {
    if (!Object.hasOwn(endpointCosts, endpoint) || (!watch && !['search_events', 'get_event_listings'].includes(endpoint))) {
      return Promise.reject(new Error('Unsupported TicketSwap endpoint'));
    }
    const key = JSON.stringify([endpoint, Object.entries(params).sort(([a], [b]) => a.localeCompare(b))]);
    if (pending.has(key)) return pending.get(key);
    const operation = queue.then(() => run(endpoint, params, key, endpointCosts[endpoint]))
      .finally(() => pending.delete(key));
    pending.set(key, operation);
    queue = operation.catch(() => {});
    return operation;
  };
}
