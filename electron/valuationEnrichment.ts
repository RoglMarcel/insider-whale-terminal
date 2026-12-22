import { gunzipSync } from 'node:zlib';
import { peerInputs, type PeerUniverse } from '../src/lib/valuationPeers';
import type { FairValueResult, FundamentalDatum } from '../src/types/fairValue';
import { calculateFairValue } from './fairValue';
import { AsyncCache } from '../src/lib/asyncCache';
import { scopedFetch } from './scraper/cancellation';

const PEERS_USED='Peer comparisons use the shared dated industry universe; derived ratios are not independent fundamental observations.';
const NO_PEERS='No suitable current industry benchmarks in the shared catalogue.';
const PEERS_OFFLINE='Industry comparison universe unavailable; standalone inputs only.';
const PEER_UNIVERSE_URL='https://roglmarcel.github.io/insider-whale-web/data/peer-universe.json.gz';
const published=new AsyncCache<PeerUniverse>(300000,1);
let retryAfter=0;
async function loadUniverse():Promise<PeerUniverse> {
  const response=await scopedFetch(PEER_UNIVERSE_URL,{signal:AbortSignal.timeout(8000)});
  if(!response.ok)throw new Error(`Shared industry universe: HTTP ${response.status}`);
  const data=JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer()),{maxOutputLength:50000000}).toString()) as PeerUniverse;
  if(!Array.isArray(data.stocks)||!data.results||typeof data.results!=='object')throw new Error('Shared industry universe is malformed');
  return data;
}
/** Fair value with the industry benchmarks of `universe`, replacing any earlier ones and what was said about them. */
export function valueWithPeers(ticker:string, inputs:Record<string,FundamentalDatum>, universe:PeerUniverse, now:number, warnings:string[], currency:string, industry=universe.stocks.find(s=>s.ticker===ticker)?.industry):FairValueResult {
  const own=Object.fromEntries(Object.entries(inputs).filter(([key])=>!key.startsWith('peer')));
  const peers=peerInputs(ticker,industry,universe.stocks,universe.results,now,currency);
  const note=Object.keys(peers).some(key=>key.startsWith('peer'))?PEERS_USED:NO_PEERS;
  return calculateFairValue({...own,...peers},now,[...warnings.filter(w=>![PEERS_USED,NO_PEERS,PEERS_OFFLINE].includes(w)),note],currency);
}
/** Values a stock with the industry benchmarks of the published catalogue. The catalogue build adds its own, from the data it just collected. */
export async function enrichFromCatalogue(ticker:string, inputs:Record<string,FundamentalDatum>, now:number, warnings:string[], currency:string, industry?:string) {
  if(process.env.ANALYSIS_CATALOGUE_BUILD==='1')return calculateFairValue(inputs,now,warnings,currency);
  let universe:PeerUniverse|undefined;
  if(retryAfter<=Date.now())try {universe=await published.get('published',loadUniverse);}
  catch(error) {retryAfter=Date.now()+60000;console.error('[valuation] peer comparison unavailable:',error);}
  if(!universe)return calculateFairValue(inputs,now,[...warnings,PEERS_OFFLINE],currency);
  return valueWithPeers(ticker,inputs,universe,now,warnings,currency,industry);
}
