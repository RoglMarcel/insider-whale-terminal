import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { chamberIssue, disclosedAmount, toPoliticianTrade, usDate, type FiledTransaction } from '../electron/scraper/congress';
import { parseHouseIndex, parsePtrLines, pdfLines, readZipEntry, scrapeHouse, type PdfLine } from '../electron/scraper/house';
import { parseSenatePtr, parseSenateSearch, scrapeSenate } from '../electron/scraper/senate';

// Real public records, trimmed: House Clerk index entries and PTR 20036883
// (2026-11-20), Senate eFD search rows and PTR table rows (2026-11-29).
const FIXTURES = `${__dirname}/fixtures/congress`;
const zip = () => readFileSync(`${FIXTURES}/house-2026FD.zip`);
const pdf = () => readFileSync(`${FIXTURES}/house-ptr-20036883.pdf`);
const senatePtr = () => readFileSync(`${FIXTURES}/senate-ptr.html`, 'utf8');
const senateSearch = () => JSON.parse(readFileSync(`${FIXTURES}/senate-search.json`, 'utf8'));
const SCRAPED_AT = '2026-11-29T12:00:00Z';

afterEach(() => { vi.unstubAllGlobals(); });

describe('disclosed amounts and dates', () => {
  it('maps brackets to midpoints and keeps exact amounts', () => {
    expect(disclosedAmount('$1,001 - $15,000')).toBe(8_000);
    expect(disclosedAmount('$50,001 -  $100,000')).toBe(75_000);
    expect(disclosedAmount('$1,000,001 - $5,000,000')).toBe(1_250_000);
    expect(disclosedAmount('Over $50,000,000')).toBe(1_250_000);
    expect(disclosedAmount('$344.99')).toBe(344.99);
    expect(disclosedAmount('')).toBe(0);
  });

  it('reads filed US dates and rejects impossible ones', () => {
    expect(usDate('09/01/2026')).toBe('2026-09-01');
    expect(usDate('9/1/2026')).toBe('2026-09-01');
    expect(usDate('02/30/2026')).toBe('');
    expect(usDate('Sep 1')).toBe('');
  });
});

describe('toPoliticianTrade', () => {
  const row: FiledTransaction = { chamber: 'House', politician: 'Jennifer McClellan', filedDate: '2026-11-20', ticker: 'VZ', transactionType: 'sell', transactionDate: '11/19/2026', amount: '$50,001 - $100,000' };

  it('maps a listed-symbol sale with its disclosure lag', () => {
    expect(toPoliticianTrade(row, SCRAPED_AT)).toEqual({
      politician: 'Jennifer McClellan', chamber: 'House', party: '', ticker: 'VZ', transactionType: 'sell',
      amountMidpoint: 75_000, tradeDate: '2026-11-19', disclosureDate: '2026-11-20', daysToDisclose: 1, scrapedAt: SCRAPED_AT, source: 'house',
    });
  });

  it('drops rows that are not a dated listed-symbol buy or sell', () => {
    expect(toPoliticianTrade({ ...row, ticker: null }, SCRAPED_AT)).toBeNull();
    expect(toPoliticianTrade({ ...row, transactionType: null }, SCRAPED_AT)).toBeNull();
    expect(toPoliticianTrade({ ...row, transactionDate: '11/21/2026' }, SCRAPED_AT)).toBeNull(); // after filing
    expect(toPoliticianTrade({ ...row, amount: 'n/a' }, SCRAPED_AT)).toBeNull();
  });
});

describe('House Clerk PTRs', () => {
  it('reads the PTR entries of the yearly index ZIP', () => {
    const reports = parseHouseIndex(readZipEntry(zip(), '2026FD.xml').toString('utf8'));
    expect(reports.map((r) => r.docId)).toEqual(['20036883', '20034201']); // the candidate (C) filing is not a PTR
    expect(reports[0]).toEqual({ docId: '20036883', year: 2026, politician: 'Jennifer McClellan', stateDistrict: 'VA04', filedDate: '2026-11-20' });
  });

  it('extracts the transaction rows of an e-filed PTR', async () => {
    expect(parsePtrLines(await pdfLines(new Uint8Array(pdf())))).toEqual([{
      owner: '', asset: 'Verizon Communications Inc. Common Stock (VZ) [ST]', ticker: 'VZ', assetCode: 'ST',
      type: 'S (partial)', transactionDate: '11/19/2026', amount: '$50,001 - $100,000',
    }]);
  });

  it('follows wrapped asset and amount cells and stops at the metadata lines', () => {
    // Positions as PDF.js reports them for PTRs 20035622 and 20035489.
    const header: PdfLine = [{ x: 25, s: 'ID' }, { x: 65, s: 'Owner' }, { x: 104, s: 'Asset' }, { x: 262, s: 'Transaction' }, { x: 327, s: 'Date' }, { x: 383, s: 'Notification' }, { x: 448, s: 'Amount' }, { x: 526, s: 'Cap.' }];
    const lines: PdfLine[] = [
      header,
      [{ x: 104, s: 'Benchmark Electronics, Inc. Common' }, { x: 262, s: 'P' }, { x: 327, s: '10/01/2026' }, { x: 383, s: '10/09/2026' }, { x: 447, s: '$15,001 -' }],
      [{ x: 104, s: 'Stock (BHE) [ST]' }, { x: 447, s: '$50,000' }],
      [{ x: 104, s: 'F S: New' }],
      [{ x: 104, s: 'S O: 150 Main Street Trust > Bank of America' }],
      [{ x: 65, s: 'SP' }, { x: 104, s: 'Bank of Nova Scotia [CS]' }, { x: 261, s: 'S' }, { x: 326, s: '08/19/2026' }, { x: 382, s: '09/09/2026' }, { x: 447, s: '$500,001 -' }],
      [{ x: 447, s: '$1,000,000' }],
      [{ x: 104, s: 'D: Professionally managed account. Structured product based on XLE.' }],
    ];
    expect(parsePtrLines(lines)).toEqual([
      { owner: '', asset: 'Benchmark Electronics, Inc. Common Stock (BHE) [ST]', ticker: 'BHE', assetCode: 'ST', type: 'P', transactionDate: '10/01/2026', amount: '$15,001 - $50,000' },
      { owner: 'SP', asset: 'Bank of Nova Scotia [CS]', ticker: null, assetCode: 'CS', type: 'S', transactionDate: '08/19/2026', amount: '$500,001 - $1,000,000' },
    ]);
  });

  it('reads new PTRs, skips ones already read and records each it read', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/financial-pdfs/2026FD.zip')) return new Response(zip());
      if (url.endsWith('/ptr-pdfs/2026/20036883.pdf')) return new Response(pdf());
      return new Response('missing', { status: 404 });
    });
    vi.stubGlobal('fetch', fetch);
    const report = vi.fn();
    const run = await scrapeHouse('2026-11-01', report, () => new Set(['house:20034201']));
    expect(run.due).toBe(1);
    expect(run.read).toEqual([{ reportId: 'house:20036883', chamber: 'House', filedDate: '2026-11-20' }]);
    expect(run.trades.map((t) => [t.politician, t.ticker, t.transactionType, t.amountMidpoint, t.tradeDate])).toEqual([['Jennifer McClellan', 'VZ', 'sell', 75_000, '2026-11-19']]);
    expect(fetch.mock.calls.map(([u]) => String(u).split('/public_disc/')[1])).toEqual(['financial-pdfs/2026FD.zip', 'ptr-pdfs/2026/20036883.pdf']);
    expect(report).not.toHaveBeenCalled();
  });
});

