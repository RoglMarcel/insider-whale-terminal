import { inflateRawSync } from 'node:zlib';
import { XMLParser } from 'fast-xml-parser';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import { scopedFetch } from './cancellation';
import { createRequestPacer, retryTransient, SourceHttpError } from './reliability';
import { CONGRESS_USER_AGENT, chamberIssue, toPoliticianTrade, type ChamberResult, type CongressReadLookup } from './congress';

/**
 * House of Representatives — Periodic Transaction Reports (PTRs) from the
 * Clerk's public disclosure site, the primary source behind every House
 * congressional-trading aggregator.
 *
 * Index: `public_disc/financial-pdfs/{YEAR}FD.zip` holds `{YEAR}FD.xml`, one
 * <Member> per filed report; FilingType "P" is a PTR, DocID names its PDF.
 * Report: `public_disc/ptr-pdfs/{YEAR}/{DocID}.pdf`. E-filed PTRs carry a text
 * layer (one row per transaction: asset, type, transaction date, notification
 * date, amount range); scanned paper filings do not and yield no rows.
 */

export const HOUSE_BASE = 'https://disclosures-clerk.house.gov/public_disc';

// PDF.js runs its worker in-process when the worker module is pre-registered,
// so nothing is loaded from disk at runtime (the module is bundled).
(globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = pdfjsWorker;

// ── Index ZIP ─────────────────────────────────────────────────────────────

/** Read one entry of a ZIP archive (stored or deflated) via its central directory. */
export function readZipEntry(zip: Buffer, name: string): Buffer {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('House index is not a ZIP archive');
  const entries = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);
  for (let i = 0; i < entries; i++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error('House index ZIP has a corrupt central directory');
    const method = zip.readUInt16LE(at + 10);
    const compressed = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const localHeader = zip.readUInt32LE(at + 42);
    const entryName = zip.toString('utf8', at + 46, at + 46 + nameLength);
    if (entryName === name) {
      if (zip.readUInt32LE(localHeader) !== 0x04034b50) throw new Error('House index ZIP has a corrupt local header');
      const start = localHeader + 30 + zip.readUInt16LE(localHeader + 26) + zip.readUInt16LE(localHeader + 28);
      const data = zip.subarray(start, start + compressed);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return inflateRawSync(data);
      throw new Error(`House index ZIP uses unsupported compression ${method}`);
    }
    at += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error(`House index ZIP has no ${name}`);
}

export interface HouseReport {
  docId: string;
  year: number;
  politician: string;
  stateDistrict: string;
  filedDate: string; // YYYY-MM-DD
}

const xml = new XMLParser({ parseTagValue: false, trimValues: true });

/** PTR entries of a `{YEAR}FD.xml` index. */
export function parseHouseIndex(xmlText: string): HouseReport[] {
  const doc = xml.parse(xmlText.replace(/^﻿/, ''));
  const members = doc?.FinancialDisclosure?.Member;
  if (members === undefined) throw new Error('House index has no FinancialDisclosure members');
  const out: HouseReport[] = [];
  for (const m of Array.isArray(members) ? members : [members]) {
    if (String(m?.FilingType ?? '') !== 'P') continue;
    const docId = String(m?.DocID ?? '');
    const filed = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(m?.FilingDate ?? ''));
    const year = Number(m?.Year);
    if (!/^\d+$/.test(docId) || !filed || !Number.isInteger(year)) throw new Error(`House index entry is unreadable: ${JSON.stringify(m).slice(0, 200)}`);
    out.push({
      docId,
      year,
      politician: [m.First, m.Last].map((s: unknown) => String(s ?? '').trim()).filter(Boolean).join(' '),
      stateDistrict: String(m?.StateDst ?? ''),
      filedDate: `${filed[3]}-${filed[1].padStart(2, '0')}-${filed[2].padStart(2, '0')}`,
    });
  }
  return out;
}

// ── PTR PDF ───────────────────────────────────────────────────────────────

