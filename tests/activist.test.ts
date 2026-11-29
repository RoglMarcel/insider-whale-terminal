import { describe, it, expect } from 'vitest';
import { parseActivistAtom } from '../electron/scraper/activist';
import { isActivistFiling } from '../src/types';

// Entries copied verbatim from EDGAR's getcurrent Atom feeds
// (type=SCHEDULE+13D and type=SCHEDULE+13G) on 2026-11-29.
const entry = (title: string, href: string, updated: string, term: string) => `<entry>
<title>${title}</title>
<link rel="alternate" type="text/html" href="${href}"/>
<updated>${updated}</updated>
<category scheme="https://www.sec.gov/" label="form type" term="${term}"/>
</entry>`;

const FEED = `<?xml version="1.0" encoding="ISO-8859-1" ?>
<feed xmlns="http://www.w3.org/2005/Atom">
<title>Latest Filings - Sun, 29 Nov 2026 14:12:18 EST</title>
${entry('SCHEDULE 13D/A - KM&amp;T Investment Holdings, LLC (0001947799) (Filed by)', 'https://www.sec.gov/Archives/edgar/data/1947799/000119312526480531/0001193125-26-480531-index.htm', '2026-11-27T21:58:24-05:00', 'SCHEDULE 13D/A')}
${entry('SCHEDULE 13D/A - COMPASS MINERALS INTERNATIONAL INC (0001227654) (Subject)', 'https://www.sec.gov/Archives/edgar/data/1227654/000119312526480531/0001193125-26-480531-index.htm', '2026-11-27T21:58:24-05:00', 'SCHEDULE 13D/A')}
${entry('SCHEDULE 13G - Orca Capital AG (0002052389) (Filed by)', 'https://www.sec.gov/Archives/edgar/data/2052389/000149315226054500/0001493152-26-054500-index.htm', '2026-11-27T16:29:59-05:00', 'SCHEDULE 13G')}
${entry('SCHEDULE 13G - NewGenIvf Group Ltd (0001981662) (Subject)', 'https://www.sec.gov/Archives/edgar/data/1981662/000149315226054500/0001493152-26-054500-index.htm', '2026-11-27T16:29:59-05:00', 'SCHEDULE 13G')}
</feed>`;

const CIK_MAP = new Map<number, string>([
  [1227654, 'CMP'],
  [1981662, 'NIVF'],
]);

describe('parseActivistAtom (EDGAR SCHEDULE 13D/13G feeds)', () => {
  it('groups subject and filer entries of one filing into one event', () => {
    const events = parseActivistAtom(FEED, CIK_MAP);
    expect(events).toEqual([
      {
        ticker: 'CMP',
        type: 'SCHEDULE 13D/A',
        filer: 'KM&T Investment Holdings, LLC',
        filedDate: '2026-11-27',
        url: 'https://www.sec.gov/Archives/edgar/data/1947799/000119312526480531/0001193125-26-480531-index.htm',
      },
      {
        ticker: 'NIVF',
        type: 'SCHEDULE 13G',
        filer: 'Orca Capital AG',
        filedDate: '2026-11-27',
        url: 'https://www.sec.gov/Archives/edgar/data/2052389/000149315226054500/0001493152-26-054500-index.htm',
      },
    ]);
  });

  it('classifies 13D as activist and 13G as passive', () => {
    expect(isActivistFiling('SCHEDULE 13D')).toBe(true);
    expect(isActivistFiling('SCHEDULE 13D/A')).toBe(true);
    expect(isActivistFiling('SCHEDULE 13G')).toBe(false);
    expect(isActivistFiling('SCHEDULE 13G/A')).toBe(false);
  });
});
