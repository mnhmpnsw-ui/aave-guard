#!/usr/bin/env node
// Shadow P&L ledger. Pure functions plus a small CLI. No network, no keys, no dependencies.
// Collectors (one per stream) write JSONL opportunity records; this file scores a day and checks the 7-day gate.
import fs from 'node:fs';

export const MARGIN = 1.01;        // to beat an observed winner we pay 1% more than it paid
export const P_CONTESTED = 0.5;    // ASSUMPTION: chance we win a contested opportunity at that price
export const MIN_DAYS = 7;         // consecutive positive days before the owner is even asked
export const MIN_OPPS = 5;         // a thinner day is no evidence and breaks the streak
export const CONC_LIMIT = 0.5;     // three addresses winning more than half of the contested ones = dead
const num = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;

export function validate(o) {
  if (!o || typeof o !== 'object') return 'not an object';
  if (!/^[a-z0-9_-]+$/.test(o.stream ?? '')) return 'stream';
  for (const k of ['chain', 'id']) if (typeof o[k] !== 'string' || !o[k]) return k;
  if (!(Date.parse(o.ts) > 0)) return 'ts';
  for (const k of ['gross_usd', 'native_usd', 'base_gas_gwei']) if (!num(o[k])) return k;
  if (!(num(o.gas_used) && o.gas_used > 0) || !(o.native_usd > 0)) return 'gas_used/native_usd';
  const w = o.winner;
  if (w != null && !(typeof w.addr === 'string' && w.addr && num(w.gas_gwei) && (w.tip_usd == null || num(w.tip_usd)))) return 'winner';
  return null;
}

export function parse(text) {
  const rows = [], errors = [], seen = new Set();
  text.split('\n').filter((l) => l.trim()).forEach((line, i) => {
    let o; try { o = JSON.parse(line); } catch { return errors.push(`line ${i + 1}: json`); }
    const e = validate(o); if (e) return errors.push(`line ${i + 1}: ${e}`);
    const key = `${o.stream}|${o.chain}|${o.id}`;
    if (seen.has(key)) return errors.push(`line ${i + 1}: duplicate`);
    seen.add(key); rows.push(o);
  });
  return { rows, errors };
}

// What it costs us to take the opportunity, and what we expect from it.
export function score(o) {
  const w = o.winner;
  const gwei = w ? w.gas_gwei * MARGIN : o.base_gas_gwei;
  const gas = o.gas_used * gwei * 1e-9 * o.native_usd;
  const tip = w ? (w.tip_usd ?? 0) * MARGIN : 0;
  const cost = gas + tip, net = o.gross_usd - cost, p = w ? P_CONTESTED : 1;
  if (net <= 0) return { bid: false, gross: 0, cost: 0 };          // we would not bid
  return { bid: true, gross: p * o.gross_usd, cost: p * cost + (1 - p) * gas }; // a lost race still burns gas
}

export function aggregate(day, records) {
  const by = {};
  for (const o of records.filter((r) => r.ts.slice(0, 10) === day)) (by[o.stream] ??= []).push(o);
  return Object.entries(by).map(([stream, list]) => {
    let bid = 0, gross = 0, cost = 0, contested = 0;
    const wins = {};
    for (const o of list) {
      const s = score(o); if (s.bid) { bid++; gross += s.gross; cost += s.cost; }
      if (o.winner) { contested++; wins[o.winner.addr] = (wins[o.winner.addr] ?? 0) + 1; }
    }
    const top3 = Object.values(wins).sort((a, b) => b - a).slice(0, 3).reduce((a, b) => a + b, 0);
    const share = contested >= 10 ? top3 / contested : 0;
    return { date: day, stream, opps: list.length, bid, gross_usd: gross, cost_usd: cost, net_usd: gross - cost, top3_share: share };
  });
}

const COLS = ['date', 'stream', 'opps', 'bid', 'gross_usd', 'cost_usd', 'net_usd', 'top3_share'];
export const toCsv = (rows) => [COLS.join(','), ...rows.map((r) => COLS.map((c) => (typeof r[c] === 'number' && !Number.isInteger(r[c]) ? r[c].toFixed(4) : r[c])).join(','))].join('\n') + '\n';
export function fromCsv(text) {
  const [h, ...lines] = text.trim().split('\n');
  if (h !== COLS.join(',')) throw new Error('bad header');
  return lines.map((l) => { const v = l.split(','); return Object.fromEntries(COLS.map((c, i) => [c, i < 2 ? v[i] : Number(v[i])])); });
}
export function merge(old, fresh) {   // a rerun of the same day and stream replaces its row
  const key = (r) => `${r.date}|${r.stream}`, drop = new Set(fresh.map(key));
  return [...old.filter((r) => !drop.has(key(r))), ...fresh].sort((a, b) => key(a).localeCompare(key(b)));
}

// Consecutive calendar days ending at the last row, each positive, not thin, not concentrated.
export function gate(rows, stream) {
  const mine = rows.filter((r) => r.stream === stream).sort((a, b) => a.date.localeCompare(b.date));
  let streak = 0, reason = mine.length ? 'ok' : 'no data';
  for (let i = mine.length - 1; i >= 0; i--) {
    const r = mine[i];
    if (i < mine.length - 1 && Date.parse(mine[i + 1].date) - Date.parse(r.date) !== 864e5) { reason = 'gap in days'; break; }
    if (r.opps < MIN_OPPS) { reason = `${r.date}: thin day`; break; }
    if (r.top3_share > CONC_LIMIT) { reason = `${r.date}: three addresses win most`; break; }
    if (r.net_usd <= 0) { reason = `${r.date}: net not positive`; break; }
    streak++;
  }
  return { stream, streak, ok: streak >= MIN_DAYS, reason: streak >= MIN_DAYS ? 'candidate for the owner (via agent-16); nothing runs by itself' : reason };
}

