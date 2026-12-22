import { normalizeInsiderName, type RawInsiderTrade } from '../types';

/** SEC owner numbers (CIKs) on a row: from the filing itself, or from OpenInsider's insider link. */
function ownerCiks(t: RawInsiderTrade): string[] {
  if (t.reportingOwners?.length) return t.reportingOwners.map(o => o.cik).filter(Boolean);
  const linked = /\/insider\/[^/]+\/0*(\d+)\/?$/.exec(t.insiderUrl ?? '');
  return linked ? [linked[1]] : [];
}

/**
 * The buying party behind each trade, aligned with `trades`; '' when unnamed.
 *
 * One party can appear under several names: Sardar Biglari files alone and as
 * "BIGLARI CAPITAL CORP. / BIGLARI, SARDAR / LION FUND, L.P.". Counted by name,
 * that was a two-insider cluster. Rows of one ticker that share a name or an
 * SEC owner number are one party. Equal amounts alone prove nothing: employees
 * in a purchase plan buy the same number of shares on the same day.
 */
export function buyerKeys(trades: readonly RawInsiderTrade[]): string[] {
  const parent = new Map<string, string>();
  const root = (id: string): string => {
    let at = id;
    while (parent.has(at)) at = parent.get(at)!;
    return at;
  };
  const ids = trades.map(t => {
    const name = normalizeInsiderName(t.insiderName);
    return name ? [`name:${name}`, ...ownerCiks(t).map(cik => `cik:${cik}`)].map(id => `${t.ticker}|${id}`) : [];
  });
  for (const [first, ...rest] of ids) for (const id of rest) {
    const a = root(first), b = root(id);
    if (a !== b) parent.set(b, a);
  }
  return ids.map(([first]) => first ? root(first) : '');
}