describe('Senate eFD PTRs', () => {
  it('reads electronic and paper report rows from a search page', () => {
    expect(parseSenateSearch(senateSearch())).toEqual({
      total: 2,
      reports: [
        { reportId: '9d3510cc-b11b-4777-a8a8-f0a58e886290', url: 'https://efdsearch.senate.gov/search/view/ptr/9d3510cc-b11b-4777-a8a8-f0a58e886290/', politician: 'Richard Blumenthal', filedDate: '2026-11-24', paper: false },
        { reportId: '929216d5-5dbd-429c-858c-1e9332924627', url: 'https://efdsearch.senate.gov/search/view/paper/929216d5-5dbd-429c-858c-1e9332924627/', politician: 'RICHARD BLUMENTHAL', filedDate: '2026-08-31', paper: true },
      ],
    });
    expect(() => parseSenateSearch({ error: 'agreement required' })).toThrow('invalid page');
  });

  it('reads the transaction table of an electronic PTR', () => {
    const rows = parseSenatePtr(senatePtr());
    expect(rows[0]).toEqual({ transactionDate: '11/04/2026', owner: 'Spouse', ticker: 'STLN', asset: 'Starling Oncology, Inc. - Common Stock', assetType: 'Stock', type: 'Sale (Partial)', amount: '$1,001 - $15,000' });
    expect(rows[1].ticker).toBeNull();
    expect(() => parseSenatePtr(senatePtr().replace('<th scope="col">Ticker</th>', '<th scope="col">Symbol</th>'))).toThrow('unexpected columns');
  });

  it('accepts the agreement, searches, reads electronic PTRs and records paper ones', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push(`${init.method ?? 'GET'} ${path}`);
      if (path === '/search/home/' && init.method !== 'POST') return new Response('<input type="hidden" name="csrfmiddlewaretoken" value="form-token">', { headers: { 'set-cookie': 'csrftoken=cookie-token; Path=/' } });
      if (path === '/search/home/') return new Response(null, { status: 302, headers: { location: '/search/', 'set-cookie': 'sessionid=s1; Path=/' } });
      if (path === '/search/report/data/') {
        const headers = new Headers(init.headers);
        expect(headers.get('X-CSRFToken')).toBe('cookie-token');
        expect(headers.get('Cookie')).toContain('sessionid=s1');
        return Response.json(senateSearch());
      }
      if (path.startsWith('/search/view/ptr/')) return new Response(senatePtr());
      return new Response('missing', { status: 404 });
    }));
    const report = vi.fn();
    const run = await scrapeSenate('2026-08-01', report, () => new Set());
    expect(calls).toEqual(['GET /search/home/', 'POST /search/home/', 'POST /search/report/data/', 'GET /search/view/ptr/9d3510cc-b11b-4777-a8a8-f0a58e886290/']);
    expect(run.trades.map((t) => [t.politician, t.ticker, t.transactionType, t.tradeDate, t.source])).toEqual([['Richard Blumenthal', 'STLN', 'sell', '2026-11-04', 'senate']]);
    expect(run.read.map((r) => r.reportId)).toEqual(['senate:9d3510cc-b11b-4777-a8a8-f0a58e886290', 'senate:929216d5-5dbd-429c-858c-1e9332924627']);
    expect(report).toHaveBeenCalledWith('Senate: 2/2 new reports read; 1 without readable transactions (paper/scanned)');
  });
});

describe('chamberIssue', () => {
  it('is silent when every due report was read', () => {
    expect(chamberIssue('House', 3, 3, 0, 0, 0, '')).toBeUndefined();
  });
  it('names failures, deferrals and unreadable reports', () => {
    expect(chamberIssue('House', 10, 6, 1, 3, 2, 'HTTP 404')).toBe('House: 6/10 new reports read; 1 failed (HTTP 404), 3 deferred to the next run, 2 without readable transactions (paper/scanned)');
  });
});
