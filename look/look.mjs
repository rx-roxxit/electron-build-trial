#!/usr/bin/env node
/**
 * Generic Electron app driver using Playwright's _electron API.
 *
 * Usage:
 *   node look/look.mjs --app <dir-with-package.json | built-executable | .app> \
 *                      --steps <steps.json> --out <dir> \
 *                      [--timeout <ms>] [--close-timeout <ms>] \
 *                      [--window-timeout <ms>] [--user-data-dir <dir>] \
 *                      [--no-sandbox] [--launch-args <json-array>]
 *
 * Exit codes:
 *   0 = ok
 *   1 = app_fault
 *   2 = could_not_check
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { _electron as electron } from 'playwright';

const require = createRequire(import.meta.url);

const EXIT_OK = 0;
const EXIT_APP_FAULT = 1;
const EXIT_COULD_NOT_CHECK = 2;

const OUTCOME_BY_CODE = {
  [EXIT_OK]: 'ok',
  [EXIT_APP_FAULT]: 'app_fault',
  [EXIT_COULD_NOT_CHECK]: 'could_not_check'
};

function parseArgs(argv) {
  const args = {
    app: null,
    steps: null,
    out: null,
    timeout: 60000,
    windowTimeout: 10000,
    closeTimeout: 4000,
    userDataDir: null,
    noSandbox: false,
    launchArgs: [],
    extraEnv: {}
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${token}`);
      }
      return argv[++i];
    };
    switch (token) {
      case '--app':
        args.app = next();
        break;
      case '--steps':
        args.steps = next();
        break;
      case '--out':
        args.out = next();
        break;
      case '--timeout':
        args.timeout = Number(next());
        break;
      case '--window-timeout':
        args.windowTimeout = Number(next());
        break;
      case '--close-timeout':
        args.closeTimeout = Number(next());
        break;
      case '--user-data-dir':
        args.userDataDir = next();
        break;
      case '--no-sandbox':
        args.noSandbox = true;
        break;
      case '--launch-args':
        args.launchArgs = JSON.parse(next());
        if (!Array.isArray(args.launchArgs)) {
          throw new Error('--launch-args must be a JSON array');
        }
        break;
      case '--env': {
        const parsed = JSON.parse(next());
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('--env must be a JSON object');
        }
        args.extraEnv = parsed;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${token}`);
    }
  }
  return args;
}

function stripAnsi(text) {
  return String(text || '').replace(/\u001b\[[0-9;]*m/g, '');
}

function firstMeaningfulLine(text) {
  if (!text) return '';
  const lines = stripAnsi(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const errorLine = lines.find((l) =>
    /(App threw an error during load|Uncaught|SyntaxError|ReferenceError|TypeError|RangeError|Error:)/i.test(
      l
    )
  );
  return (errorLine || lines[0] || '').replace(/^-\s*\[pid=\d+\]\[err\]\s*/i, '').slice(0, 240);
}

function isProcessAlive(pid) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function collectDescendantPids(rootPid) {
  if (!rootPid) return [];
  const pids = new Set([rootPid]);
  try {
    if (process.platform === 'win32') {
      const out = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress'
        ],
        { encoding: 'utf8', timeout: 5000 }
      );
      if (out.status === 0 && out.stdout.trim()) {
        const list = JSON.parse(out.stdout);
        const rows = Array.isArray(list) ? list : [list];
        let changed = true;
        while (changed) {
          changed = false;
          for (const row of rows) {
            if (pids.has(row.ParentProcessId) && !pids.has(row.ProcessId)) {
              pids.add(row.ProcessId);
              changed = true;
            }
          }
        }
      }
    } else {
      let frontier = [rootPid];
      while (frontier.length > 0) {
        const next = [];
        for (const parent of frontier) {
          const out = spawnSync('pgrep', ['-P', String(parent)], {
            encoding: 'utf8',
            timeout: 2000
          });
          if (out.status === 0 && out.stdout.trim()) {
            for (const line of out.stdout.split(/\r?\n/)) {
              const child = Number(line.trim());
              if (child > 0 && !pids.has(child)) {
                pids.add(child);
                next.push(child);
              }
            }
          }
        }
        frontier = next;
      }
    }
  } catch {
    // Best-effort process discovery only.
  }
  return Array.from(pids);
}

function forceKillTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      timeout: 5000
    });
    return;
  }
  const tree = collectDescendantPids(pid);
  // Kill children first, then root.
  for (const childPid of tree.reverse()) {
    try {
      process.kill(childPid, 'SIGKILL');
    } catch {
      // Already exited.
    }
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Not a process group leader or already exited.
  }
}

function listProcessesAlive(pids) {
  const unique = Array.from(new Set((pids || []).filter((p) => Number.isInteger(p) && p > 0)));
  const alive = [];
  for (const pid of unique) {
    if (isProcessAlive(pid)) {
      alive.push({ pid, name: getProcessName(pid) });
    }
  }
  return alive;
}

function getProcessName(pid) {
  try {
    if (process.platform === 'win32') {
      const out = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).ProcessName`
        ],
        { encoding: 'utf8', timeout: 3000 }
      );
      return out.stdout.trim() || 'unknown';
    }
    const out = spawnSync('ps', ['-p', String(pid), '-o', 'comm='], {
      encoding: 'utf8',
      timeout: 2000
    });
    return out.stdout.trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

function getTreeMemoryBytes(rootPid) {
  if (!rootPid) return 0;
  try {
    if (process.platform === 'win32') {
      const pids = collectDescendantPids(rootPid);
      if (pids.length === 0) return 0;
      const list = pids.join(',');
      const out = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `(Get-Process -Id ${list} -ErrorAction SilentlyContinue | Measure-Object -Property WorkingSet64 -Sum).Sum`
        ],
        { encoding: 'utf8', timeout: 4000 }
      );
      const val = Number(out.stdout.trim());
      return Number.isFinite(val) ? val : 0;
    }
    const pids = collectDescendantPids(rootPid);
    if (pids.length === 0) return 0;
    const out = spawnSync('ps', ['-p', pids.join(','), '-o', 'rss='], {
      encoding: 'utf8',
      timeout: 2000
    });
    const kb = out.stdout
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((n) => Number.isFinite(n))
      .reduce((a, b) => a + b, 0);
    return kb * 1024;
  } catch {
    return 0;
  }
}

function resolveElectronBinary(appDir) {
  if (process.env.ELECTRON_BIN && fs.existsSync(process.env.ELECTRON_BIN)) {
    return process.env.ELECTRON_BIN;
  }
  const candidates = [];
  if (appDir) {
    try {
      const appRequire = createRequire(path.join(appDir, 'package.json'));
      candidates.push(appRequire('electron'));
    } catch {
      // Fall back to driver's electron dependency.
    }
  }
  try {
    candidates.push(require('electron'));
  } catch {
    // Not installed in driver workspace.
  }
  for (const c of candidates) {
    if (typeof c === 'string' && fs.existsSync(c)) {
      return c;
    }
  }
  return null;
}

function resolveMacAppExecutable(appBundlePath) {
  const infoPlist = path.join(appBundlePath, 'Contents', 'Info.plist');
  const macOsDir = path.join(appBundlePath, 'Contents', 'MacOS');
  if (fs.existsSync(infoPlist)) {
    const xml = fs.readFileSync(infoPlist, 'utf8');
    const match = xml.match(
      /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>\s*([^<]+?)\s*<\/string>/
    );
    if (match) {
      const exe = path.join(macOsDir, match[1]);
      if (fs.existsSync(exe)) return exe;
    }
  }
  if (fs.existsSync(macOsDir)) {
    const entries = fs.readdirSync(macOsDir);
    if (entries.length > 0) {
      return path.join(macOsDir, entries[0]);
    }
  }
  return null;
}

function resolveAppTarget(appArg) {
  if (!appArg) {
    return { error: 'Missing required --app argument.' };
  }
  const absPath = path.resolve(appArg);
  if (!fs.existsSync(absPath)) {
    return { error: `App path does not exist: ${absPath}` };
  }
  const stat = fs.statSync(absPath);
  if (stat.isDirectory()) {
    if (absPath.endsWith('.app')) {
      const exe = resolveMacAppExecutable(absPath);
      if (!exe) {
        return { error: `Could not locate executable inside macOS app bundle: ${absPath}` };
      }
      return { mode: 'binary', executablePath: exe, args: [], cwd: path.dirname(absPath) };
    }
    const pkgPath = path.join(absPath, 'package.json');
    if (!fs.existsSync(pkgPath)) {
      return { error: `Directory does not contain package.json: ${absPath}` };
    }
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch (err) {
      return { error: `Invalid package.json in ${absPath}: ${err.message}` };
    }
    const mainRel = pkg.main || 'index.js';
    const mainAbs = path.resolve(absPath, mainRel);
    if (!fs.existsSync(mainAbs)) {
      return { error: `App entry file not found: ${mainAbs}` };
    }
    const electronBin = resolveElectronBinary(absPath);
    if (!electronBin) {
      return { error: 'Could not locate Electron binary to launch source app.' };
    }
    return { mode: 'source', executablePath: electronBin, args: [absPath], cwd: absPath };
  }

  if (process.platform !== 'win32') {
    try {
      fs.accessSync(absPath, fs.constants.X_OK);
    } catch {
      return { error: `App executable is not marked executable: ${absPath}` };
    }
  }
  return { mode: 'binary', executablePath: absPath, args: [], cwd: path.dirname(absPath) };
}

async function readInspectFuseState(executablePath) {
  try {
    const fuses = await import('@electron/fuses');
    if (!fuses.getCurrentFuseWire || !fuses.FuseV1Options || !fuses.FuseState) return null;
    const wire = await fuses.getCurrentFuseWire(executablePath);
    if (!wire) return null;
    const inspectOpt = fuses.FuseV1Options.EnableNodeCliInspectArguments;
    const runAsNodeOpt = fuses.FuseV1Options.RunAsNode;
    const asBool = (val) => {
      if (val === fuses.FuseState.ENABLE) return true;
      if (val === fuses.FuseState.DISABLE || val === fuses.FuseState.REMOVED) return false;
      return null;
    };
    return {
      nodeCliInspectEnabled: asBool(wire[inspectOpt]),
      runAsNodeEnabled: asBool(wire[runAsNodeOpt])
    };
  } catch {
    return null;
  }
}

function buildLocator(page, step) {
  if (step.role) {
    const opts = {};
    if (step.name !== undefined) {
      opts.name = step.name;
      if (step.exact !== undefined) opts.exact = Boolean(step.exact);
    }
    return page.getByRole(step.role, opts);
  }
  if (step.label !== undefined) {
    return page.getByLabel(step.label, { exact: Boolean(step.exact) });
  }
  if (step.placeholder !== undefined) {
    return page.getByPlaceholder(step.placeholder, { exact: Boolean(step.exact) });
  }
  if (step.text !== undefined) {
    return page.getByText(step.text, { exact: Boolean(step.exact) });
  }
  throw new Error(`Step "${step.action}" requires role, label, placeholder, or text.`);
}

async function snapshotWindows(electronApp) {
  const pages = electronApp.windows();
  const list = [];
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    if (p.isClosed()) continue;
    try {
      const title = await p.title();
      const url = p.url();
      const size = await p.evaluate(() => ({
        width: window.outerWidth || window.innerWidth,
        height: window.outerHeight || window.innerHeight
      }));
      list.push({ index: i, title, url, width: size.width, height: size.height });
    } catch {
      list.push({ index: i, title: '<unavailable>', url: p.url(), width: null, height: null });
    }
  }
  return list;
}

async function recordWindow(page, registry) {
  if (page.isClosed()) return;
  try {
    const title = await page.title();
    const url = page.url();
    const size = await page.evaluate(() => ({
      width: window.outerWidth || window.innerWidth,
      height: window.outerHeight || window.innerHeight
    }));
    const key = `${url}|${title}`;
    const existing = registry.find((w) => `${w.url}|${w.title}` === key);
    if (existing) {
      existing.width = size.width;
      existing.height = size.height;
    } else {
      registry.push({ title, url, width: size.width, height: size.height });
    }
  } catch {
    // Window may be navigating or closing.
  }
}

async function main() {
  const startedAt = Date.now();
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(EXIT_COULD_NOT_CHECK);
  }

  if (!args.out || !args.steps || !args.app) {
    process.stderr.write('Usage: node look/look.mjs --app <path> --steps <file> --out <dir>\n');
    process.exit(EXIT_COULD_NOT_CHECK);
  }

  const outDir = path.resolve(args.out);
  fs.mkdirSync(outDir, { recursive: true });

  const result = {
    outcome: 'could_not_check',
    reason: 'Run did not complete.',
    app: args.app,
    mode: null,
    stoppedAt: -1,
    totalDurationMs: 0,
    steps: [],
    windows: [],
    errors: [],
    consoleMessages: [],
    dialogs: [],
    menus: [],
    screenshots: [],
    memoryPeakBytes: 0,
    userDataDir: null,
    processesLeft: []
  };

  function writeResultAndExit(exitCode, reason) {
    result.outcome = OUTCOME_BY_CODE[exitCode];
    result.reason = reason;
    result.totalDurationMs = Date.now() - startedAt;
    fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(result, null, 2), 'utf8');
    process.exit(exitCode);
  }

  const target = resolveAppTarget(args.app);
  if (target.error) {
    writeResultAndExit(EXIT_COULD_NOT_CHECK, target.error);
  }
  result.mode = target.mode;

  const stepsPath = path.resolve(args.steps);
  if (!fs.existsSync(stepsPath)) {
    writeResultAndExit(EXIT_COULD_NOT_CHECK, `Steps file does not exist: ${stepsPath}`);
  }
  let steps;
  try {
    const raw = JSON.parse(fs.readFileSync(stepsPath, 'utf8'));
    steps = Array.isArray(raw) ? raw : raw.steps;
    if (!Array.isArray(steps)) {
      throw new Error('Steps file must be an array or an object with a "steps" array.');
    }
  } catch (err) {
    writeResultAndExit(EXIT_COULD_NOT_CHECK, `Invalid steps file: ${err.message}`);
  }

  const stepsDir = path.dirname(stepsPath);
  const ownedTempDirs = [];
  let userDataDir = args.userDataDir ? path.resolve(args.userDataDir) : null;
  if (userDataDir) {
    fs.mkdirSync(userDataDir, { recursive: true });
  } else {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'look-userdata-'));
    ownedTempDirs.push(userDataDir);
  }
  result.userDataDir = userDataDir;

  const deadline = startedAt + args.timeout;
  const remainingMs = () => Math.max(250, deadline - Date.now());

  const childEnv = { ...process.env, ...args.extraEnv };
  // Prevent Electron from running as plain Node if parent environment sets this.
  delete childEnv.ELECTRON_RUN_AS_NODE;

  const launchArgs = [...target.args, `--user-data-dir=${userDataDir}`, ...args.launchArgs];
  if (args.noSandbox && !launchArgs.includes('--no-sandbox')) {
    launchArgs.push('--no-sandbox');
  }

  let electronApp = null;
  let rootPid = null;
  let trackedPids = [];
  let appExited = false;
  let appExitCode = null;
  let appExitSignal = null;
  const stderrChunks = [];
  const stdoutChunks = [];
  const pageErrors = [];
  const attachedPages = new WeakSet();
  let killedForTimeout = false;
  let exitCode = EXIT_COULD_NOT_CHECK;
  let finalReason = 'Unknown error.';
  let finalized = false;

  const masterTimer = setTimeout(() => {
    killedForTimeout = true;
    if (rootPid) {
      forceKillTree(rootPid);
    }
  }, args.timeout);
  masterTimer.unref();

  // Playwright 1.66.1 can emit an unhandled TimeoutError from _ProgressController.run
  // when _electron.launch times out (for example, when fuses disable --inspect).
  process.on('unhandledRejection', (err) => {
    if (finalized) return;
    finalized = true;
    const msg = stripAnsi(err?.message || String(err));
    if (rootPid && isProcessAlive(rootPid)) {
      forceKillTree(rootPid);
    }
    result.errors.push(`unhandledRejection: ${msg.slice(0, 400)}`);
    result.processesLeft = listProcessesAlive(trackedPids);
    writeResultAndExit(
      EXIT_COULD_NOT_CHECK,
      `Could not launch or attach to the app: ${firstMeaningfulLine(msg)}`
    );
  });

  function attachPageListeners(page) {
    if (attachedPages.has(page)) return;
    attachedPages.add(page);
    page.on('pageerror', (err) => {
      const msg = `pageerror: ${err.message}`;
      pageErrors.push(msg);
      result.errors.push(msg);
    });
    page.on('console', (msg) => {
      const text = msg.text();
      if (msg.type() === 'error') {
        result.errors.push(`console.error: ${text}`);
      }
      if (msg.type() === 'error' || msg.type() === 'warning') {
        result.consoleMessages.push({ type: msg.type(), text });
      }
    });
    page.on('load', () => {
      recordWindow(page, result.windows).catch(() => {});
    });
    page.on('close', () => {
      // Nothing to do.
    });
  }

  async function sampleMemory() {
    if (!rootPid) return;
    const bytes = getTreeMemoryBytes(rootPid);
    if (bytes > result.memoryPeakBytes) {
      result.memoryPeakBytes = bytes;
    }
  }

  async function cleanupTempDirs() {
    for (const dir of ownedTempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup locks on Windows after forced exit.
      }
    }
  }

  async function gracefulOrForceClose(closeTimeoutMs) {
    if (!electronApp) {
      if (rootPid && isProcessAlive(rootPid)) {
        forceKillTree(rootPid);
      }
      return { clean: true };
    }

    if (rootPid) {
      trackedPids = Array.from(new Set([...trackedPids, ...collectDescendantPids(rootPid)]));
    }

    let closed = appExited;
    if (!closed) {
      const closePromise = (async () => {
        try {
          await electronApp.evaluate(({ app }) => {
            setTimeout(() => app.quit(), 0);
          });
        } catch {
          // Process may already be shutting down or disconnected.
        }
        try {
          await electronApp.close();
        } catch {
          // Ignore close error if process is already gone.
        }
      })();

      const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve('timeout'), closeTimeoutMs));
      const race = await Promise.race([closePromise.then(() => 'done'), timeoutPromise]);
      closed = race === 'done' && !isProcessAlive(rootPid);
    }

    if (!closed && rootPid && isProcessAlive(rootPid)) {
      forceKillTree(rootPid);
      await new Promise((r) => setTimeout(r, 300));
      return { clean: false };
    }
    return { clean: true };
  }

  function handleSignal(signal) {
    if (rootPid) forceKillTree(rootPid);
    writeResultAndExit(EXIT_COULD_NOT_CHECK, `Driver interrupted by ${signal}.`);
  }
  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));

  try {
    if (target.mode === 'binary') {
      const fuseState = await readInspectFuseState(target.executablePath);
      if (fuseState && fuseState.nodeCliInspectEnabled === false) {
        result.errors.push(
          'fuse check: EnableNodeCliInspectArguments is DISABLED (48) on executable.'
        );
        exitCode = EXIT_COULD_NOT_CHECK;
        finalReason =
          'Could not attach to the app because Electron fuse EnableNodeCliInspectArguments is disabled.';
        return;
      }
    }

    const launchTimeout = Math.min(12000, remainingMs());
    try {
      electronApp = await electron.launch({
        executablePath: target.executablePath,
        args: launchArgs,
        cwd: target.cwd,
        env: childEnv,
        timeout: launchTimeout
      });
    } catch (err) {
      const msg = stripAnsi(err?.message || String(err));
      const pidMatch = msg.match(/\[pid=(\d+)\]/);
      if (pidMatch) {
        const leakedPid = Number(pidMatch[1]);
        if (leakedPid > 0) {
          trackedPids.push(leakedPid);
          if (isProcessAlive(leakedPid)) forceKillTree(leakedPid);
        }
      }
      const stderrLine = firstMeaningfulLine(msg);
      const hasAppStartupError =
        /App threw an error during load|\[err\]\s*(Uncaught|SyntaxError|ReferenceError|TypeError|RangeError|Error:)/i.test(
          msg
        );
      const processClosedEarly =
        /Process failed to launch|Target page, context or browser has been closed|exit code [1-9]/i.test(
          msg
        );
      if (hasAppStartupError || (processClosedEarly && /Error:|Exception|throw|code [1-9]/i.test(msg))) {
        result.errors.push(stderrLine || msg.slice(0, 300));
        exitCode = EXIT_APP_FAULT;
        finalReason = `App crashed during startup: ${stderrLine || 'non-zero exit'}`;
        return;
      }
      result.errors.push(msg.slice(0, 400));
      exitCode = EXIT_COULD_NOT_CHECK;
      finalReason = `Could not launch or attach to the app: ${stderrLine || msg.slice(0, 180)}`;
      return;
    }

    const child = electronApp.process();
    rootPid = child?.pid ?? null;
    if (rootPid) trackedPids.push(rootPid);

    child?.stderr?.on('data', (buf) => {
      stderrChunks.push(buf.toString('utf8'));
    });
    child?.stdout?.on('data', (buf) => {
      stdoutChunks.push(buf.toString('utf8'));
    });
    child?.once('exit', (code, signal) => {
      appExited = true;
      appExitCode = code;
      appExitSignal = signal;
    });

    electronApp.on('window', (page) => {
      attachPageListeners(page);
    });

    // Wait for first window.
    let activePage = null;
    const firstWinTimeout = Math.min(args.windowTimeout, remainingMs());
    try {
      activePage = await electronApp.firstWindow({ timeout: firstWinTimeout });
      attachPageListeners(activePage);
      await activePage.waitForLoadState('domcontentloaded', {
        timeout: Math.min(5000, remainingMs())
      });
      await new Promise((r) => setTimeout(r, 150));
      await recordWindow(activePage, result.windows);
      await sampleMemory();
    } catch (err) {
      const stderrText = stderrChunks.join('');
      if (appExited) {
        const line = firstMeaningfulLine(stderrText) || `exit code ${appExitCode ?? appExitSignal}`;
        if (stderrText.trim()) result.errors.push(stderrText.trim().slice(0, 500));
        exitCode = EXIT_APP_FAULT;
        finalReason = `App exited before opening a window: ${line}`;
      } else if (killedForTimeout) {
        exitCode = EXIT_APP_FAULT;
        finalReason = `App stayed running without opening a window before the ${args.timeout}ms timeout.`;
      } else {
        exitCode = EXIT_APP_FAULT;
        finalReason = `App stayed running but never opened a window within ${firstWinTimeout}ms.`;
      }
      return;
    }

    // Track current windows already open.
    for (const p of electronApp.windows()) {
      attachPageListeners(p);
    }

    let explicitlyClosed = false;

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const stepStart = Date.now();
      result.stoppedAt = i;

      if (killedForTimeout || Date.now() >= deadline) {
        result.steps.push({
          index: i,
          action: step.action,
          status: 'failed',
          durationMs: 0,
          detail: 'Total timeout exceeded'
        });
        exitCode = EXIT_APP_FAULT;
        finalReason = `Total timeout of ${args.timeout}ms exceeded at step ${i} (${step.action}).`;
        return;
      }

      const stepTimeout = Math.min(step.timeout ?? 5000, remainingMs());

      try {
        switch (step.action) {
          case 'waitForText': {
            const loc = buildLocator(activePage, { text: step.text, exact: step.exact });
            await loc.first().waitFor({ state: 'visible', timeout: stepTimeout });
            break;
          }
          case 'click': {
            const loc = buildLocator(activePage, step);
            await loc.first().click({ timeout: stepTimeout });
            break;
          }
          case 'type':
          case 'fill': {
            const loc = buildLocator(activePage, step);
            if (step.clear === false) {
              await loc.first().type(String(step.value ?? step.text ?? ''), { timeout: stepTimeout });
            } else {
              await loc.first().fill(String(step.value ?? step.text ?? ''), { timeout: stepTimeout });
            }
            break;
          }
          case 'assertText': {
            const expectPresent = step.present !== false;
            const loc = buildLocator(activePage, { text: step.text, exact: step.exact });
            if (expectPresent) {
              await loc.first().waitFor({ state: 'visible', timeout: stepTimeout });
            } else {
              await loc.first().waitFor({ state: 'hidden', timeout: stepTimeout });
            }
            break;
          }
          case 'switchWindow': {
            const targetTime = Date.now() + stepTimeout;
            let matched = null;
            while (Date.now() < targetTime) {
              const pages = electronApp.windows().filter((p) => !p.isClosed());
              for (let wIdx = 0; wIdx < pages.length; wIdx++) {
                const p = pages[wIdx];
                attachPageListeners(p);
                let title = '';
                try {
                  title = await p.title();
                } catch {
                  continue;
                }
                const url = p.url();
                if (step.title !== undefined && title.includes(step.title)) {
                  matched = p;
                  break;
                }
                if (step.url !== undefined && url.includes(step.url)) {
                  matched = p;
                  break;
                }
                if (step.index !== undefined && wIdx === step.index) {
                  matched = p;
                  break;
                }
              }
              if (matched) break;
              await new Promise((r) => setTimeout(r, 100));
            }
            if (!matched) {
              throw new Error(
                `No window matched switchWindow criteria (${JSON.stringify({
                  title: step.title,
                  url: step.url,
                  index: step.index
                })})`
              );
            }
            activePage = matched;
            await activePage.waitForLoadState('domcontentloaded', {
              timeout: Math.min(3000, remainingMs())
            });
            await recordWindow(activePage, result.windows);
            break;
          }
          case 'closeWindow': {
            await activePage.close();
            const remaining = electronApp.windows().filter((p) => !p.isClosed());
            if (remaining.length > 0) {
              activePage = remaining[0];
            }
            break;
          }
          case 'mockDialog':
          case 'answerDialog': {
            const method = step.method;
            if (!method) throw new Error('mockDialog requires "method".');
            const response = structuredClone(step.response ?? {});
            if (step.tempFileContent !== undefined) {
              const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'look-dialog-'));
              ownedTempDirs.push(tmpDir);
              const tmpFile = path.join(tmpDir, step.tempFileName || 'input.txt');
              fs.writeFileSync(tmpFile, String(step.tempFileContent), 'utf8');
              response.filePaths = [tmpFile];
              response.filePath = tmpFile;
            } else if (Array.isArray(response.filePaths)) {
              response.filePaths = response.filePaths.map((p) =>
                path.isAbsolute(p) ? p : path.resolve(stepsDir, p)
              );
            }
            await electronApp.evaluate(
              ({ dialog }, payload) => {
                globalThis.__lookDialogCalls = globalThis.__lookDialogCalls || {};
                globalThis.__lookDialogCalls[payload.method] =
                  globalThis.__lookDialogCalls[payload.method] || [];
                const isSync = payload.method.endsWith('Sync');
                dialog[payload.method] = isSync
                  ? (...callArgs) => {
                      globalThis.__lookDialogCalls[payload.method].push(
                        callArgs.map((a) => (typeof a === 'object' ? { ...a } : a))
                      );
                      return payload.response;
                    }
                  : async (...callArgs) => {
                      globalThis.__lookDialogCalls[payload.method].push(
                        callArgs.map((a) => (typeof a === 'object' ? { ...a } : a))
                      );
                      return payload.response;
                    };
              },
              { method, response }
            );
            result.dialogs.push({ method, response });
            break;
          }
          case 'assertDialogCalled': {
            const method = step.method;
            const minCount = step.minCount ?? 1;
            const count = await electronApp.evaluate(({ }, m) => {
              return (globalThis.__lookDialogCalls?.[m] || []).length;
            }, method);
            if (count < minCount) {
              throw new Error(`Expected dialog.${method} to be called at least ${minCount} time(s), got ${count}.`);
            }
            break;
          }
          case 'triggerMenu': {
            const menuPath = Array.isArray(step.path)
              ? step.path
              : step.label
                ? [step.label]
                : null;
            if (!menuPath || menuPath.length === 0) {
              throw new Error('triggerMenu requires "path" or "label".');
            }
            const info = await electronApp.evaluate(({ Menu, BrowserWindow }, targetPath) => {
              const menu = Menu.getApplicationMenu();
              if (!menu) return { ok: false, error: 'No application menu set.', tree: [] };
              const describe = (items) =>
                items.map((it) => ({
                  label: it.label,
                  submenu: it.submenu ? describe(it.submenu.items) : undefined
                }));
              const tree = describe(menu.items);
              let currentItems = menu.items;
              let found = null;
              for (let idx = 0; idx < targetPath.length; idx++) {
                const want = targetPath[idx];
                const match = currentItems.find((it) => it.label === want);
                if (!match) {
                  return { ok: false, error: `Menu item not found: ${want}`, tree };
                }
                if (idx === targetPath.length - 1) {
                  found = match;
                } else if (match.submenu) {
                  currentItems = match.submenu.items;
                } else {
                  return { ok: false, error: `Menu item has no submenu: ${want}`, tree };
                }
              }
              if (typeof found.click !== 'function') {
                return { ok: false, error: `Menu item is not clickable: ${found.label}`, tree };
              }
              const focused = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
              found.click(found, focused, {});
              return { ok: true, tree };
            }, menuPath);
            result.menus = info.tree;
            if (!info.ok) {
              throw new Error(info.error);
            }
            break;
          }
          case 'screenshot': {
            const fileName = step.file || `step-${i}.png`;
            const targetPath = path.join(outDir, fileName);
            await activePage.screenshot({
              path: targetPath,
              fullPage: Boolean(step.fullPage),
              timeout: stepTimeout
            });
            result.screenshots.push(fileName);
            break;
          }
          case 'sleep': {
            await new Promise((r) => setTimeout(r, step.ms ?? 250));
            break;
          }
          case 'close': {
            explicitlyClosed = true;
            const closeRes = await gracefulOrForceClose(args.closeTimeout);
            if (!closeRes.clean) {
              throw new Error(
                `App refused to quit within ${args.closeTimeout}ms and had to be force-killed.`
              );
            }
            break;
          }
          default:
            throw new Error(`Unknown step action: ${step.action}`);
        }

        // Sample memory periodically instead of after every step to avoid PowerShell overhead.
        if (i === 0 || i === steps.length - 1 || i % 10 === 0) {
          await sampleMemory();
        }
        result.steps.push({
          index: i,
          action: step.action,
          status: 'ok',
          durationMs: Date.now() - stepStart
        });
      } catch (err) {
        const errMsg = firstMeaningfulLine(err?.message || String(err));
        const extraPageErr =
          pageErrors.length > 0 ? ` (page error: ${firstMeaningfulLine(pageErrors[0])})` : '';
        result.steps.push({
          index: i,
          action: step.action,
          status: 'failed',
          durationMs: Date.now() - stepStart,
          detail: errMsg
        });
        result.errors.push(`step ${i} (${step.action}): ${errMsg}`);
        exitCode = EXIT_APP_FAULT;
        finalReason = `Step ${i} (${step.action}) failed: ${errMsg}${extraPageErr}`;
        return;
      }
    }

    if (!explicitlyClosed) {
      const closeRes = await gracefulOrForceClose(args.closeTimeout);
      if (!closeRes.clean) {
        exitCode = EXIT_APP_FAULT;
        finalReason = `App refused to quit within ${args.closeTimeout}ms and had to be force-killed.`;
        return;
      }
    }

    result.stoppedAt = steps.length;
    exitCode = EXIT_OK;
    finalReason = `All ${steps.length} step(s) completed and app closed cleanly.`;
  } finally {
    finalized = true;
    clearTimeout(masterTimer);
    if (electronApp || (rootPid && isProcessAlive(rootPid))) {
      await gracefulOrForceClose(Math.min(args.closeTimeout, 2500));
    }
    if (rootPid && isProcessAlive(rootPid)) {
      forceKillTree(rootPid);
      await new Promise((r) => setTimeout(r, 300));
    }
    const stderrText = stderrChunks.join('').trim();
    if (stderrText && exitCode !== EXIT_OK) {
      const summary = stderrText.slice(0, 500);
      if (!result.errors.some((e) => e.includes(firstMeaningfulLine(summary)))) {
        result.errors.push(`stderr: ${summary}`);
      }
    }
    result.processesLeft = listProcessesAlive(trackedPids);
    await cleanupTempDirs();
    writeResultAndExit(exitCode, finalReason);
  }
}

main().catch((err) => {
  process.stderr.write(`Fatal driver error: ${err?.stack || err}\n`);
  process.exit(EXIT_COULD_NOT_CHECK);
});
