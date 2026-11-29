import { describe, it, expect } from 'vitest';
import { mapBffTrade } from '../electron/scraper/capitoltrades';

// Rows copied from bff.capitoltrades.com/trades on 2026-11-29 (trimmed to the
// fields the mapper reads plus the share-count fields it must ignore).
const RANGE_ROW = {
  chamber: 'house', txType: 'sell', txDate: '2026-11-19', pubDate: '2026-11-23T14:01:09Z', filingDate: '2026-11-20',
  price: 45.74, size: 1641, sizeRangeLow: 1094, sizeRangeHigh: 2187, value: 75000, reportingGap: 1,
  asset: { assetTicker: 'VZ:US' }, issuer: { issuerTicker: 'VZ:US' },
  politician: { firstName: 'Jennifer ', lastName: 'McClellan ', chamber: 'house', party: 'democrat' }, committees: ['hsif'],
};
const EXACT_AMOUNT_ROW = {
  chamber: 'house', txType: 'sell', txDate: '2026-10-21', pubDate: '2026-10-28T13:05:05Z', filingDate: '2026-10-27',
  price: 17.48, size: 20, sizeRangeLow: null, sizeRangeHigh: null, value: 345, reportingGap: 6,
  asset: { assetTicker: 'REZI:US' }, issuer: { issuerTicker: 'REZI:US' },
  politician: { firstName: 'Peter', lastName: 'Sessions', chamber: 'house', party: 'republican' }, committees: ['hsba', 'hsgo'],
};
const SCRAPED_AT = '2026-11-29T12:00:00Z';

describe('mapBffTrade amounts', () => {
  it('uses the dollar bracket midpoint, not the share-count range', () => {
    // House PTR 20036883 discloses this sale as $50,001 - $100,000.
    expect(mapBffTrade(RANGE_ROW, SCRAPED_AT)?.amountMidpoint).toBe(75_000);
  });

  it('maps an exact-amount row instead of throwing on its numeric share count', () => {
    const row = mapBffTrade(EXACT_AMOUNT_ROW, SCRAPED_AT);
    expect(row).toMatchObject({ ticker: 'REZI', transactionType: 'sell', amountMidpoint: 345, tradeDate: '2026-10-21', daysToDisclose: 6 });
  });
});
