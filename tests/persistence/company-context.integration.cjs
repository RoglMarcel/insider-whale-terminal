const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const api=require('../../tmp/experiment-db-test.cjs');
const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'company-context-')),'fixture.db');
try {
  let db=api.initDatabase(file);
  // A known market cap stays in use after 24 hours and survives a fetch that did not deliver it.
  api.upsertTickerMeta({ticker:'COPR',marketCap:42e6,sector:'Materials',earningsDate:'2027-02-10',earningsTiming:'AMC',floatShares:5e6});
  db.prepare("UPDATE ticker_meta SET fetched_at='2026-12-01T00:00:00.000Z' WHERE ticker='COPR'").run();
  assert.equal(api.getTickerMeta('COPR').marketCap,42e6);
  assert.equal(api.getTickerMeta('COPR').fetchedAt,'2026-12-01T00:00:00.000Z');
  api.upsertTickerMeta({ticker:'COPR',pctFrom52wHigh:-30});
  const kept=api.getTickerMeta('COPR');
  assert.deepEqual([kept.marketCap,kept.sector,kept.earningsDate,kept.earningsTiming,kept.floatShares,kept.pctFrom52wHigh],[42e6,'Materials','2027-02-10','AMC',5e6,-30]);
  assert.notEqual(kept.fetchedAt,'2026-12-01T00:00:00.000Z');
  // A new earnings date does not inherit the timing of the previous one.
  api.upsertTickerMeta({ticker:'COPR',marketCap:50e6,earningsDate:'2027-05-10'});
  const renewed=api.getTickerMeta('COPR');
  assert.deepEqual([renewed.marketCap,renewed.earningsDate,renewed.earningsTiming],[50e6,'2027-05-10',undefined]);
  assert.equal(api.getTickerMeta('NONE'),null);

  // Rows stored with the filing's time zone hid the purchase together with OpenInsider's copy.
  const day=new Date(Date.now()-5*86400000).toISOString().slice(0,10),accession='000147793226007603';
  const buy={ticker:'COSM',insiderName:'Siokas Grigorios',role:'CEO',transactionType:'P - Purchase',shares:36585,price:2.05,value:74999.25,filingDate:day,filingAccession:accession};
  api.upsertInsiderTrades([{...buy,source:'edgar',filingRow:0,tradeDate:`${day}-05:00`,revisionAt:`${day}T12:00:00Z`,reportingOwners:[{cik:'1',name:'Siokas Grigorios',role:'CEO'}]},{...buy,source:'openinsider',tradeDate:day,value:74999}]);
  assert.equal(api.getRecentInsiderTrades(30,'COSM').length,0);
  api.closeDatabase();db=api.initDatabase(file);
  const visible=api.getRecentInsiderTrades(30,'COSM');
  assert.deepEqual(visible.map(t=>[t.source,t.tradeDate,t.value]),[['edgar',day,74999.25]]);
  api.closeDatabase();db=api.initDatabase(file);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM insider_trades WHERE ticker='COSM'").get().n,2);
  assert.equal(api.getRecentInsiderTrades(30,'COSM').length,1);
  assert.equal(db.pragma('integrity_check',{simple:true}),'ok');
  console.log('PASS SQLite: last known company context, partial fetches, zoned SEC dates repaired once.');
} finally { api.closeDatabase(); }
