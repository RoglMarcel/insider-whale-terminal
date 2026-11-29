import { scopedFetch } from './cancellation';
import { createRequestPacer, retryTransient, SourceHttpError } from './reliability';
import { CONGRESS_USER_AGENT, chamberIssue, toPoliticianTrade, type ChamberResult, type CongressReadLookup } from './congress';

/**
 * Senate — Periodic Transaction Reports from the Senate's electronic financial
 * disclosure site (efdsearch.senate.gov), the primary source for senator
 * trades.
 *
 * The site requires accepting the statutory use restrictions (5 U.S.C. app.
 * § 105(c)) before searching. The app owner accepted them for this use; the
 * session repeats the acceptance step the site requires.
 *
 * Search: POST /search/report/data/ (report type 11 = periodic transactions)
 * returns rows [first, last, office, link, date received]. An electronic PTR
 * (/search/view/ptr/<id>/) is an HTML table; a paper filing
 * (/search/view/paper/<id>/) is scanned images and yields no rows.
 */

export const SENATE_BASE = 'https://efdsearch.senate.gov';

export interface SenateReport {
  reportId: string; // the PTR's id in its URL
  url: string;
  politician: string;
  filedDate: string; // YYYY-MM-DD (date received)
  paper: boolean;
}

export interface SenateRow {
  transactionDate: string; // MM/DD/YYYY as filed
  owner: string;
  ticker: string | null;
  asset: string;
  assetType: string;
  type: string; // Purchase, Sale (Full), Sale (Partial), Exchange
  amount: string; // e.g. "$1,001 - $15,000"
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Visible text of an HTML fragment: tags removed, entities decoded, whitespace collapsed. */
export function htmlText(fragment: string): string {
  return fragment
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
      if (code[0] === '#') return String.fromCodePoint(code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1)));
      return ENTITIES[code.toLowerCase()] ?? whole;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

/** Rows of one search-results page. */
export function parseSenateSearch(json: unknown): { total: number; reports: SenateReport[] } {
  const page = json as { recordsTotal?: unknown; data?: unknown };
  if (typeof page?.recordsTotal !== 'number' || !Array.isArray(page.data)) throw new Error('Senate eFD search returned an invalid page');
  const reports = page.data.map((row: unknown) => {
    if (!Array.isArray(row) || row.length < 5) throw new Error(`Senate eFD search row is unreadable: ${JSON.stringify(row).slice(0, 200)}`);
    const href = /href="([^"]+)"/.exec(String(row[3]))?.[1] ?? '';
    const link = /^\/search\/view\/(ptr|paper)\/([0-9a-f-]{36})\/$/.exec(href);
    const received = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(row[4]).trim());
    if (!link || !received) throw new Error(`Senate eFD search row is unreadable: ${JSON.stringify(row).slice(0, 200)}`);
    return {
      reportId: link[2],
      url: `${SENATE_BASE}${href}`,
      politician: `${htmlText(String(row[0]))} ${htmlText(String(row[1]))}`.trim(),
      filedDate: `${received[3]}-${received[1]}-${received[2]}`,
      paper: link[1] === 'paper',
    };
  });
  return { total: page.recordsTotal, reports };
}

