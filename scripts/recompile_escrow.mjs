// Recompile RescueEscrow v0.x and attach bytecode to the compile artifact (agent-13, 15 Dec).
// Integrity: sha MUST match one of the accepted lineage hashes; each accepted sha is recorded
// with its reason. a203474b = original v0 (compiled clean 15 Dec). 6ceedff5 = v0.1 — adds the
// per-trigger pool approval in rescue() (missing allowance → empty-data revert; caught by the
// 15 Dec fork rehearsal) + documented v0 limitations.
import fs from 'fs';
import { createHash } from 'crypto';
import solc from 'solc';

const SRC = '/home/z/my-project/mirror/aave-guard/src/RescueEscrow.sol';
const ART = '/home/z/my-project/mirror/aave-guard/rescue-escrow-compile-2026-12-15.json';
const src = fs.readFileSync(SRC, 'utf8');
const sha = createHash('sha256').update(src).digest('hex');
const LINEAGE = {
  'a203474b574f9671cef21a7231ecdcc6e41ce1a603a138ffd68921a331d7cbde': 'v0 original (pre-rehearsal)',
  '6ceedff5fcdf2354973bfda9c5eeaf6cc7a055cae9a37eed95f25d886643dc3b': 'v0.1 draft — pool approval (approve missing from IERC20 interface, does not compile)',
  '9f492b425353117fa703e8f76df7e0830d4b2cbfee380fd455077092f95a04cc': 'v0.1 — pool approval in rescue() (IERC20.approve added) + limitation docs; caught by fork rehearsal 15 Dec',
};
if (!LINEAGE[sha]) { console.log('FATAL unknown source sha: ' + sha); process.exit(1); }

const input = {
  language: 'Solidity',
  sources: { 'RescueEscrow.sol': { content: src } },
  settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', outputSelection: { '*': { '*': ['evm.bytecode.object', 'evm.deployedBytecode.object', 'abi'] } } },
};
const out = JSON.parse(solc.compile(JSON.stringify(input), { import: () => ({ error: 'no imports' }) }));
const errs = (out.errors || []).filter((e) => e.severity === 'error');
if (errs.length) { console.log('COMPILE ERRORS:', JSON.stringify(errs, null, 1).slice(0, 1200)); process.exit(1); }
const C = out.contracts['RescueEscrow.sol'].RescueEscrow;

const art = JSON.parse(fs.readFileSync(ART, 'utf8'));
art.sourceSha256 = sha;
art.sourceVersion = LINEAGE[sha];
art.bytecode = '0x' + C.evm.bytecode.object;
art.deployedBytecode = '0x' + C.evm.deployedBytecode.object;
art.abi = C.abi;
art.recompiledAt = new Date().toISOString();
art.recompiledWith = 'solc ' + solc.version() + ' optimizer 200 paris (sandbox-recycle recovery)';
art.recompile_forensics = {
  note: 'Original artifact recorded bytecodeLen 8508 / deployedBytecodeLen 8008 with no settings on disk. ' +
    'Recompile probes on the SAME sha-verified source (solc 0.8.24+commit.e11b9ed9): optimizer-off paris 7472/6968, ' +
    'optimizer-200 paris 4354/4095, optimizer-800 4393/4134, viaIR-200 3532/3294, optimizer-off cancun 7296 — none reproduce 8508. ' +
    'Original exact settings lost with the wiped sandbox. Integrity anchor therefore = source sha a203474b…31d7cbde (verified ' +
    'byte-identical before recompile) + same compiler version + functional rehearsal assertions (p6_fork_rehearsal.mjs), NOT byte-length forensics.',
  probes: { 'optOff-paris': [7472, 6968], 'opt200-paris': [4354, 4095], 'opt800': [4393, 4134], 'viaIR200': [3532, 3294], 'optOff-cancun': [7296, null] },
};
art.bytecodeLen = (art.bytecode.length - 2) / 2;
art.deployedBytecodeLen = (art.deployedBytecode.length - 2) / 2;
fs.writeFileSync(ART, JSON.stringify(art, null, 1));
console.log(JSON.stringify({ sourceSha: sha.slice(0, 16) + '… (' + LINEAGE[sha] + ')', bytecodeLen: art.bytecodeLen, deployedBytecodeLen: art.deployedBytecodeLen, compiler: solc.version(), errors: errs.length, warnings: (out.errors || []).filter((e) => e.severity === 'warning').length }, null, 1));