export interface PdfItem { x: number; s: string }
export type PdfLine = PdfItem[];

/** Text of every page, top to bottom; items within 2pt of one baseline form a line, left to right. */
export async function pdfLines(bytes: Uint8Array): Promise<PdfLine[]> {
  const doc = await pdfjs.getDocument({ data: bytes, isEvalSupported: false, useSystemFonts: false, verbosity: 0 }).promise;
  try {
    const lines: PdfLine[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const content = await (await doc.getPage(p)).getTextContent();
      const rows = new Map<number, PdfItem[]>();
      for (const item of content.items) {
        if (!('str' in item)) continue;
        // Small-caps labels ("FILING STATUS") come through with NULs in place of
        // the lowercase glyphs: "F\0\0\0\0\0 S\0\0\0\0\0: New".
        const s = item.str.replace(/\u0000/g, '').replace(/\s+/g, ' ').trim();
        if (!s) continue;
        const y = item.transform[5];
        const key = [...rows.keys()].find((k) => Math.abs(k - y) <= 2) ?? y;
        rows.set(key, [...(rows.get(key) ?? []), { x: item.transform[4], s }]);
      }
      for (const y of [...rows.keys()].sort((a, b) => b - a)) lines.push(rows.get(y)!.sort((a, b) => a.x - b.x));
    }
    return lines;
  } finally {
    await doc.destroy();
  }
}

export interface PtrRow {
  owner: string;
  asset: string;
  /** Symbol in parentheses before the asset-type code, e.g. "(VZ) [ST]". */
  ticker: string | null;
  /** Clerk asset-type code: ST stock, EF ETF, OP option, GS government security, ... */
  assetCode: string | null;
  /** P purchase, S sale, S (partial), E exchange. */
  type: string;
  transactionDate: string; // MM/DD/YYYY as filed
  amount: string; // e.g. "$1,001 - $15,000"
}

const DATE = /^\d{2}\/\d{2}\/\d{4}$/;
/** Small-caps metadata labels render as spaced capitals: "F S : New", "S O : ...", "D : ...". */
const METADATA = /^[A-Z](?:\s+[A-Z])*\s*:/;

interface Columns { asset: number; type: number; amount: number; end: number }

function headerColumns(line: PdfLine): Columns | null {
  const at = (label: string) => line.find((i) => i.s === label)?.x;
  const asset = at('Asset'), type = at('Transaction'), amount = at('Amount');
  if (asset === undefined || type === undefined || amount === undefined) return null;
  return { asset, type, amount, end: at('Cap.') ?? Infinity };
}

/** Transactions of one PTR, from the positioned text lines of all its pages. */
export function parsePtrLines(lines: PdfLine[]): PtrRow[] {
  const rows: (PtrRow & { assetDone: boolean })[] = [];
  let cols: Columns | null = null;
  for (const line of lines) {
    const header = headerColumns(line);
    if (header) { cols = header; continue; }
    if (!cols) continue;
    if (line[0]?.s.startsWith('* For the complete list of asset type')) { cols = null; continue; }
    const c = cols;
    const left = line.filter((i) => i.x < c.type - 5);
    const middle = line.filter((i) => i.x >= c.type - 5 && i.x < c.amount - 5);
    const amount = line.filter((i) => i.x >= c.amount - 5 && i.x < c.end - 5).map((i) => i.s).join(' ');
    const dates = middle.filter((i) => DATE.test(i.s));
    if (dates.length) {
      rows.push({
        owner: left.filter((i) => i.x < c.asset - 5).map((i) => i.s).join(' '),
        asset: left.filter((i) => i.x >= c.asset - 5).map((i) => i.s).join(' '),
        ticker: null,
        assetCode: null,
        type: middle.filter((i) => !DATE.test(i.s)).map((i) => i.s).join(' '),
        transactionDate: dates[0].s,
        amount,
        assetDone: false,
      });
      continue;
    }
    const row = rows[rows.length - 1];
    if (!row) continue;
    const assetText = left.filter((i) => i.x >= c.asset - 5).map((i) => i.s).join(' ');
    if (METADATA.test(assetText)) row.assetDone = true;
    else if (assetText && !row.assetDone) row.asset = `${row.asset} ${assetText}`;
    if (amount && !row.assetDone) row.amount = `${row.amount} ${amount}`;
  }
  return rows.map(({ assetDone: _, ...row }) => {
    const code = [...row.asset.matchAll(/\(([A-Z0-9.\-]{1,10})\)\s*\[([A-Z]{2})\]/g)].pop();
    const bare = /\[([A-Z]{2})\]\s*$/.exec(row.asset);
    return { ...row, ticker: code?.[1] ?? null, assetCode: code?.[2] ?? bare?.[1] ?? null };
  });
}

