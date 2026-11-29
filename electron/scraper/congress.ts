import type { PoliticianTrade } from '../../src/types';
import { utcDateMs } from '../../src/lib/utcDate';
import { isValidTicker, canonicalTicker } from './util';

/**
 * Congressional trades (STOCK Act Periodic Transaction Reports) from the two
 * primary sources, the House Clerk (house.ts) and the Senate eFD site
 * (senate.ts): shared types, amount/date parsing and the mapping to scoring
 * trades. Reports filed in the last CONGRESS_LOOKBACK_DAYS are read once each
 * (read ledger), newest first; a report the time budget leaves unread is read
 * by the next run.
 */

export const CONGRESS_LOOKBACK_DAYS = 90;
/** Neither site requires a contact address; the header names the reader. */
export const CONGRESS_USER_AGENT = 'insider-whale-terminal (STOCK Act PTR reader)';

export type Chamber = 'House' | 'Senate';

/** One report the ledger records once it was read (with or without trades). */
export interface CongressReportRead {
  reportId: string;
  chamber: Chamber;
  filedDate: string; // YYYY-MM-DD
}

/** Returns the subset of `reportIds` an earlier run already read. */
export type CongressReadLookup = (reportIds: string[]) => Set<string>;

export interface ChamberResult {
  trades: PoliticianTrade[];
  read: CongressReportRead[];
  /** Reports filed in the lookback window that no earlier run had read. */
  due: number;
}

// ── Amounts and dates ─────────────────────────────────────────────────────

const RANGE_MIDPOINTS: ReadonlyArray<{ lo: number; mid: number }> = [
  { lo: 1_001, mid: 8_000 },
  { lo: 15_001, mid: 32_500 },
  { lo: 50_001, mid: 75_000 },
  { lo: 100_001, mid: 175_000 },
  { lo: 250_001, mid: 375_000 },
  { lo: 500_001, mid: 750_000 },
];
/** Every bracket above $1M scores as one band. */
const OVER_MILLION_MID = 1_250_000;

/**
 * USD value of a disclosed amount: a bracket ("$1,001 - $15,000") maps to its
 * midpoint, an exact amount ("$344.99") to itself. 0 when unreadable.
 */
export function disclosedAmount(label: string): number {
  const n = (s: string) => Number(s.replace(/,/g, ''));
  const text = label.replace(/\s+/g, ' ').trim();
  let m = /^\$([\d,]+(?:\.\d+)?) ?- ?\$([\d,]+(?:\.\d+)?)$/.exec(text);
  if (m) {
    const low = n(m[1]);
    if (low >= 1_000_000) return OVER_MILLION_MID;
    return RANGE_MIDPOINTS.find((r) => Math.abs(r.lo - low) <= 2)?.mid ?? Math.round((low + n(m[2])) / 2);
  }
  m = /^Over \$([\d,]+)$/i.exec(text);
  if (m) return n(m[1]) >= 1_000_000 ? OVER_MILLION_MID : n(m[1]);
  m = /^\$([\d,]+(?:\.\d+)?)$/.exec(text);
  return m ? n(m[1]) : 0;
}

/** MM/DD/YYYY (or M/D/YYYY) as filed → YYYY-MM-DD; '' when not a real date. */
export function usDate(text: string): string {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text.trim());
  if (!m) return '';
  const ymd = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return utcDateMs(ymd) !== null ? ymd : '';
}

export interface FiledTransaction {
  chamber: Chamber;
  politician: string;
  filedDate: string; // YYYY-MM-DD
  ticker: string | null;
  transactionType: 'buy' | 'sell' | null; // null: exchange or unknown
  transactionDate: string; // MM/DD/YYYY as filed
  amount: string;
}

/** A filed row as a scoring trade; null when it is not a listed-symbol buy or sell. */
export function toPoliticianTrade(row: FiledTransaction, scrapedAt: string): PoliticianTrade | null {
  if (!row.ticker || !row.transactionType || !isValidTicker(row.ticker)) return null;
  const tradeDate = usDate(row.transactionDate);
  const traded = utcDateMs(tradeDate), filed = utcDateMs(row.filedDate);
  if (traded === null || filed === null || traded > filed) return null;
  const amountMidpoint = disclosedAmount(row.amount);
  if (!(amountMidpoint > 0)) return null;
  return {
    politician: row.politician,
    chamber: row.chamber,
    party: '',
    ticker: canonicalTicker(row.ticker),
    transactionType: row.transactionType,
    amountMidpoint,
    tradeDate,
    disclosureDate: row.filedDate,
    daysToDisclose: Math.round((filed - traded) / 86_400_000),
    scrapedAt,
    source: row.chamber === 'House' ? 'house' : 'senate',
  };
}

/** Summary issue for a chamber run; undefined when everything due was read. */
export function chamberIssue(chamber: Chamber, due: number, read: number, failed: number, deferred: number, noTransactions: number, lastError: string): string | undefined {
  const parts: string[] = [];
  if (failed) parts.push(`${failed} failed${lastError ? ` (${lastError})` : ''}`);
  if (deferred) parts.push(`${deferred} deferred to the next run`);
  if (noTransactions) parts.push(`${noTransactions} without readable transactions (paper/scanned)`);
  return parts.length ? `${chamber}: ${read}/${due} new reports read; ${parts.join(', ')}` : undefined;
}
