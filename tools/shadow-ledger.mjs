#!/usr/bin/env node
// shadow-ledger.mjs — the daily SHADOW P&L ledger and the promotion gate. READ-ONLY, offline: it only reads CSV/JSONL files
// that the measurement tools already produced. It never touches a chain, a key or money.
//
// Why: an idea may be shown real money only after it has earned, on paper, after real gas and real competition, on 7
// CONSECUTIVE days. The ledger makes the paper P&L honest in three ways:
//   1. 'would we have won?' is MEASURED, not assumed: an opportunity counts only if nobody took it within --latency seconds
//      of becoming detectable (we need that long to read, simulate and send); otherwise it is lost to a faster bot.
//   2. when we win slowly we pay no priority-fee race, so the winner's priority cost is added back (only then).
//   3. the gate uses shadow net, never the winner's net (which assumes we win everything).
//
//   node shadow-ledger.mjs --stream NAME --join backtest.csv dwell.csv --start-date 2026-11-18 --first-block N --block-time 2
//                          [--latency 20] [--ledger ledger.csv]
//        backtest.csv = output of tools/liq-backtest.mjs --out  (block,tx,...,gasUsd,prioUsd,winnerNet,...)
//        dwell.csv    = output of tools/liq-dwell.mjs --out     (block,tx,user,dwellBlocks)   (SAME range and --max-events!)
//   node shadow-ledger.mjs --stream NAME --events events.jsonl [--latency 20] [--ledger ledger.csv]
//        one JSON per line: {"day":"2026-12-17","detectableSec":0,"takenSec":3,"netIfWonUsd":4.2,"extraCostUsd":0}
//        (takenSec null = nobody took it). Any stream (keeper tips, arbitrage...) can write this file.
//   node shadow-ledger.mjs --selftest
//
// Output: one CSV row per stream per day (opportunities, wouldHaveWon, grossUsd, costsUsd, shadowNetUsd) and the gate:
// PASS = shadow net > 0 on 7 consecutive days with >= --min-opps opportunities per day on average; INSUFFICIENT = fewer than
// 7 days of data; FAIL otherwise. A PASS is NOT permission to spend: the owner decides, through agent-16.
import { readFileSync, appendFileSync, existsSync, writeFileSync } from 'node:fs';

const dayOf = (iso, offsetDays) => new Date(Date.parse(iso + 'T00:00:00Z') + offsetDays * 864e5).toISOString().slice(0, 10);

export function parseCsv(txt) {
  const [h, ...rows] = txt.trim().split('\n'); const cols = h.split(',');
  return rows.filter(Boolean).map((r) => Object.fromEntries(r.split(',').map((v, i) => [cols[i], v])));
}

// join the two liquidation tools on tx; the day comes from the block number (approximation: constant block time)
export function joinLiq(backtest, dwell, o) {
  const dw = new Map(dwell.map((d) => [d.tx, d])); const ev = []; let unmatched = 0;
  for (const b of backtest) {
    const d = dw.get(b.tx); if (!d) { unmatched++; continue; }
    const takenSec = (+b.block - o.firstBlock) * o.blockTime, dwellSec = +d.dwellBlocks * o.blockTime;
    ev.push({ day: dayOf(o.startDate, Math.floor(takenSec / 86400)), detectableSec: takenSec - dwellSec, takenSec,
      netIfWonUsd: +b.winnerNet + +b.prioUsd,           // slow win: no priority race, so the winner's priority cost is not ours
      extraCostUsd: 0 });
  }
  return { ev, unmatched };
}

export function ledger(events, latency) {
  const days = new Map();
  for (const e of events) {
    const r = days.get(e.day) || { opps: 0, won: 0, gross: 0, costs: 0 };
    r.opps++;
    const won = e.takenSec == null || e.takenSec - e.detectableSec > latency;      // nobody beat our reaction time
    if (won) { r.won++; r.gross += e.netIfWonUsd; r.costs += e.extraCostUsd || 0; }
    days.set(e.day, r);
  }
  return [...days.entries()].sort().map(([day, r]) => ({ day, opportunities: r.opps, wouldHaveWon: r.won, grossUsd: +r.gross.toFixed(2), costsUsd: +r.costs.toFixed(2), shadowNetUsd: +(r.gross - r.costs).toFixed(2) }));
}

export function gate(rows, minOpps = 1) {
  if (rows.length < 7) return { verdict: 'INSUFFICIENT', why: `${rows.length} day(s) of data, need 7 consecutive` };
  let run = 0, best = 0;
  for (const r of rows) { run = r.shadowNetUsd > 0 && r.opportunities >= minOpps ? run + 1 : 0; best = Math.max(best, run); }
  const sum = rows.reduce((s, r) => s + r.shadowNetUsd, 0);
  return best >= 7 ? { verdict: 'PASS', why: `${best} consecutive positive days, shadow net ${sum.toFixed(2)} USD over ${rows.length} days` }
    : { verdict: 'FAIL', why: `longest positive run ${best} day(s) of ${rows.length}; shadow net ${sum.toFixed(2)} USD` };
}