// ── Run ───────────────────────────────────────────────────────────────────

const HOUSE_BUDGET_MS = 70_000;
const pace = createRequestPacer(500);

async function houseGet(url: string, deadline: number): Promise<Buffer> {
  return retryTransient(async () => {
    await pace();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('House request budget exhausted');
    const res = await scopedFetch(url, { headers: { 'User-Agent': CONGRESS_USER_AGENT }, signal: AbortSignal.timeout(Math.min(20_000, remaining)) });
    if (!res.ok) {
      await res.body?.cancel();
      throw new SourceHttpError(res.status, res.headers.get('retry-after'));
    }
    return Buffer.from(await res.arrayBuffer());
  });
}

/** House transactions from PTRs filed on or after `since` that no earlier run read. */
export async function scrapeHouse(since: string, reportIssue: (message: string) => void, alreadyRead: CongressReadLookup): Promise<ChamberResult> {
  const deadline = Date.now() + HOUSE_BUDGET_MS;
  const years = [...new Set([Number(since.slice(0, 4)), new Date().getUTCFullYear()])];
  const reports: HouseReport[] = [];
  for (const year of years) {
    const zip = await houseGet(`${HOUSE_BASE}/financial-pdfs/${year}FD.zip`, deadline);
    reports.push(...parseHouseIndex(readZipEntry(zip, `${year}FD.xml`).toString('utf8')));
  }
  const due = reports.filter((r) => r.filedDate >= since).sort((a, b) => b.filedDate.localeCompare(a.filedDate) || b.docId.localeCompare(a.docId));
  const known = alreadyRead(due.map((r) => `house:${r.docId}`));
  const todo = due.filter((r) => !known.has(`house:${r.docId}`));

  const scrapedAt = new Date().toISOString();
  const result: ChamberResult = { trades: [], read: [], due: todo.length };
  let failed = 0, noTransactions = 0, next = 0, lastError = '';
  while (next < todo.length && Date.now() < deadline) {
    const report = todo[next++];
    try {
      const lines = await pdfLines(new Uint8Array(await houseGet(`${HOUSE_BASE}/ptr-pdfs/${report.year}/${report.docId}.pdf`, deadline)));
      const rows = parsePtrLines(lines);
      if (!rows.length) noTransactions++;
      for (const row of rows) {
        const trade = toPoliticianTrade({
          chamber: 'House', politician: report.politician, filedDate: report.filedDate, ticker: row.ticker,
          transactionType: /^P\b/.test(row.type) ? 'buy' : /^S\b/.test(row.type) ? 'sell' : null,
          transactionDate: row.transactionDate, amount: row.amount,
        }, scrapedAt);
        if (trade) result.trades.push(trade);
      }
      result.read.push({ reportId: `house:${report.docId}`, chamber: 'House', filedDate: report.filedDate });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/budget exhausted/.test(message)) { next--; break; } // deferred, not failed
      failed++;
      lastError = message;
      if (error instanceof SourceHttpError && [403, 429].includes(error.status)) break;
    }
  }
  const issue = chamberIssue('House', todo.length, result.read.length, failed, todo.length - next, noTransactions, lastError);
  if (failed && !result.read.length) throw new Error(issue);
  if (issue) reportIssue(issue);
  return result;
}
