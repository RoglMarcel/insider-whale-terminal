import { describe, expect, it } from 'vitest';
import { refreshQueue } from '../src/lib/catalogueQueue';

const now = Date.parse('2026-12-22T12:00:00Z'), hour = 3_600_000;
const stocks = [{ ticker: 'NODATA', marketCap: 9 }, { ticker: 'OLD', marketCap: 5 }, { ticker: 'BIG', marketCap: 8 }, { ticker: 'SMALL', marketCap: 1 }, { ticker: 'ALERT', marketCap: 1 }];
const names = (attempts: Record<string, number>, priorities = new Set<string>()) => refreshQueue(stocks, attempts, priorities, now).map(s => s.ticker);

describe('catalogue refresh order', () => {
  it('moves a stock without usable data to the back once it was looked up', () => {
    expect(names({ NODATA: now - 20 * hour, OLD: now - 40 * hour, BIG: now - 30 * hour, SMALL: now - 30 * hour, ALERT: now - 30 * hour }))
      .toEqual(['OLD', 'BIG', 'SMALL', 'ALERT', 'NODATA']);
  });
  it('skips recent lookups, successful or not, and puts alerts first', () => {
    expect(names({ NODATA: now - hour, OLD: now - 40 * hour }, new Set(['ALERT']))).toEqual(['ALERT', 'BIG', 'SMALL', 'OLD']);
  });
});