/** Transactions of one electronic PTR page. */
export function parseSenatePtr(html: string): SenateRow[] {
  const table = /<table class="table table-striped">([\s\S]*?)<\/table>/.exec(html)?.[1];
  if (!table) throw new Error('Senate PTR has no transaction table');
  const header = [...(/<thead>([\s\S]*?)<\/thead>/.exec(table)?.[1] ?? '').matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((m) => htmlText(m[1]));
  const expected = ['#', 'Transaction Date', 'Owner', 'Ticker', 'Asset Name', 'Asset Type', 'Type', 'Amount', 'Comment'];
  if (header.join('|') !== expected.join('|')) throw new Error(`Senate PTR table has unexpected columns: ${header.join(', ')}`);
  const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(table)?.[1] ?? '';
  return [...body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((tr) => {
    const cells = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => htmlText(m[1]));
    if (cells.length !== expected.length) throw new Error(`Senate PTR row has ${cells.length} cells`);
    const ticker = cells[3] && cells[3] !== '--' ? cells[3] : null;
    return { transactionDate: cells[1], owner: cells[2], ticker, asset: cells[4], assetType: cells[5], type: cells[6], amount: cells[7] };
  });
}

// ── Run ───────────────────────────────────────────────────────────────────

const SENATE_BUDGET_MS = 45_000;
const SEARCH_PAGE = 100;
const pace = createRequestPacer(500);

/** Cookie-carrying client for one eFD session (the agreement is per session). */
class SenateSession {
  private cookies = new Map<string, string>();
  constructor(private deadline: number) {}

  async request(path: string, init: { method?: 'GET' | 'POST'; form?: Record<string, string>; referer?: string; csrf?: boolean } = {}): Promise<Response> {
    return retryTransient(async () => {
      await pace();
      const remaining = this.deadline - Date.now();
      if (remaining <= 0) throw new Error('Senate request budget exhausted');
      const headers: Record<string, string> = { 'User-Agent': CONGRESS_USER_AGENT, Cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') };
      if (init.referer) headers.Referer = `${SENATE_BASE}${init.referer}`;
      if (init.csrf) headers['X-CSRFToken'] = this.cookies.get('csrftoken') ?? '';
      if (init.form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
      const res = await scopedFetch(`${SENATE_BASE}${path}`, {
        method: init.method ?? 'GET', headers, redirect: 'manual',
        body: init.form ? new URLSearchParams(init.form).toString() : undefined,
        signal: AbortSignal.timeout(Math.min(20_000, remaining)),
      });
      for (const cookie of res.headers.getSetCookie()) {
        const [pair] = cookie.split(';');
        const eq = pair.indexOf('=');
        if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
      if (res.status >= 400) {
        await res.body?.cancel();
        throw new SourceHttpError(res.status, res.headers.get('retry-after'));
      }
      return res;
    });
  }

  /** Accept the statutory use restrictions, as the site requires before any search. */
  async agree(): Promise<void> {
    const home = await (await this.request('/search/home/')).text();
    const token = /name="csrfmiddlewaretoken" value="([^"]+)"/.exec(home)?.[1];
    if (!token) throw new Error('Senate eFD agreement form not found');
    const res = await this.request('/search/home/', { method: 'POST', referer: '/search/home/', form: { prohibition_agreement: '1', csrfmiddlewaretoken: token } });
    await res.body?.cancel();
    if (res.status !== 302 || res.headers.get('location') !== '/search/') throw new Error(`Senate eFD agreement not accepted (HTTP ${res.status})`);
  }

  async search(since: string): Promise<SenateReport[]> {
    const [y, m, d] = since.split('-');
    const reports: SenateReport[] = [];
    for (let start = 0; ; start += SEARCH_PAGE) {
      const res = await this.request('/search/report/data/', {
        method: 'POST', referer: '/search/', csrf: true,
        form: {
          start: String(start), length: String(SEARCH_PAGE), report_types: '[11]', filer_types: '[]',
          submitted_start_date: `${m}/${d}/${y} 00:00:00`, submitted_end_date: '', candidate_state: '', senator_state: '',
          office_id: '', first_name: '', last_name: '', csrfmiddlewaretoken: this.cookies.get('csrftoken') ?? '',
        },
      });
      const page = parseSenateSearch(await res.json());
      reports.push(...page.reports);
      if (start + SEARCH_PAGE >= page.total || !page.reports.length) return reports;
    }
  }
}

/** Senate transactions from PTRs filed on or after `since` that no earlier run read. */
export async function scrapeSenate(since: string, reportIssue: (message: string) => void, alreadyRead: CongressReadLookup): Promise<ChamberResult> {
  const session = new SenateSession(Date.now() + SENATE_BUDGET_MS);
  await session.agree();
  const due = (await session.search(since)).sort((a, b) => b.filedDate.localeCompare(a.filedDate));
  const known = alreadyRead(due.map((r) => `senate:${r.reportId}`));
  const todo = due.filter((r) => !known.has(`senate:${r.reportId}`));

  const scrapedAt = new Date().toISOString();
  const result: ChamberResult = { trades: [], read: [], due: todo.length };
  let failed = 0, noTransactions = 0, next = 0, lastError = '';
  while (next < todo.length) {
    const report = todo[next++];
    try {
      const rows = report.paper ? [] : parseSenatePtr(await (await session.request(new URL(report.url).pathname, { referer: '/search/' })).text());
      if (!rows.length) noTransactions++;
      for (const row of rows) {
        const trade = toPoliticianTrade({
          chamber: 'Senate', politician: report.politician, filedDate: report.filedDate, ticker: row.ticker,
          transactionType: /^Purchase/.test(row.type) ? 'buy' : /^Sale/.test(row.type) ? 'sell' : null,
          transactionDate: row.transactionDate, amount: row.amount,
        }, scrapedAt);
        if (trade) result.trades.push(trade);
      }
      result.read.push({ reportId: `senate:${report.reportId}`, chamber: 'Senate', filedDate: report.filedDate });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/budget exhausted/.test(message)) { next--; break; } // deferred, not failed
      failed++;
      lastError = message;
      if (error instanceof SourceHttpError && [403, 429].includes(error.status)) break;
    }
  }
  const issue = chamberIssue('Senate', todo.length, result.read.length, failed, todo.length - next, noTransactions, lastError);
  if (failed && !result.read.length) throw new Error(issue);
  if (issue) reportIssue(issue);
  return result;
}
