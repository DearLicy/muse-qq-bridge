// Minimal example worker: poll claim, reply with echo. Real workers replace
// the echo with an LLM call. Run `node src/bridge.mjs mock` for a
// credential-free simulation of the same protocol.
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = join(dirname(fileURLToPath(import.meta.url)), '..');
const run = (args, input) => execFileSync('node', [join(base, 'src/bridge.mjs'), ...args],
  { input, encoding: 'utf8' });

for (;;) {
  try {
    if (!run(['wake']).trim().startsWith('wake')) {
      await new Promise(r => setTimeout(r, 5000)); continue;
    }
    const claim = JSON.parse(run(['claim']) || 'null');
    if (!claim) continue;
    // claim.scopeHint / styleGuide / context / repeatHints guide the reply.
    // Group scope is public+untrusted: a real worker must not echo private
    // data there; this echo only repeats what the group already said.
    const text = '收到：' + claim.messages.join(' / ');
    run(['reply', claim.batch], JSON.stringify({ text }));
  } catch (e) {
    console.error('worker loop error:', e.message);
    await new Promise(r => setTimeout(r, 5000));
  }
}
