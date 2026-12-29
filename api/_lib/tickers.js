import { cached, TTL } from './cache.js';
import { secGet } from './sec.js'; // the shared clock and its retries

// ticker -> issuer CIK via SEC's official mapping (cached 1 day)
export function tickerMap() {
  return cached('company_tickers', TTL.DAY_1, async () => {
    const { data } = await secGet('https://www.sec.gov/files/company_tickers.json');
    const map = new Map();
    for (const row of Object.values(data)) {
      map.set(String(row.ticker).toUpperCase(), String(row.cik_str));
    }
    return map;
  });
}

export async function tickerToCik(ticker) {
  const map = await tickerMap();
  const t = ticker.toUpperCase();
  return map.get(t) || map.get(t.replace('-', '')) || null;
}
