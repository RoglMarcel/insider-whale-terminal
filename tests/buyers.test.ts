import { describe, expect, it } from 'vitest';
import { buyerKeys } from '../src/lib/buyers';
import { summarizeInsiderTrades } from '../src/lib/insider-summary';
import { dedupTrades } from '../electron/tradeDedup';
import { scoreTicker } from '../electron/scoring';
import { aggregate, trade, ymd } from './helpers';

const owner = (cik: string, name: string) => ({ cik, name, role: '10%' });
const filed = (accession: string, owners: ReturnType<typeof owner>[], over = {}) => trade({
  source: 'edgar', filingAccession: accession, filingRow: 0, reportingOwners: owners,
  insiderName: owners.map(o => o.name).sort().join(' / '), tradeDate: ymd(5), ...over,
});
const biglari = owner('1334430', 'BIGLARI, SARDAR'), lion = owner('1334426', 'LION FUND, L.P.');

describe('one buying party is counted once', () => {
  // BH, December 2026: scored as a two-insider cluster.
  const group = filed('000092189526003344', [biglari, lion], { shares: 2000, price: 1991, value: 3_982_000 });
  const alone = trade({ insiderName: 'Biglari, Sardar', insiderUrl: 'http://openinsider.com/insider/Biglari-Sardar/1334430', tradeDate: ymd(9), shares: 403, price: 1693.97, value: 682_669 });

  it('joins a person and their group by SEC owner number', () => {
    const [a, b] = buyerKeys([group, alone]);
    expect(a).toBe(b);
    expect(scoreTicker(aggregate({ trades: [group, alone] })).insiderCount).toBe(1);
    expect(summarizeInsiderTrades([group, alone]).count).toBe(1);
  });
  it('joins parties linked only through a third filing, in any order', () => {
    const people = [owner('1', 'Cherubini Marco'), owner('2', 'Petruzzi Alessandro')], company = owner('3', 'NINENG S.R.L.');
    const rows = [filed('1', people), filed('2', [company]), filed('3', [...people, company])];
    for (const order of [rows, [...rows].reverse()]) expect(new Set(buyerKeys(order)).size).toBe(1);
  });
  it('keeps separate buyers apart, also when they buy the same amount', () => {
    const rows = [filed('1', [owner('1', 'Hsu Kuo-Chin')]), filed('2', [owner('2', 'Cao Min')]), trade({ insiderName: 'Jane Doe' })];
    expect(new Set(buyerKeys(rows)).size).toBe(3);
    expect(dedupTrades(rows)).toHaveLength(3);
  });
  it('does not carry a link from one company to another', () => {
    const a = owner('1', 'A Fund'), b = owner('2', 'B Fund');
    const rows = [filed('1', [a, b], { ticker: 'ONE' }), filed('2', [a], { ticker: 'TWO' }), filed('3', [b], { ticker: 'TWO' })];
    const [, second, third] = buyerKeys(rows);
    expect(second).not.toBe(third);
  });
  it('leaves an unnamed row without a buyer', () => {
    expect(buyerKeys([trade({ insiderName: '' })])).toEqual(['']);
  });
});

describe('one purchase reported in two filings', () => {
  const james = owner('1734726', 'GEYGAN JAMES'), fund = owner('1569866', 'GLOBAL VALUE INVESTMENT CORP.');
  const buy = { shares: 9186, price: 3.15, value: 28_935.9, ownershipNature: 'I|By Global Value Investment Corp.' };
  it('adds its volume once', () => {
    const rows = dedupTrades([filed('000119312526497575', [james, fund], buy), filed('000119312526497574', [james], buy)]);
    expect(rows).toHaveLength(1);
    expect(scoreTicker(aggregate({ trades: rows })).totalDollarVolume).toBeCloseTo(28_935.9);
  });
  it('keeps equal rows inside one filing and different purchases across filings', () => {
    const rows = [filed('1', [james], { ...buy, filingRow: 0 }), filed('1', [james], { ...buy, filingRow: 1 }), filed('2', [james], { ...buy, shares: 100, value: 315 })];
    expect(dedupTrades(rows)).toHaveLength(3);
  });
  it('keeps equal lots that one filer reports twice, and equal direct purchases of linked people', () => {
    // SSII, 7 December 2026: 5,000 @ $1.35 in filings one day apart; may be a second lot.
    expect(dedupTrades([filed('1', [james], buy), filed('2', [james], buy)])).toHaveLength(2);
    const direct = { ...buy, ownershipNature: 'D|' }, jeffrey = owner('2', 'GEYGAN JEFFREY');
    expect(dedupTrades([filed('1', [james, jeffrey], { ...direct, shares: 5, value: 15.75 }), filed('2', [james], direct), filed('3', [jeffrey], direct)])).toHaveLength(3);
  });
  it('never lets a withheld amendment replace the valid original', () => {
    const rows = dedupTrades([filed('2', [james], { ...buy, amendment: true, integrityStatus: 'unlinked-amendment' as const }), filed('1', [james], buy)]);
    expect(rows.filter(t => !t.integrityStatus)).toHaveLength(1);
  });
});
