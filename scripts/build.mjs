import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const hardened = args.includes('--hardened');
const dirOnly = args.includes('--dir');

const eCache = process.env.electron_config_cache || path.join(root, '.tmp', 'cache', 'electron');
const ebCache = process.env.ELECTRON_BUILDER_CACHE || path.join(root, '.tmp', 'cache', 'electron-builder');
fs.mkdirSync(eCache, { recursive: true });
fs.mkdirSync(ebCache, { recursive: true });

const env = {
  ...process.env,
  electron_config_cache: eCache,
  ELECTRON_CONFIG_CACHE: eCache,
  ELECTRON_CACHE: eCache,
  ELECTRON_BUILDER_CACHE: ebCache,
  CSC_IDENTITY_AUTO_DISCOVERY: 'false'
};

const configFile = hardened ? 'electron-builder.hardened.json' : 'electron-builder.json';
const cliJs = path.join(root, 'node_modules', 'electron-builder', 'cli.js');

const ebArgs = ['--config', configFile];
if (process.platform === 'win32') {
  ebArgs.push('--win');
  if (!hardened && !dirOnly) ebArgs.push('nsis');
} else if (process.platform === 'darwin') {
  ebArgs.push('--mac');
} else {
  ebArgs.push('--linux');
}
if (dirOnly) {
  ebArgs.push('--dir');
}
ebArgs.push('--publish', 'never');

const start = Date.now();
console.log(`Building with ${configFile}: node ${cliJs} ${ebArgs.join(' ')}`);
const res = spawnSync(process.execPath, [cliJs, ...ebArgs], {
  cwd: root,
  env,
  stdio: 'inherit'
});
const seconds = ((Date.now() - start) / 1000).toFixed(2);
if (res.status !== 0) {
  console.error(`Build failed after ${seconds}s with exit code ${res.status}`);
  process.exit(res.status ?? 1);
}
console.log(`Build finished in ${seconds}s`);
