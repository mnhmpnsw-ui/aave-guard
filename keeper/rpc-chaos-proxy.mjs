#!/usr/bin/env node
// rpc-chaos-proxy.mjs — a fault-injecting JSON-RPC proxy for measuring how the real
// reference-keeper behaves when a provider misbehaves. Modes:
//   pass        forward everything unchanged (control group)
//   http500     every request -> HTTP 500
//   empty200    HTTP 200 with a JSON-RPC body that has neither result nor error
//   err429      HTTP 429 twice, then forward (rate-limit recovery)
//   diverge     forward eth_call, then corrupt word 5 of the result (HF word) -> crossCall must refuse
//   slow=N      delay N seconds before forwarding (hung-provider behavior; fetch has no timeout on main)
// usage: node rpc-chaos-proxy.mjs <port> <upstream-url> <mode>
import http from 'node:http';

const [port, upstream, mode0] = process.argv.slice(2);
const [mode, slowS] = (mode0 || 'pass').split('=');
const slowMs = Number(slowS || 0) * 1000;

const body = (res, code, obj) => { const s = JSON.stringify(obj); res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) }); res.end(s); };

let n = 0;
http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString();
  let rpcBody; try { rpcBody = JSON.parse(raw); } catch {}
  n++;
  const tag = `#${n} ${rpcBody?.method || '?'}`;
  if (mode === 'http500') { console.log(`chaos ${tag} -> HTTP 500`); return body(res, 500, { error: { message: 'chaos: internal error' } }); }
  if (mode === 'empty200') { console.log(`chaos ${tag} -> 200 no result no error`); return body(res, 200, { jsonrpc: '2.0', id: rpcBody?.id ?? null }); }
  if (mode === 'err429') {
    const rejN = Number(slowS || 2);   // reuse the '=N' suffix: how many rejections before passing through
    if (n <= rejN) { console.log(`chaos ${tag} -> HTTP 429 (${n}/${rejN})`); return body(res, 429, { error: { message: 'chaos: rate limited' } }); }
    console.log(`chaos ${tag} -> pass through after 429s`);
  }
  if (slowMs && mode === 'slow') console.log(`chaos ${tag} -> delaying ${slowMs} ms`);
  if (slowMs && mode === 'slow') await new Promise((r) => setTimeout(r, slowMs));
  try {
    const r = await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
    const txt = await r.text();
    let out = txt;
    if (mode === 'diverge' && rpcBody?.method === 'eth_call' && r.ok) {
      try {
        const j = JSON.parse(txt);
        if (typeof j.result === 'string' && j.result.length > 130) {
          // corrupt word 5 (the HF word of getUserAccountData) in place — same length, different bits
          const words = j.result.slice(2);
          const w5 = words.slice(5 * 64, 6 * 64);
          const flipped = (BigInt('0x' + w5) ^ 0xffn).toString(16).padStart(64, '0');
          j.result = '0x' + words.slice(0, 5 * 64) + flipped + words.slice(6 * 64);
          out = JSON.stringify(j);
          console.log(`chaos ${tag} -> result CORRUPTED (word5 flipped, same length)`);
        } else console.log(`chaos ${tag} -> diverge mode: result too short to corrupt, forwarded`);
      } catch { console.log(`chaos ${tag} -> diverge mode: unparseable upstream body, forwarded`); }
    }
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(out);
    console.log(`chaos ${tag} -> ${r.status} forwarded`);
  } catch (e) {
    console.log(`chaos ${tag} -> upstream fetch failed: ${String(e.message || e).slice(0, 80)}`);
    res.writeHead(502); res.end(JSON.stringify({ error: { message: 'chaos: upstream failed' } }));
  }
}).listen(Number(port), '127.0.0.1', () => console.log(`chaos proxy :${port} -> ${upstream} mode=${mode}${slowMs ? ':' + slowMs : ''}`));
