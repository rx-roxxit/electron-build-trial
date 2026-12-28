import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

const eCache = process.env.electron_config_cache || path.join(root, '.tmp', 'cache', 'electron');
const ebCache = process.env.ELECTRON_BUILDER_CACHE || path.join(root, '.tmp', 'cache', 'electron-builder');
fs.mkdirSync(eCache, { recursive: true });
fs.mkdirSync(ebCache, { recursive: true });

const baseEnv = {
  ...process.env,
  electron_config_cache: eCache,
  ELECTRON_CONFIG_CACHE: eCache,
  ELECTRON_CACHE: eCache,
  ELECTRON_BUILDER_CACHE: ebCache,
  CSC_IDENTITY_AUTO_DISCOVERY: 'false'
};

// Trigger Electron download into local cache if not yet present.
process.env.electron_config_cache = eCache;
process.env.ELECTRON_CONFIG_CACHE = eCache;
process.env.ELECTRON_CACHE = eCache;
const electronExe = require('electron');
if (!electronExe || !fs.existsSync(electronExe)) {
  console.error('Could not resolve or download Electron executable.');
  process.exit(2);
}

function builtPath(hardened) {
  const dir = hardened ? 'dist-hardened' : 'dist';
  const name = hardened ? 'QuickNotesHardened' : 'QuickNotes';
  if (process.platform === 'win32') {
    return path.join(root, dir, 'win-unpacked', `${name}.exe`);
  }
  if (process.platform === 'darwin') {
    const macDir = fs.existsSync(path.join(root, dir, 'mac-arm64')) ? 'mac-arm64' : 'mac';
    return path.join(root, dir, macDir, `${name}.app`);
  }
  return path.join(root, dir, 'linux-unpacked', name.toLowerCase());
}

function ensureBuilt(hardened) {
  const target = builtPath(hardened);
  if (fs.existsSync(target)) {
    return target;
  }
  console.log(`Missing ${hardened ? 'hardened' : 'normal'} build; building now...`);
  const args = [path.join(root, 'scripts', 'build.mjs')];
  if (hardened) args.push('--hardened');
  const res = spawnSync(process.execPath, args, {
    cwd: root,
    env: baseEnv,
    stdio: 'inherit'
  });
  if (res.status !== 0 || !fs.existsSync(target)) {
    console.error(`Failed to build ${hardened ? 'hardened' : 'normal'} app.`);
    process.exit(2);
  }
  return target;
}

const normalBuilt = ensureBuilt(false);
const hardenedBuilt = ensureBuilt(true);

const outBase = path.join(
  root,
  'results',
  process.platform === 'win32' ? 'windows-local' : `${process.platform}-local`
);
fs.mkdirSync(outBase, { recursive: true });

const lookScript = path.join(root, 'look', 'look.mjs');
const sampleSteps = path.join(root, 'look', 'steps.sample.json');
const basicSteps = path.join(root, 'look', 'steps.basic.json');

const cases = [
  {
    name: 'sample-source',
    app: path.join(root, 'sample-app'),
    steps: sampleSteps,
    expected: 'ok',
    timeout: 60000
  },
  {
    name: 'sample-built',
    app: normalBuilt,
    steps: sampleSteps,
    expected: 'ok',
    timeout: 60000
  },
  {
    name: 'faulty-exits',
    app: path.join(root, 'faulty', 'exits'),
    steps: basicSteps,
    expected: 'app_fault',
    timeout: 30000
  },
  {
    name: 'faulty-blank',
    app: path.join(root, 'faulty', 'blank'),
    steps: basicSteps,
    expected: 'app_fault',
    timeout: 30000
  },
  {
    name: 'faulty-no-window',
    app: path.join(root, 'faulty', 'no-window'),
    steps: basicSteps,
    expected: 'app_fault',
    timeout: 20000,
    extraArgs: ['--window-timeout', '4000']
  },
  {
    name: 'faulty-dead-button',
    app: path.join(root, 'faulty', 'dead-button'),
    steps: basicSteps,
    expected: 'app_fault',
    timeout: 30000
  },
  {
    name: 'faulty-will-not-close',
    app: path.join(root, 'faulty', 'will-not-close'),
    steps: basicSteps,
    expected: 'app_fault',
    timeout: 30000,
    extraArgs: ['--close-timeout', '2500']
  },
  {
    name: 'wrong-path',
    app: path.join(root, 'does-not-exist-app'),
    steps: basicSteps,
    expected: 'could_not_check',
    timeout: 15000
  },
  {
    name: 'hardened-built',
    app: hardenedBuilt,
    steps: basicSteps,
    expected: 'could_not_check',
    timeout: 25000
  }
];

const rows = [];
let allMatched = true;

for (const c of cases) {
  const caseOut = path.join(outBase, c.name);
  fs.rmSync(caseOut, { recursive: true, force: true });
  fs.mkdirSync(caseOut, { recursive: true });

  const userDataDir = path.join(root, '.tmp', 'userdata', c.name);
  fs.rmSync(userDataDir, { recursive: true, force: true });
  fs.mkdirSync(userDataDir, { recursive: true });

  const cmdArgs = [
    lookScript,
    '--app',
    c.app,
    '--steps',
    c.steps,
    '--out',
    caseOut,
    '--timeout',
    String(c.timeout),
    '--user-data-dir',
    userDataDir,
    ...(c.extraArgs || [])
  ];
  if (process.platform === 'linux') {
    cmdArgs.push('--no-sandbox');
  }

  const start = Date.now();
  const proc = spawnSync(process.execPath, cmdArgs, {
    cwd: root,
    env: baseEnv,
    encoding: 'utf8'
  });
  const wallSec = ((Date.now() - start) / 1000).toFixed(2);

  let parsed = null;
  const resultPath = path.join(caseOut, 'result.json');
  if (fs.existsSync(resultPath)) {
    parsed = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  }

  const actual = parsed?.outcome || 'missing_result';
  const expectedCode = c.expected === 'ok' ? 0 : c.expected === 'app_fault' ? 1 : 2;
  const procsLeft = parsed?.processesLeft?.length ?? -1;
  const match = actual === c.expected && proc.status === expectedCode && procsLeft === 0;
  if (!match) allMatched = false;

  rows.push({
    case: c.name,
    expected: c.expected,
    actual,
    exit: proc.status,
    seconds: wallSec,
    procsLeft,
    memMB: parsed?.memoryPeakBytes ? (parsed.memoryPeakBytes / (1024 * 1024)).toFixed(1) : '-',
    match: match ? 'PASS' : 'FAIL',
    reason: parsed?.reason || proc.stderr.trim().slice(0, 120)
  });

  // Clean per-case userData right after run.
  fs.rmSync(userDataDir, { recursive: true, force: true });
}

console.log('');
console.log('| Case | Expected | Actual | Exit | Sec | Left | Peak MB | Status | Reason |');
console.log('|---|---|---|---:|---:|---:|---:|---|---|');
for (const r of rows) {
  console.log(
    `| ${r.case} | ${r.expected} | ${r.actual} | ${r.exit} | ${r.seconds} | ${r.procsLeft} | ${r.memMB} | ${r.match} | ${r.reason.replace(/\|/g, '/')} |`
  );
}
console.log('');

fs.writeFileSync(path.join(outBase, 'summary.json'), JSON.stringify(rows, null, 2), 'utf8');

if (!allMatched) {
  console.error('One or more trial cases did not match expected outcomes.');
  process.exit(1);
}
console.log('All trial cases matched expected outcomes with 0 processes left.');
