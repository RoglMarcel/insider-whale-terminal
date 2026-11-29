import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequestPacer, retryTransient, SourceHttpError } from '../electron/scraper/reliability';
import { lookbackDates, parseEftsPage, parseSubmission, scrapeEdgar } from '../electron/scraper/edgar';
import type { BrowserContext } from 'playwright';

const ownership = (code: string) => `<ownershipDocument><issuer><issuerTradingSymbol>ABC</issuerTradingSymbol></issuer><nonDerivativeTable><nonDerivativeTransaction><transactionCoding><transactionCode>${code}</transactionCode></transactionCoding><transactionDate><value>2026-09-21</value></transactionDate><transactionAmounts><transactionShares><value>10</value></transactionShares><transactionPricePerShare><value>20</value></transactionPricePerShare></transactionAmounts></nonDerivativeTransaction></nonDerivativeTable></ownershipDocument>`;
const context = {} as BrowserContext;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('bounded source recovery', () => {
  it('spaces concurrent request starts', async () => {
    const pace = createRequestPacer(300);
    const times: number[] = [];
    const work = Promise.all(Array.from({ length: 6 }, async () => { await pace(); times.push(Date.now()); }));
    await vi.runAllTimersAsync();
    await work;
    expect(times.slice(1).every((t, i) => t - times[i] >= 300)).toBe(true);
  });

  it('retries one temporary failure and honors Retry-After', async () => {
    const run = vi.fn().mockRejectedValueOnce(new SourceHttpError(503, '3')).mockResolvedValue('ok');
    const result = retryTransient(run);
    await vi.advanceTimersByTimeAsync(2999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe('ok');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each([new SourceHttpError(403), new SourceHttpError(404), new SourceHttpError(429, '600'), new Error('Invalid table')])('does not retry permanent failures or shorten long cooldowns: %s', async (error) => {
    const run = vi.fn().mockRejectedValue(error);
    await expect(retryTransient(run)).rejects.toBe(error);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('stops after the second network failure', async () => {
    const run = vi.fn().mockRejectedValue(new Error('fetch failed'));
    const result = expect(retryTransient(run)).rejects.toThrow('fetch failed');
    await vi.runAllTimersAsync();
    await result;
    expect(run).toHaveBeenCalledTimes(2);
  });
});

// Shapes copied from live EDGAR responses (2026-11-25): one EFTS hit and the
// head of a full submission `.txt`.
const DAY = '2026-11-27';
const hit = (n: number, form = '4') => ({
  _id: `0002166516-26-00000${n}:ownership.xml`,
  _source: { ciks: ['0002166516', '0001175680'], file_date: DAY, form, root_forms: ['4'], adsh: `0002166516-26-00000${n}`, sequence: 1 },
});
const page = (total: number, hits: unknown[]) => Response.json({ hits: { total: { value: total, relation: 'eq' }, hits } });
const submission = (code: string, accepted = '20261127173451') => `<SEC-DOCUMENT>0002166516-26-000004.txt : 20261127
<SEC-HEADER>0002166516-26-000004.hdr.sgml : 20261127
<ACCEPTANCE-DATETIME>${accepted}
ACCESSION NUMBER:		0002166516-26-000004
CONFORMED SUBMISSION TYPE:	4
</SEC-HEADER>
<DOCUMENT>
<TYPE>4
<TEXT>
<XML>
<?xml version="1.0"?>
${ownership(code)}
</XML>
</TEXT>
</DOCUMENT>
</SEC-DOCUMENT>`;
/** EFTS answers `hits` for DAY and an empty page for the six earlier lookback days. */
const edgarFetch = (hits: unknown[], filing: (url: string) => Response, total = hits.length) => vi.fn(async (url: string) => {
  if (url.includes('efts.sec.gov')) return url.includes(`startdt=${DAY}`) ? page(total, hits) : page(0, []);
  return filing(url);
});
const nothingRead = () => new Set<string>();

describe('EDGAR discovery and reading', () => {
  beforeEach(() => { vi.setSystemTime(new Date('2026-11-27T20:00:00Z')); });

  it('rejects an invalid search page but accepts an empty one', () => {
    expect(() => parseEftsPage({ error: 'blocked' })).toThrow('invalid page');
    expect(parseEftsPage({ hits: { total: { value: 0 }, hits: [] } })).toEqual({ total: 0, filings: [] });
  });

  it('maps a search hit to the filing folder and file date', () => {
    expect(parseEftsPage({ hits: { total: { value: 1 }, hits: [hit(4)] } }).filings).toEqual([{
      cik: '2166516',
      accession: '0002166516-26-000004',
      indexUrl: 'https://www.sec.gov/Archives/edgar/data/2166516/000216651626000004/0002166516-26-000004-index.htm',
      filingDate: DAY,
    }]);
    expect(parseEftsPage({ hits: { total: { value: 1 }, hits: [hit(4, '4/A')] } }).filings).toHaveLength(1);
  });

  it('reads the New York acceptance time and the ownership XML from a submission', () => {
    const parsed = parseSubmission(submission('P', '20261125173451'));
    expect(parsed.acceptedAt).toBe('2026-11-25T22:34:51.000Z'); // EST = UTC-5
    expect(parseSubmission(submission('P', '20260715093000')).acceptedAt).toBe('2026-07-15T13:30:00.000Z'); // EDT = UTC-4
    expect(parsed.ownershipXml).toContain('<ownershipDocument>');
    expect(() => parseSubmission('<SEC-DOCUMENT>')).toThrow('acceptance time');
    expect(() => parseSubmission('<ACCEPTANCE-DATETIME>20261125173451\n<XML><other/></XML>')).toThrow('ownership document');
  });

  it('searches seven New York calendar days, today first', () => {
    expect(lookbackDates(Date.parse('2026-11-30T03:00:00Z'))).toEqual(
      ['2026-11-29', '2026-11-28', '2026-11-27', '2026-11-26', '2026-11-25', '2026-11-24', '2026-11-23']);
  });

  it('reports a blocked search as a failure, not zero purchases', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('denied', { status: 403 }));
    vi.stubGlobal('fetch', fetch);
    const result = expect(scrapeEdgar(context, vi.fn(), nothingRead)).rejects.toThrow('HTTP 403');
    await vi.runAllTimersAsync();
    await result;
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('pages a day past 100 hits', async () => {
    const fetch = edgarFetch([hit(1)], () => new Response(submission('S')), 150);
    vi.stubGlobal('fetch', fetch);
    const result = scrapeEdgar(context, vi.fn(), nothingRead);
    await vi.runAllTimersAsync();
    await result;
    const dayPages = fetch.mock.calls.map(([u]) => String(u)).filter((u) => u.includes(`startdt=${DAY}`));
    expect(dayPages.map((u) => new URL(u).searchParams.get('from'))).toEqual(['0', '100']);
  });

  it('keeps purchases when another filing fails and records only filings it read', async () => {
    vi.stubGlobal('fetch', edgarFetch([hit(1), hit(2)], (url) =>
      url.includes('0002166516-26-000002') ? new Response('missing', { status: 404 }) : new Response(submission('P'))));
    const report = vi.fn();
    const result = scrapeEdgar(context, report, nothingRead);
    await vi.runAllTimersAsync();
    const run = await result;
    expect(run.trades.map((t) => [t.ticker, t.revisionAt, t.filingDate])).toEqual([['ABC', '2026-11-27T22:34:51.000Z', DAY]]);
    expect(run.read).toEqual([{ accession: '0002166516-26-000001', filingDate: DAY }]);
    expect(report).toHaveBeenCalledWith(expect.stringContaining('1/2 new filings read'));
    expect(report).toHaveBeenCalledWith(expect.stringContaining('1 failed'));
  });

  it('records sale-only filings as read without calling the source broken', async () => {
    vi.stubGlobal('fetch', edgarFetch([hit(1)], () => new Response(submission('S'))));
    const report = vi.fn();
    const result = scrapeEdgar(context, report, nothingRead);
    await vi.runAllTimersAsync();
    expect(await result).toEqual({ trades: [], read: [{ accession: '0002166516-26-000001', filingDate: DAY }], due: 1 });
    expect(report).not.toHaveBeenCalled();
  });

  it('does not fetch filings an earlier run already read', async () => {
    const fetch = edgarFetch([hit(1), hit(2)], () => new Response(submission('P')));
    vi.stubGlobal('fetch', fetch);
    const result = scrapeEdgar(context, vi.fn(), () => new Set(['0002166516-26-000001']));
    await vi.runAllTimersAsync();
    const run = await result;
    const filingUrls = fetch.mock.calls.map(([u]) => String(u)).filter((u) => u.endsWith('.txt'));
    expect(filingUrls).toEqual(['https://www.sec.gov/Archives/edgar/data/2166516/000216651626000002/0002166516-26-000002.txt']);
    expect(run.read.map((r) => r.accession)).toEqual(['0002166516-26-000002']);
  });
});
