// Offline test of the scan window in tools/atrisk.mjs: a fake RPC with a chosen block time answers the script, and the
// test reads which block the Borrow scan started from.  node tools/atrisk-window-test.mjs [path/to/atrisk.mjs]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = path.resolve(process.argv[2] || fileURLToPath(new URL('./atrisk.mjs', import.meta.url)));
const DAY = 86400, NOW = 1798000000;
// Each case gives every chain its own block-time model. switchAt = seconds before NOW at which it changed to `after`.
const flat = (t) => ({ before: t, after: t, switchAt: 0 });
const others = { polygon: flat(1.5), gnosis: flat(5) };
const CASES = [
  ['today (Base 0.2 s since 48 days)', { base: { before: 2, after: 0.2, switchAt: 48 * DAY }, ...others }],
  ['8 Nov 2026 (Base 0.2 s for only 3 days, mixed window)', { base: { before: 2, after: 0.2, switchAt: 3 * DAY }, ...others }],
  ['before the change (Base 2 s)', { base: flat(2), ...others }],
];
let failed = 0;
for (const [name, models] of CASES) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atrisk-'));
  const stub = path.join(dir, 'stub.mjs');
  fs.writeFileSync(stub, `
    import fs from 'node:fs';
    const models = ${JSON.stringify(models)}, NOW = ${NOW}, HEAD = 80000000;
    const chainOf = (url) => url.includes('polygon') ? 'polygon' : url.includes('gnosis') ? 'gnosis' : 'base';
    const tsAt = (m, n) => { const k = Math.round(m.switchAt / m.after); return Math.floor(n >= HEAD - k ? NOW - (HEAD - n) * m.after : NOW - m.switchAt - (HEAD - k - n) * m.before); };
    const first = {};
    globalThis.fetch = async (url, o) => {
      const { method, params } = JSON.parse(o.body), m = models[chainOf(url)];
      let result;
      if (method === 'eth_blockNumber') result = '0x' + HEAD.toString(16);
      else if (method === 'eth_getBlockByNumber') result = { timestamp: '0x' + tsAt(m, parseInt(params[0], 16)).toString(16) };
      else if (method === 'eth_getLogs') { const f = parseInt(params[0].fromBlock, 16); first[chainOf(url)] ??= NOW - tsAt(m, f); result = []; }
      else throw new Error('unexpected ' + method);
      return { json: async () => ({ jsonrpc: '2.0', id: 1, result }) };
    };
    process.on('exit', () => fs.writeFileSync('window.json', JSON.stringify(first)));
  `);
  execFileSync(process.execPath, ['--import', pathToFileURL(stub).href, script, '14'], { cwd: dir, stdio: 'pipe' });
  const got = JSON.parse(fs.readFileSync(path.join(dir, 'window.json')));
  const days = Object.fromEntries(Object.keys(models).map((c) => [c, (got[c] ?? 0) / DAY]));
  const ok = Object.values(days).every((d) => d >= 13.99 && d <= 14.1);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: days scanned ${Object.entries(days).map(([c, d]) => c + ' ' + d.toFixed(2)).join(', ')} (want 14)`);
  fs.rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