function selftest() {
  const bad = [];
  // 7 days: day i has 3 events; event A won slowly (dwell 100s), B beaten by a bot (dwell 2s), C nobody took it
  const mk = (day, k) => [
    { day, detectableSec: 0, takenSec: 100, netIfWonUsd: 10 + k, extraCostUsd: 1 },
    { day, detectableSec: 0, takenSec: 2, netIfWonUsd: 50, extraCostUsd: 1 },
    { day, detectableSec: 0, takenSec: null, netIfWonUsd: 5, extraCostUsd: 0 }];
  const ev = Array.from({ length: 7 }, (_, i) => mk(dayOf('2026-12-01', i), i)).flat();
  const rows = ledger(ev, 20);
  if (rows.length !== 7 || rows[0].opportunities !== 3 || rows[0].wouldHaveWon !== 2) bad.push('ledger counts');
  // won = A (gross 10, our extra cost 1) and C (gross 5, nobody took it); B was beaten by a bot at 2s < 20s latency: gross 15, costs 1, net 14
  if (rows[0].grossUsd !== 15 || rows[0].costsUsd !== 1 || rows[0].shadowNetUsd !== 14) bad.push(`day0 exact ${JSON.stringify(rows[0])}`);
  if (gate(rows).verdict !== 'PASS') bad.push('gate pass');
  const neg = rows.map((r, i) => (i === 3 ? { ...r, shadowNetUsd: -1 } : r));
  if (gate(neg).verdict !== 'FAIL') bad.push('gate fail on a negative day');
  if (gate(rows.slice(0, 6)).verdict !== 'INSUFFICIENT') bad.push('gate insufficient');
  // join: 2 events, block time 2s; dwell 10 blocks (20s) -> beaten at latency 30, won at latency 10
  const bt = [{ block: '1000', tx: '0xa', winnerNet: '4', prioUsd: '1' }, { block: '1001', tx: '0xb', winnerNet: '3', prioUsd: '0' }];
  const dw = [{ block: '1000', tx: '0xa', dwellBlocks: '10' }, { block: '1001', tx: '0xb', dwellBlocks: '0' }];
  const j = joinLiq(bt, dw, { firstBlock: 1000, blockTime: 2, startDate: '2026-12-01' });
  if (j.ev.length !== 2 || j.ev[0].netIfWonUsd !== 5 || j.ev[0].detectableSec !== -20) bad.push('join');
  const l30 = ledger(j.ev, 30), l10 = ledger(j.ev, 10);
  if (l30[0].wouldHaveWon !== 0 || l10[0].wouldHaveWon !== 1 || l10[0].shadowNetUsd !== 5) bad.push(`latency ${JSON.stringify(l30)} ${JSON.stringify(l10)}`);
  console.log(bad.length ? 'SELFTEST FAIL: ' + bad.join('; ') : 'SELFTEST PASS (ledger counts, slow-win rule, 7-day gate PASS/FAIL/INSUFFICIENT, tool join, latency rule)');
  process.exit(bad.length ? 1 : 0);
}

if (process.argv[1] && process.argv[1].endsWith('shadow-ledger.mjs')) {
  const a = process.argv.slice(2); const f = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { const k = a[i].slice(2); const vals = []; while (a[i + 1] && !a[i + 1].startsWith('--')) vals.push(a[++i]); f[k] = vals.length === 0 ? true : vals.length === 1 ? vals[0] : vals; }
  if (f.selftest) selftest();
  else if (!f.stream) { console.error('missing --stream NAME (see header)'); process.exit(2); }
  else {
    let events, extra = {};
    if (f.join) {
      if (!Array.isArray(f.join) || f.join.length !== 2 || !f['start-date'] || !f['first-block']) { console.error('--join needs two files, --start-date and --first-block'); process.exit(2); }
      const r = joinLiq(parseCsv(readFileSync(f.join[0], 'utf8')), parseCsv(readFileSync(f.join[1], 'utf8')), { firstBlock: +f['first-block'], blockTime: +(f['block-time'] ?? 2), startDate: f['start-date'] });
      events = r.ev; extra = { unmatchedTx: r.unmatched };
    } else if (f.events) events = readFileSync(f.events, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    else { console.error('need --join or --events'); process.exit(2); }
    const rows = ledger(events, +(f.latency ?? 20)), g = gate(rows);
    console.log(JSON.stringify({ stream: f.stream, latencySec: +(f.latency ?? 20), days: rows.length, events: events.length, ...extra, gate: g, rows }, null, 1));
    if (f.ledger) {
      if (!existsSync(f.ledger)) writeFileSync(f.ledger, 'stream,day,opportunities,wouldHaveWon,grossUsd,costsUsd,shadowNetUsd\n');
      appendFileSync(f.ledger, rows.map((r) => [f.stream, r.day, r.opportunities, r.wouldHaveWon, r.grossUsd, r.costsUsd, r.shadowNetUsd].join(',')).join('\n') + '\n');
    }
  }
}
