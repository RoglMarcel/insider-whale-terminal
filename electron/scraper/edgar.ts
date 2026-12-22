import { scopedFetch } from './cancellation';
import type { BrowserContext } from 'playwright';
import { XMLParser } from 'fast-xml-parser';
import type { RawInsiderTrade } from '../../src/types';
import { createRequestPacer, retryTransient, SourceHttpError } from './reliability';
import { cleanText, isValidTicker, canonicalTicker } from './util';
import { withoutZone } from '../../src/lib/utcDate';
import { SEC_USER_AGENT } from './sellside';
import { marketInstant } from '../marketSchedule';

/**
 * SEC EDGAR — Form 4 straight from the authoritative source.
 *
 * Discovery: EDGAR full-text search (efts.sec.gov) lists EVERY Form 4 / 4/A by
 * file date — its totals equal the SEC daily form index (verified 2026-11-25:
 * 530, 2026-11-27: 250). The "latest 100" Atom feed it replaces covered about
 * 47 filings (~4 hours) per run out of ~530–650 per business day.
 *
 * Reading: one request per filing — the full submission `.txt` carries the
 * exact acceptance time and the ownership XML (structured roles, exact
 * share/price values, the 10b5-1 checkbox). Filings already read are skipped
 * via the persisted read ledger, so each run reads only new filings, newest
 * file date first; whatever the budget leaves is read by the next run.
 *
 * SEC fair access: declared User-Agent with a contact address and at most 10
 * requests/second (paced below that).
 */

const EFTS_URL = 'https://efts.sec.gov/LATEST/search-index';
/** Calendar days of file dates searched per run (today in New York first). */
const LOOKBACK_DAYS = 7;
const EFTS_PAGE_SIZE = 100; // fixed by EFTS
const EFTS_MAX_WINDOW = 10_000; // from + size limit of the search index
const CONCURRENCY = 4;
const TOTAL_BUDGET_MS = 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const pace = createRequestPacer(150); // one shared queue for all EDGAR workers (~6.7 req/s)
const xml = new XMLParser({ ignoreAttributes: false, parseTagValue: false });

type ReadSec = (url: string) => Promise<string>;
function createSecReader(deadline: number): ReadSec {
  let blocked: Error | null = null;
  return (url) => retryTransient(async () => {
    await pace();
    if (blocked) throw blocked;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('EDGAR request budget exhausted');
    const res = await scopedFetch(url, {
      headers: { 'User-Agent': SEC_USER_AGENT, 'Accept-Encoding': 'gzip, deflate' },
      signal: AbortSignal.timeout(Math.min(FETCH_TIMEOUT_MS, remaining)),
    });
    if (!res.ok) {
      const error = new SourceHttpError(res.status, res.headers.get('retry-after'));
      await res.body?.cancel();
      // Stop the whole source on an access denial or rate limit. Waiting for
      // the next scrape is safer than each worker hammering the same block.
      if (res.status === 403 || res.status === 429) blocked = error;
      throw error;
    }
    return res.text();
  });
}