function selftest() {
  const eq = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`); };
  const near = (a, b, m) => { if (Math.abs(a - b) > 1e-9) throw new Error(`${m}: ${a} != ${b}`); };
  const base = { stream: 's', chain: 'gnosis', id: 'a', ts: '2026-12-16T10:00:00Z', gross_usd: 1, gas_used: 200000, native_usd: 1, base_gas_gwei: 2 };
  near(score(base).cost, 200000 * 2e-9, 'uncontested cost'); eq(score(base).bid, true, 'uncontested bids');
  const win = { ...base, gross_usd: 2, winner: { addr: '0xW', gas_gwei: 5000, tip_usd: 0 } };   // winner pays 1.0 in gas
  const s = score(win); near(s.cost, 0.5 * (200000 * 5050e-9) + 0.5 * (200000 * 5050e-9), 'contested cost'); near(s.gross, 1, 'contested gross');
  eq(score({ ...win, gross_usd: 0.9 }).bid, false, 'winner pays more than gross: no bid');
  eq(score({ ...base, winner: { addr: '0xW', gas_gwei: 1, tip_usd: 5 }, gross_usd: 4 }).bid, false, 'tip above gross: no bid');
  eq(validate({ ...base, gas_used: 0 }), 'gas_used/native_usd', 'validate'); eq(validate({ ...base, winner: { addr: 'x' } }), 'winner', 'validate winner');
  const text = [JSON.stringify(base), JSON.stringify(base), '{bad', JSON.stringify({ ...base, id: 'b', ts: '2026-12-17T01:00:00Z' })].join('\n');
  const p = parse(text); eq(p.rows.length, 2, 'dedupe'); eq(p.errors.length, 2, 'errors');
  const day = aggregate('2026-12-16', p.rows); eq(day.length, 1, 'one stream'); eq(day[0].opps, 1, 'filtered by day');
  const many = Array.from({ length: 12 }, (_, i) => ({ ...base, id: `c${i}`, winner: { addr: i < 7 ? '0xA' : i < 9 ? '0xB' : `0x${i}`, gas_gwei: 1 } }));
  eq(aggregate('2026-12-16', many)[0].top3_share > 0.5, true, 'concentration flagged');
  const d = (n) => `2026-12-${String(10 + n).padStart(2, '0')}`;
  const row = (n, net, extra = {}) => ({ date: d(n), stream: 's', opps: 9, bid: 9, gross_usd: 5, cost_usd: 5 - net, net_usd: net, top3_share: 0, ...extra });
  const seven = [0, 1, 2, 3, 4, 5, 6].map((n) => row(n, 1)); eq(gate(seven, 's').ok, true, '7 days ok'); eq(gate(seven.slice(1), 's').ok, false, '6 days not enough');
  eq(gate([...seven.slice(0, 3), row(3, -1), ...seven.slice(4)], 's').streak, 3, 'a loss breaks the streak');
  eq(gate([...seven.slice(0, 2), ...seven.slice(3)], 's').reason, 'gap in days', 'missing day breaks');
  eq(gate([...seven.slice(0, 6), row(6, 1, { opps: 2 })], 's').ok, false, 'thin day');
  eq(gate([...seven.slice(0, 6), row(6, 1, { top3_share: 0.8 })], 's').ok, false, 'concentrated');
  eq(gate([], 's').reason, 'no data', 'empty');
  const csv = toCsv(seven); eq(fromCsv(csv).length, 7, 'csv round trip'); near(fromCsv(csv)[0].net_usd, 1, 'csv value');
  eq(merge(seven, [row(2, 9)]).length, 7, 'rerun replaces'); eq(merge(seven, [row(2, 9)])[2].net_usd, 9, 'rerun value');
  console.log('selftest: ok');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = process.argv.slice(2), opt = (n) => { const i = a.indexOf(n); return i < 0 ? null : a[i + 1]; };
  if (a.includes('--selftest')) selftest();
  else if (opt('--day') && opt('--in')) {
    const { rows, errors } = parse(fs.readFileSync(opt('--in'), 'utf8'));
    errors.forEach((e) => console.error('skipped', e));
    const fresh = aggregate(opt('--day'), rows), out = opt('--out');
    const old = out && fs.existsSync(out) ? fromCsv(fs.readFileSync(out, 'utf8')) : [];
    const all = merge(old, fresh); if (out) fs.writeFileSync(out, toCsv(all)); else process.stdout.write(toCsv(fresh));
  } else if (opt('--gate')) {
    const rows = fromCsv(fs.readFileSync(opt('--gate'), 'utf8'));
    for (const s of new Set(rows.map((r) => r.stream))) if (!opt('--stream') || opt('--stream') === s) console.log(JSON.stringify(gate(rows, s)));
  } else console.error('usage: --selftest | --day YYYY-MM-DD --in opps.jsonl [--out ledger.csv] | --gate ledger.csv [--stream name]');
}
