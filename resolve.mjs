// Short-link resolver: SeleniumBase UC first, Puppeteer fallback second.
import { spawn } from 'node:child_process';

const run = (cmd, args) => new Promise(resolve => {
  const child = spawn(cmd, args, { env: process.env, stdio: 'inherit' });
  child.on('error', () => resolve(1));
  child.on('close', code => resolve(code ?? 1));
});

const python = process.env.PYTHON || 'python3';
console.log('resolver: trying SeleniumBase UC');
const sbase = await run(python, ['resolve_sbase.py']);
if (sbase === 0) process.exit(0);

if (process.env.SBASE_ONLY === '1') {
  console.log(`resolver: SeleniumBase failed (${sbase}), fallback disabled`);
  process.exit(sbase || 2);
}

console.log(`resolver: SeleniumBase failed (${sbase}), trying Puppeteer fallback`);
const fallback = await run(process.execPath, ['resolve_puppeteer.mjs']);
if (fallback !== 0) console.log(`resolver: Puppeteer fallback failed (exit=${fallback})`);
process.exit(fallback);