function asArray<T>(v: T | T[] | undefined | null): T[] {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function isTrue(v: unknown): boolean {
  return v === '1' || v === 'true' || v === 1 || v === true;
}

/** Form 4 XML wraps scalars: <transactionShares><value>50000</value></transactionShares>. */
function numVal(node: any): number | undefined {
  const raw = node?.value ?? node;
  if (raw == null || typeof raw === 'object') return undefined;
  const n = parseFloat(String(raw));
  return Number.isFinite(n) ? n : undefined;
}

function strVal(node: any): string {
  const raw = node?.value ?? node;
  return raw == null || typeof raw === 'object' ? '' : String(raw).trim();
}

interface FilingRef {
  cik: string;
  accession: string; // with dashes
  indexUrl: string;
  filingDate?: string;
  revisionAt?: string;
}

/** One filing the read ledger records once its document was read and mapped. */
export interface EdgarFilingRead {
  accession: string; // with dashes
  filingDate: string; // YYYY-MM-DD (EDGAR file date)
}

/** Returns the subset of `accessions` already read by an earlier run. */
export type EdgarReadLookup = (accessions: string[]) => Set<string>;

export interface EdgarScrapeResult {
  trades: RawInsiderTrade[];
  /** Filings read and mapped this run (with or without purchases). */
  read: EdgarFilingRead[];
  /** Filings in the lookback window that no earlier run had read. */
  due: number;
}

export interface EftsPage {
  total: number;
  filings: FilingRef[];
}

/** Parse one EDGAR full-text-search page (forms=4 covers 4 and 4/A). */
export function parseEftsPage(json: unknown): EftsPage {
  const hits = (json as { hits?: { total?: { value?: unknown }; hits?: unknown } })?.hits;
  const total = hits?.total?.value;
  if (typeof total !== 'number' || !Array.isArray(hits?.hits)) throw new Error('EDGAR full-text search returned an invalid page');
  const filings: FilingRef[] = [];
  for (const hit of hits.hits as { _source?: { adsh?: unknown; ciks?: unknown; file_date?: unknown; form?: unknown } }[]) {
    const src = hit?._source;
    const accession = String(src?.adsh ?? '');
    const cik = String(Array.isArray(src?.ciks) ? src.ciks[0] ?? '' : '').replace(/^0+/, '');
    const filingDate = String(src?.file_date ?? '');
    const form = String(src?.form ?? '').toUpperCase();
    if (!/^\d{10}-\d{2}-\d{6}$/.test(accession) || !/^\d+$/.test(cik) || !/^\d{4}-\d{2}-\d{2}$/.test(filingDate)) {
      throw new Error(`EDGAR full-text search hit is unreadable: ${JSON.stringify(src).slice(0, 200)}`);
    }
    if (form !== '4' && form !== '4/A') continue;
    filings.push({
      cik,
      accession,
      indexUrl: `https://www.sec.gov/Archives/edgar/data/${cik}/${accession.replace(/-/g, '')}/${accession}-index.htm`,
      filingDate,
    });
  }
  return { total, filings };
}

/**
 * Split a full submission `.txt` into its acceptance instant and ownership
 * XML. EDGAR writes ACCEPTANCE-DATETIME as New York wall-clock time.
 */
export function parseSubmission(text: string): { acceptedAt: string; ownershipXml: string } {
  const accepted = /<ACCEPTANCE-DATETIME>(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(text);
  if (!accepted) throw new Error('EDGAR submission has no acceptance time');
  const [, y, mo, d, h, mi, s] = accepted;
  const acceptedAt = new Date(marketInstant(`${y}-${mo}-${d}`, `${h}:${mi}`).getTime() + Number(s) * 1000).toISOString();
  const ownershipXml = [...text.matchAll(/<XML>([\s\S]*?)<\/XML>/g)].map((m) => m[1].trim()).find((doc) => doc.includes('<ownershipDocument'));
  if (!ownershipXml) throw new Error('EDGAR filing has no readable ownership document');
  return { acceptedAt, ownershipXml };
}

/** File dates to search, today in New York first. */
export function lookbackDates(now: number, days = LOOKBACK_DAYS): string[] {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const base = Date.parse(`${today}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) => new Date(base - i * 86_400_000).toISOString().slice(0, 10));
}

/** Every Form 4 / 4/A filed on `day`, de-duplicated by accession. */
async function discoverDay(read: ReadSec, day: string): Promise<FilingRef[]> {
  const filings = new Map<string, FilingRef>();
  for (let from = 0; ; from += EFTS_PAGE_SIZE) {
    const page = parseEftsPage(JSON.parse(await read(`${EFTS_URL}?forms=4&dateRange=custom&startdt=${day}&enddt=${day}&from=${from}`)));
    if (page.total > EFTS_MAX_WINDOW) throw new Error(`EDGAR full-text search lists ${page.total} filings on ${day}; more than the ${EFTS_MAX_WINDOW} it can page`);
    for (const filing of page.filings) if (!filings.has(filing.accession)) filings.set(filing.accession, filing);
    if (from + EFTS_PAGE_SIZE >= page.total) break;
  }
  return [...filings.values()];
}

/** Map one parsed ownershipDocument into trades (open-market purchases only). */
export function mapOwnershipDocument(doc: any, ref: FilingRef): RawInsiderTrade[] {
  const od = doc?.ownershipDocument;
  if (!od) return [];

  const issuer = asArray(od.issuer)[0];
  const rawTicker = strVal(issuer?.issuerTradingSymbol);
  if (!isValidTicker(rawTicker) || rawTicker.toUpperCase() === 'NONE') return [];
  const ticker = canonicalTicker(rawTicker);
  const companyName = cleanText(strVal(issuer?.issuerName)) || undefined;

  const reportingOwners = asArray(od.reportingOwner).map(owner => {
    const rel = owner?.reportingOwnerRelationship ?? {};
    const parts: string[] = [];
    const title = cleanText(strVal(rel.officerTitle));
    if (title) parts.push(title);
    else if (isTrue(rel.isOfficer)) parts.push('Officer');
    if (isTrue(rel.isDirector)) parts.push('Dir');
    if (isTrue(rel.isTenPercentOwner)) parts.push('10%');
    return { cik: strVal(owner?.reportingOwnerId?.rptOwnerCik).replace(/^0+/, ''),
      name: cleanText(strVal(owner?.reportingOwnerId?.rptOwnerName)) || 'Unknown',
      role: parts.join(', ') || 'Other' };
  });
  const accession = ref.accession.replace(/-/g, '');
  const amendment = strVal(od.documentType).toUpperCase() === '4/A';
  const trades: RawInsiderTrade[] = [];
  // XML rows belong to the joint report; owner attribution is not encoded per row.
  // Keep all owners as provenance, but never multiply the transaction by owner count.
  for (const [filingRow, tx] of asArray(od.nonDerivativeTable?.nonDerivativeTransaction).entries()) {
    const code = strVal(tx?.transactionCoding?.transactionCode).toUpperCase();
    if (code !== 'P' && !amendment) continue;
    const acquired = strVal(tx?.transactionAmounts?.transactionAcquiredDisposedCode).toUpperCase();
    if (code === 'P' && acquired && acquired !== 'A') continue;
    const shares = numVal(tx?.transactionAmounts?.transactionShares) ?? 0;
    const price = numVal(tx?.transactionAmounts?.transactionPricePerShare);
    if (!(shares > 0) || !Number.isFinite(shares)) continue;
    trades.push({ ticker, companyName,
      insiderName: reportingOwners.map(o => o.name).sort().join(' / ') || 'Unknown',
      role: [...new Set(reportingOwners.map(o => o.role))].join(', ') || 'Other',
      reportingOwners, issuerCik: strVal(issuer?.issuerCik).replace(/^0+/, ''),
      transactionType: code === 'P' ? (isTrue(od.aff10b5One) ? '10b5-1 Purchase' : 'P - Purchase') : code,
      tradeDate: withoutZone(strVal(tx?.transactionDate)), filingDate: ref.filingDate, revisionAt: ref.revisionAt,
      shares, price, value: price == null ? 0 : shares * price,
      source: 'edgar', sourceUrl: ref.indexUrl, filingAccession: accession, filingRow,
      transactionId: `filing:${accession}:row:${filingRow}`,
      originalSubmissionDate: withoutZone(strVal(od.dateOfOriginalSubmission)) || undefined,
      securityTitle: strVal(tx?.securityTitle),
      ownershipNature: [strVal(tx?.ownershipNature?.directOrIndirectOwnership), strVal(tx?.ownershipNature?.natureOfOwnership)].join('|'),
      amendment, integrityStatus: amendment ? 'unlinked-amendment' : undefined,
    });
  }
  if (amendment && !trades.length) trades.push({
    ticker, companyName, insiderName: reportingOwners.map(o => o.name).sort().join(' / ') || 'Unknown',
    role: reportingOwners.map(o => o.role).join(', ') || 'Other', reportingOwners,
    issuerCik: strVal(issuer?.issuerCik).replace(/^0+/, ''), originalSubmissionDate: withoutZone(strVal(od.dateOfOriginalSubmission)) || undefined,
    tradeDate: '', filingDate: ref.filingDate, revisionAt: ref.revisionAt,
    transactionType: 'Unknown', shares: 0, value: 0, source: 'edgar', sourceUrl: ref.indexUrl,
    filingAccession: accession, transactionId: `filing:${accession}:metadata`, amendment: true, integrityStatus: 'unlinked-amendment',
  });
  return trades;
}

/** Fetch a filing's full submission and map its ownership document. */
async function fetchFiling(ref: FilingRef, read: ReadSec): Promise<RawInsiderTrade[]> {
  const folder = `https://www.sec.gov/Archives/edgar/data/${ref.cik}/${ref.accession.replace(/-/g, '')}`;
  const { acceptedAt, ownershipXml } = parseSubmission(await read(`${folder}/${ref.accession}.txt`));
  const doc = xml.parse(ownershipXml);
  if (!doc?.ownershipDocument) throw new Error('EDGAR filing has no readable ownership document');
  return mapOwnershipDocument(doc, { ...ref, revisionAt: acceptedAt });
}

export async function scrapeEdgar(
  _context: BrowserContext,
  reportIssue: (message: string) => void,
  alreadyRead: EdgarReadLookup,
): Promise<EdgarScrapeResult> {
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const read = createSecReader(deadline);
  const days = lookbackDates(Date.now());
  const discovered: FilingRef[] = [];
  for (const day of days) discovered.push(...(await discoverDay(read, day)));
  const known = alreadyRead(discovered.map((f) => f.accession));
  const filings = discovered.filter((f) => !known.has(f.accession));
  const window = `${days[days.length - 1]}..${days[0]}`;
  if (!filings.length) {
    console.log(`[edgar] ${discovered.length} filings filed ${window}; all already read`);
    return { trades: [], read: [], due: 0 };
  }

  const out: RawInsiderTrade[] = [];
  const readNow: EdgarFilingRead[] = [];
  let next = 0;
  let failed = 0;
  let budgetCut = 0;
  let stopped = false;
  let lastError = '';
  const workers = Array.from({ length: Math.min(CONCURRENCY, filings.length) }, async () => {
    while (next < filings.length && Date.now() < deadline && !stopped) {
      const ref = filings[next++];
      try {
        out.push(...(await fetchFiling(ref, read)));
        readNow.push({ accession: ref.accession, filingDate: ref.filingDate! });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A request the run's budget cut off is deferred to the next run, not failed.
        if (message === 'EDGAR request budget exhausted') { budgetCut++; continue; }
        failed++;
        lastError = message;
        if (error instanceof SourceHttpError && [403, 429].includes(error.status)) stopped = true;
      }
    }
  });
  await Promise.all(workers);
  const deferred = filings.length - next + budgetCut;
  const summary = `${readNow.length}/${filings.length} new filings read (${discovered.length} filed ${window}), ${failed} failed, ${deferred} deferred to the next run`;
  console.log(`[edgar] ${summary}; ${out.length} purchase rows`);
  if (!readNow.length && failed) throw new Error(`EDGAR read no filings: ${summary}; ${lastError}`);
  if (failed) reportIssue(`EDGAR coverage incomplete: ${summary}; ${lastError}`);
  else if (deferred) reportIssue(`EDGAR backlog: ${summary}`);
  return { trades: out, read: readNow, due: filings.length };
}
