// Short-link resolver: choose engine by host.
// cuty.io -> Puppeteer chain; srnky.com -> SeleniumBase UC; unknown -> SBase then Puppeteer.
import { spawn } from 'node:child_process';

const link = process.env.SHORT_LINK || '';
let host = '';
try { host = new URL(link).hostname.toLowerCase(); } catch {}
const run = (cmd, args) => new Promise(resolve => {
  const child = spawn(cmd, args, { env: process.env, stdio: 'inherit' });
  child.on('error', () => resolve(1));
  child.on('close', code => resolve(code ?? 1));
});

const python = process.env.PYTHON || 'python3';
if (host.endsWith('srnky.com')) {
  console.log('resolver: srnky -> SeleniumBase UC');
  process.exit(await run(python, ['resolve_sbase.py']));
}
if (host.endsWith('cuty.io') || host.endsWith('cuttty.com')) {
  if (process.env.CUTY_CDP === '1') {
    console.log('resolver: cuty -> SeleniumBase CDP Mode');
    process.exit(await run(python, ['resolve_cdp_cuty.py']));
  }
  console.log('resolver: cuty -> SeleniumBase UC (pella-sb flow)');
  process.exit(await run(python, ['resolve_sbase_cuty.py']));
}

console.log(`resolver: unknown host=${host || '?'} -> SeleniumBase then Puppeteer`);
const sbase = await run(python, ['resolve_sbase.py']);
if (sbase === 0) process.exit(0);
process.exit(await run(process.execPath, ['resolve_puppeteer.mjs']));
