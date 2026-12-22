/** A stock looked up within this time is not due again. */
const REFRESH_AFTER_MS = 18 * 3600_000;

/**
 * Stocks to look up next: prioritised ones first, then the longest since the
 * last ATTEMPT, then the largest.
 *
 * The queue used to be ordered by the age of the stored result. A stock without
 * usable data keeps its old result whatever the lookup returns, so about 4,200
 * of them stayed at the front for good and took four of five lookups per run
 * while usable valuations went without a refresh for weeks.
 */
export function refreshQueue<T extends { ticker: string; marketCap?: number }>(
  stocks: readonly T[], attempts: Readonly<Record<string, number>>, priorities: ReadonlySet<string>, now: number, force = false,
): T[] {
  const last = (s: T) => attempts[s.ticker] ?? 0;
  return stocks.filter(s => force || now - last(s) > REFRESH_AFTER_MS)
    .sort((a, b) => Number(priorities.has(b.ticker)) - Number(priorities.has(a.ticker)) || last(a) - last(b) || (b.marketCap ?? 0) - (a.marketCap ?? 0));
}
