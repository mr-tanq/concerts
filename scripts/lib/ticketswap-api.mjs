const BASE =
  "https://api.parse.bot/scraper/4a34adf3-5a3c-4e01-ad98-1cc9204d5dbd";

import { endpointCosts } from './ticketswap-budget.mjs';

function creditHeader(headers, name) {
  const value = headers?.get(name);
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

// Retry-After accepts delta-seconds and HTTP dates. Do not truncate a
// provider's requested delay; invalid or unsafe values are ignored.
export function retryAfterMs(value, now = Date.now()) {
  if (typeof value !== 'string') return 0;
  const raw = value.trim();
  if (/^\d+$/.test(raw)) {
    const ms = Number(raw) * 1000;
    return Number.isSafeInteger(ms) && ms <= Number.MAX_SAFE_INTEGER - now ? ms : 0;
  }
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(raw)) return 0;
  const date = Date.parse(raw);
  return Number.isSafeInteger(date) ? Math.max(0, date - now) : 0;
}

export async function ticketSwapRequest(endpoint, params, onResponse = () => {}, { watch = false } = {}) {
  if (!Object.hasOwn(endpointCosts, endpoint)) {
    throw new Error("Unsupported TicketSwap endpoint");
  }

  const legacy = ['search_events', 'get_event_listings'].includes(endpoint);
  if (!legacy && !watch) throw new Error('TicketSwap watch endpoints are disabled');
  const key = process.env.PARSE_API_KEY;
  if (!key) throw new Error("Missing PARSE_API_KEY");

  const url = new URL(`${BASE}/${endpoint}`);
  if (!legacy) {
    for (const [name, value] of Object.entries(params)) {
      url.searchParams.set(name, typeof value === 'object' ? JSON.stringify(value) : String(value));
    }
  }
  let response;
  try {
    response = await fetch(url.href, {
      method: legacy ? "POST" : "GET",
      redirect: "error",
      headers: {
        "X-API-Key": key,
        "Content-Type": "application/json"
      },
      ...(legacy ? { body: JSON.stringify(params) } : {}),
      signal: AbortSignal.timeout(60000)
    });
  } catch (error) {
    throw new Error(`TicketSwap ${endpoint}: ${error?.name === "TimeoutError" ? "request timed out" : "network request failed"}`);
  }

  onResponse({
    status: response.status,
    charged: creditHeader(response.headers, 'X-Credits-Charged'),
    remaining: creditHeader(response.headers, 'X-Credits-Remaining'),
    retryAfterMs: retryAfterMs(response.headers?.get('Retry-After'))
  });

  if (!response.ok) {
    let details = "";
    try {
      const body = await response.json();
      const error = body?.error;
      if (typeof error?.kind === "string" && /^[a-z0-9_]{1,60}$/i.test(error.kind)) {
        details += `, ${error.kind}`;
      }
      if (Number.isInteger(error?.upstream_status_code)) {
        details += `, upstream HTTP ${error.upstream_status_code}`;
      }
    } catch {}
    throw new Error(`TicketSwap ${endpoint}: HTTP ${response.status}${details}`);
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error(`TicketSwap ${endpoint}: invalid JSON response`);
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error(`TicketSwap ${endpoint}: invalid response`);
  }
  if ("status" in result || "data" in result) {
    if (result.status !== "success" || result.data == null) {
      throw new Error(`TicketSwap ${endpoint}: unsuccessful response`);
    }
    return result.data;
  }
  if ("error" in result) throw new Error(`TicketSwap ${endpoint}: unsuccessful response`);
  return result;
}
