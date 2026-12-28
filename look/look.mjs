#!/usr/bin/env node
/**
 * Generic Electron app driver using Playwright's _electron API,
 * with automatic CDP fallback for hardened builds whose inspect fuse is disabled.
 *
 * Usage:
 *   node look/look.mjs --app <dir-with-package.json | built-executable | .app> \
 *                      --steps <steps.json> --out <dir> \
 *                      [--visible] [--timeout <ms>] [--close-timeout <ms>] \
 *                      [--window-timeout <ms>] [--user-data-dir <dir>] \
 *                      [--no-sandbox] [--launch-args <json-array>]
 *
 * Exit codes:
 *   0 = ok
 *   1 = app_fault
 *   2 = could_not_check
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { _electron as electron, chromium } from 'playwright';

const require = createRequire(import.meta.url);

const EXIT_OK = 0;
const EXIT_APP_FAULT = 1;
const EXIT_COULD_NOT_CHECK = 2;

const OUTCOME_BY_CODE = {
  [EXIT_OK]: 'ok',
  [EXIT_APP_FAULT]: 'app_fault',
  [EXIT_COULD_NOT_CHECK]: 'could_not_check'
};

const VALID_ACTIONS = new Set([
  'waitForText',
  'click',
  'type',
  'fill',
  'assertText',
  'switchWindow',
  'closeWindow',
  'mockDialog',
  'answerDialog',
  'assertDialogCalled',
  'triggerMenu',
  'screenshot',
  'sleep',
  'close'
]);

const MAIN_PROCESS_ACTIONS = new Set([
  'mockDialog',
  'answerDialog',
  'assertDialogCalled',
  'triggerMenu'
]);

class DriverError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DriverError';
  }
}

class AppFaultError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AppFaultError';
  }
}

function parseArgs(argv) {
  const args = {
    app: null,
    steps: null,
    out: null,
    visible: false,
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
      case '--visible':
        args.visible = true;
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

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function validateSteps(steps) {
  if (!Array.isArray(steps)) {
    return 'Steps file must be an array or an object with a "steps" array.';
  }
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!isPlainObject(step)) {
      return `Step ${i} is invalid: expected an object.`;
    }
    if (!isNonEmptyString(step.action)) {
      return `Step ${i} is invalid: missing non-empty "action" string.`;
    }
    const action = step.action;
    if (!VALID_ACTIONS.has(action)) {
      return `Step ${i} (${action}) is invalid: unknown action "${action}".`;
    }
    if (
      step.timeout !== undefined &&
      (typeof step.timeout !== 'number' || !Number.isFinite(step.timeout) || step.timeout <= 0)
    ) {
      return `Step ${i} (${action}) is invalid: "timeout" must be a positive number.`;
    }

    switch (action) {
      case 'waitForText':
      case 'assertText':
        if (!isNonEmptyString(step.text)) {
          return `Step ${i} (${action}) is invalid: requires a non-empty "text" string.`;
        }
        if (action === 'assertText' && step.present !== undefined && typeof step.present !== 'boolean') {
          return `Step ${i} (${action}) is invalid: "present" must be a boolean.`;
        }
        if (step.exact !== undefined && typeof step.exact !== 'boolean') {
          return `Step ${i} (${action}) is invalid: "exact" must be a boolean.`;
        }
        break;
      case 'click': {
        const hasLocator =
          isNonEmptyString(step.role) ||
          isNonEmptyString(step.label) ||
          isNonEmptyString(step.placeholder) ||
          isNonEmptyString(step.text);
        if (!hasLocator) {
          return `Step ${i} (click) is invalid: requires one of "role", "label", "placeholder", or "text".`;
        }
        if (step.name !== undefined && typeof step.name !== 'string') {
          return `Step ${i} (click) is invalid: "name" must be a string.`;
        }
        break;
      }
      case 'type':
      case 'fill': {
        const hasTarget =
          isNonEmptyString(step.role) ||
          isNonEmptyString(step.label) ||
          isNonEmptyString(step.placeholder) ||
          isNonEmptyString(step.text);
        if (!hasTarget) {
          return `Step ${i} (${action}) is invalid: requires one of "role", "label", "placeholder", or "text" to locate the input.`;
        }
        const val = step.value !== undefined ? step.value : step.text;
        if (val === undefined || val === null || (typeof val !== 'string' && typeof val !== 'number')) {
          return `Step ${i} (${action}) is invalid: requires a "value" (or "text") to enter.`;
        }
        if (
          step.value === undefined &&
          !isNonEmptyString(step.role) &&
          !isNonEmptyString(step.label) &&
          !isNonEmptyString(step.placeholder)
        ) {
          return `Step ${i} (${action}) is invalid: requires "role", "label", or "placeholder" when using "text" as the value.`;
        }
        break;
      }
      case 'switchWindow': {
        const hasCriteria =
          isNonEmptyString(step.title) ||
          isNonEmptyString(step.url) ||
          (Number.isInteger(step.index) && step.index >= 0);
        if (!hasCriteria) {
          return `Step ${i} (switchWindow) is invalid: requires "title", "url", or non-negative integer "index".`;
        }
        break;
      }
      case 'mockDialog':
      case 'answerDialog':
        if (!isNonEmptyString(step.method)) {
          return `Step ${i} (${action}) is invalid: requires a non-empty "method" string.`;
        }
        if (step.response !== undefined && !isPlainObject(step.response)) {
          return `Step ${i} (${action}) is invalid: "response" must be an object.`;
        }
        if (step.tempFileContent !== undefined && typeof step.tempFileContent !== 'string') {
          return `Step ${i} (${action}) is invalid: "tempFileContent" must be a string.`;
        }
        break;
      case 'assertDialogCalled':
        if (!isNonEmptyString(step.method)) {
          return `Step ${i} (assertDialogCalled) is invalid: requires a non-empty "method" string.`;
        }
        if (step.minCount !== undefined && (!Number.isInteger(step.minCount) || step.minCount < 0)) {
          return `Step ${i} (assertDialogCalled) is invalid: "minCount" must be a non-negative integer.`;
        }
        break;
      case 'triggerMenu': {
        const hasPath = Array.isArray(step.path) && step.path.length > 0 && step.path.every(isNonEmptyString);
        const hasLabel = isNonEmptyString(step.label);
        if (!hasPath && !hasLabel) {
          return `Step ${i} (triggerMenu) is invalid: requires a non-empty "path" array or "label" string.`;
        }
        break;
      }
      case 'screenshot':
        if (step.file !== undefined) {
          if (!isNonEmptyString(step.file)) {
            return `Step ${i} (screenshot) is invalid: "file" must be a non-empty string.`;
          }
          const resolved = path.resolve(os.tmpdir(), 'out-check', step.file);
          const base = path.resolve(os.tmpdir(), 'out-check');
          if (!resolved.startsWith(base + path.sep)) {
            return `Step ${i} (screenshot) is invalid: "file" must stay inside the output folder.`;
          }
        }
        if (step.fullPage !== undefined && typeof step.fullPage !== 'boolean') {
          return `Step ${i} (screenshot) is invalid: "fullPage" must be a boolean.`;
        }
        break;
      case 'sleep':
        if (step.ms !== undefined && (typeof step.ms !== 'number' || !Number.isFinite(step.ms) || step.ms < 0)) {
          return `Step ${i} (sleep) is invalid: "ms" must be a non-negative number.`;
        }
        break;
      case 'closeWindow':
      case 'close':
        break;
    }
  }
  return null;
}

function sanitizeString(input) {
  let str = String(input);
  const home = os.homedir();
  if (home) {
    const variants = [
      home,
      home.replace(/\\/g, '/'),
      home.replace(/\\/g, '\\\\')
    ];
    for (const v of variants) {
      if (v.length > 3) {
        str = str.split(v).join('<user>');
      }
    }
  }
  // Fallback patterns for user home directories on Windows, macOS, and Linux.
  str = str
    .replace(/([A-Za-z]:\\\\Users\\\\)(?!<user>(?:\\\\|$|"))([^\\"]+)/gi, '$1<user>')
    .replace(/([A-Za-z]:\\Users\\)(?!<user>(?:\\|$|"))([^\\"]+)/gi, '$1<user>')
    .replace(/([A-Za-z]:\/Users\/)(?!<user>(?:\/|$|"))([^\/"]+)/gi, '$1<user>')
    .replace(/(\/Users\/)(?!<user>(?:\/|$|"))([^\/"]+)/g, '$1<user>')
    .replace(/(\/home\/)(?!<user>(?:\/|$|"))([^\/"]+)/g, '$1<user>');
  return str;
}

function sanitizeForOutput(value) {
  if (typeof value === 'string') return sanitizeString(value);
  if (Array.isArray(value)) return value.map(sanitizeForOutput);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeForOutput(v);
    }
    return out;
  }
  return value;
}

function stripAnsi(text) {
  return String(text || '').replace(/\u001b\[[0-9;]*m/g, '');
}

function firstMeaningfulLine(text) {
  if (!text) return '';
  const lines = stripAnsi(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        Boolean(l) &&
        !/(Debugger listening on ws:\/\/|DevTools listening on ws:\/\/|Debugger ending on ws:\/\/|Waiting for the debugger to disconnect|For help, see: https:\/\/nodejs\.org)/i.test(
          l
        )
    );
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

function getTreeMemoryBytes(rootPid) {
  if (!rootPid) return 0;
  try {
    const pids = collectDescendantPids(rootPid);
    if (pids.length === 0) return 0;
    if (process.platform === 'win32') {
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

// An AppImage is a small loader with the app packed behind it, so its file says nothing about Electron.
function isAppImage(file) {
  const head = Buffer.alloc(11);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  return head.toString('latin1', 1, 4) === 'ELF' && head.toString('latin1', 8, 10) === 'AI';
}

async function readInspectFuseState(executablePath) {
  try {
    if (isAppImage(executablePath)) {
      return { checked: false, isElectron: null, nodeCliInspectEnabled: null, runAsNodeEnabled: null };
    }
    const fuses = await import('@electron/fuses');
    if (!fuses.getCurrentFuseWire || !fuses.FuseV1Options || !fuses.FuseState) {
      return { checked: false, isElectron: null, nodeCliInspectEnabled: null, runAsNodeEnabled: null };
    }
    const wire = await fuses.getCurrentFuseWire(executablePath);
    if (!wire || wire.version === undefined) {
      return { checked: true, isElectron: false, nodeCliInspectEnabled: null, runAsNodeEnabled: null };
    }
    const inspectOpt = fuses.FuseV1Options.EnableNodeCliInspectArguments;
    const runAsNodeOpt = fuses.FuseV1Options.RunAsNode;
    const asBool = (val) => {
      if (val === fuses.FuseState.ENABLE) return true;
      if (val === fuses.FuseState.DISABLE || val === fuses.FuseState.REMOVED) return false;
      return null;
    };
    return {
      checked: true,
      isElectron: true,
      nodeCliInspectEnabled: asBool(wire[inspectOpt]),
      runAsNodeEnabled: asBool(wire[runAsNodeOpt])
    };
  } catch (err) {
    const msg = String(err?.message || err);
    if (/sentinel|not found|could not find/i.test(msg)) {
      return { checked: true, isElectron: false, nodeCliInspectEnabled: null, runAsNodeEnabled: null };
    }
    return { checked: false, isElectron: null, nodeCliInspectEnabled: null, runAsNodeEnabled: null };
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
  throw new DriverError(`Step "${step.action}" requires role, label, placeholder, or text.`);
}

async function recordWindow(page, registry) {
  if (!page || page.isClosed()) return;
  try {
    const title = await page.title();
    const url = page.url();
    const size = await Promise.race([
      page.evaluate(() => ({
        width: window.outerWidth || window.innerWidth,
        height: window.outerHeight || window.innerHeight
      })),
      new Promise((r) => setTimeout(() => r(null), 1000))
    ]);
    if (!size) return;
    const key = `${url}|${title}`;
    const existing = registry.find((w) => `${w.url}|${w.title}` === key);
    if (existing) {
      existing.width = size.width;
      existing.height = size.height;
    } else {
      registry.push({ title, url, width: size.width, height: size.height });
    }
  } catch {
    // Window may be navigating, closing, or unresponsive.
  }
}

async function checkResponsive(target, timeoutMs = 1000) {
  if (!target) return false;
  try {
    const res = await Promise.race([
      target.evaluate(() => 1),
      new Promise((resolve) => setTimeout(() => resolve('HANG'), timeoutMs))
    ]);
    return res === 1;
  } catch {
    return false;
  }
}

async function waitForDevToolsPort(userDataDir, getStderr, hasExited, timeoutMs) {
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fs.existsSync(portFile)) {
      try {
        const content = fs.readFileSync(portFile, 'utf8').trim();
        const firstLine = content.split(/\r?\n/)[0]?.trim();
        const port = Number(firstLine);
        if (Number.isInteger(port) && port > 0 && port < 65536) {
          return port;
        }
      } catch {
        // File may still be flushing.
      }
    }
    const stderr = getStderr();
    const wsMatch = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//i);
    if (wsMatch) {
      return Number(wsMatch[1]);
    }
    if (hasExited()) {
      return null;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  return null;
}

function isTargetClosedMessage(msg) {
  return /(Target page, context or browser has been closed|Browser has been closed|Target closed|Session closed|Execution context was destroyed|Connection closed)/i.test(
    msg
  );
}

function isTimeoutMessage(msg) {
  return /Timeout\s+\d+ms\s+exceeded/i.test(msg);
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
    process.stderr.write(
      'Usage: node look/look.mjs --app <path> --steps <file> --out <dir> [--visible]\n'
    );
    process.exit(EXIT_COULD_NOT_CHECK);
  }

  const outDir = path.resolve(args.out);
  fs.mkdirSync(outDir, { recursive: true });

  const result = {
    outcome: 'could_not_check',
    reason: 'Run did not complete.',
    app: args.app,
    mode: null,
    connection: null,
    headless: !args.visible,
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
    const sanitized = sanitizeForOutput(result);
    fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(sanitized, null, 2), 'utf8');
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
  } catch (err) {
    writeResultAndExit(EXIT_COULD_NOT_CHECK, `Invalid steps file: ${err.message}`);
  }

  const validationError = validateSteps(steps);
  if (validationError) {
    writeResultAndExit(EXIT_COULD_NOT_CHECK, validationError);
  }

  // Check fuse state before launching binary targets:
  // - Non-Electron binary -> could_not_check
  // - Hardened Electron binary (EnableNodeCliInspectArguments disabled) -> CDP fallback
  let useCdpFallback = false;
  if (target.mode === 'binary') {
    const fuseState = await readInspectFuseState(target.executablePath);
    if (fuseState.checked && fuseState.isElectron === false) {
      writeResultAndExit(
        EXIT_COULD_NOT_CHECK,
        `Target executable does not appear to be an Electron app: ${target.executablePath}`
      );
    }
    if (fuseState.nodeCliInspectEnabled === false) {
      useCdpFallback = true;
      const unsupportedIdx = steps.findIndex((s) => MAIN_PROCESS_ACTIONS.has(s.action));
      if (unsupportedIdx !== -1) {
        const s = steps[unsupportedIdx];
        result.connection = 'cdp';
        result.stoppedAt = unsupportedIdx;
        writeResultAndExit(
          EXIT_COULD_NOT_CHECK,
          `Step ${unsupportedIdx} (${s.action}) requires main-process access, which is unavailable when Electron fuse EnableNodeCliInspectArguments is disabled.`
        );
      }
    }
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
  if (!args.visible && !launchArgs.some((a) => a.startsWith('--headless'))) {
    launchArgs.push('--headless=new');
  }
  if (args.noSandbox && !launchArgs.includes('--no-sandbox')) {
    launchArgs.push('--no-sandbox');
  }

  let electronApp = null;
  let cdpBrowser = null;
  let cdpContext = null;
  let cdpChild = null;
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
  // when _electron.launch times out.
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
  }

  function getPages() {
    if (electronApp) return electronApp.windows();
    if (cdpContext) return cdpContext.pages();
    return [];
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
    if (!electronApp && !cdpBrowser && !cdpChild) {
      if (rootPid && isProcessAlive(rootPid)) {
        forceKillTree(rootPid);
      }
      return { clean: true };
    }

    if (rootPid) {
      trackedPids = Array.from(new Set([...trackedPids, ...collectDescendantPids(rootPid)]));
    }

    let closed = appExited || (rootPid ? !isProcessAlive(rootPid) : false);
    if (!closed) {
      const closePromise = (async () => {
        if (electronApp) {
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
        } else if (cdpBrowser) {
          const pages = getPages().filter((p) => !p.isClosed());
          for (const p of pages) {
            try {
              await p.close();
            } catch {
              // Ignore page close errors during teardown.
            }
          }
          // Wait briefly for the process to exit on window-all-closed before disconnecting CDP.
          const waitEnd = Date.now() + Math.min(closeTimeoutMs, 2000);
          while (Date.now() < waitEnd && !appExited && rootPid && isProcessAlive(rootPid)) {
            await new Promise((r) => setTimeout(r, 80));
          }
          try {
            await cdpBrowser.close();
          } catch {
            // Ignore disconnect errors.
          }
        }
      })();

      const timeoutPromise = new Promise((resolve) =>
        setTimeout(() => resolve('timeout'), closeTimeoutMs)
      );
      const race = await Promise.race([closePromise.then(() => 'done'), timeoutPromise]);
      closed = race === 'done' && (!rootPid || !isProcessAlive(rootPid));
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
    let activePage = null;

    if (useCdpFallback) {
      result.connection = 'cdp';
      const cdpArgs = [...launchArgs];
      if (!cdpArgs.some((a) => a.startsWith('--remote-debugging-port'))) {
        cdpArgs.push('--remote-debugging-port=0');
      }

      try {
        cdpChild = spawn(target.executablePath, cdpArgs, {
          cwd: target.cwd,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (err) {
        result.errors.push(`spawn: ${err.message}`);
        exitCode = EXIT_COULD_NOT_CHECK;
        finalReason = `Could not launch hardened app: ${err.message}`;
        return;
      }

      rootPid = cdpChild.pid ?? null;
      if (rootPid) trackedPids.push(rootPid);
      cdpChild.stderr?.on('data', (buf) => stderrChunks.push(buf.toString('utf8')));
      cdpChild.stdout?.on('data', (buf) => stdoutChunks.push(buf.toString('utf8')));
      cdpChild.once('exit', (code, signal) => {
        appExited = true;
        appExitCode = code;
        appExitSignal = signal;
      });

      const launchTimeout = Math.min(12000, remainingMs());
      const port = await waitForDevToolsPort(
        userDataDir,
        () => stderrChunks.join(''),
        () => appExited,
        launchTimeout
      );

      if (!port) {
        const stderrText = stderrChunks.join('');
        if (appExited) {
          const line = firstMeaningfulLine(stderrText);
          if (line) result.errors.push(line);
          exitCode = EXIT_APP_FAULT;
          finalReason = line
            ? `App crashed during startup (exit code ${appExitCode ?? appExitSignal}): ${line}`
            : `App exited with exit code ${appExitCode ?? appExitSignal} before opening any window.`;
          return;
        }
        exitCode = EXIT_COULD_NOT_CHECK;
        finalReason = `Could not attach over CDP: DevToolsActivePort did not appear within ${launchTimeout}ms.`;
        return;
      }

      try {
        cdpBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
          timeout: Math.min(10000, remainingMs())
        });
      } catch (err) {
        result.errors.push(String(err?.message || err).slice(0, 400));
        // An app that ends right after it opened the port is a fault of the app, not of the connection.
        const exitWait = Date.now() + 1000;
        while (!appExited && Date.now() < exitWait) await new Promise((r) => setTimeout(r, 50));
        if (appExited) {
          exitCode = EXIT_APP_FAULT;
          finalReason = `App exited with exit code ${appExitCode ?? appExitSignal} before opening any window.`;
          return;
        }
        exitCode = EXIT_COULD_NOT_CHECK;
        finalReason = `Could not connect over CDP to port ${port}: ${firstMeaningfulLine(err?.message || err)}`;
        return;
      }

      cdpContext = cdpBrowser.contexts()[0];
      if (!cdpContext) {
        exitCode = EXIT_COULD_NOT_CHECK;
        finalReason = 'Connected over CDP, but no browser context was exposed.';
        return;
      }
      cdpContext.on('page', (page) => attachPageListeners(page));
      for (const p of cdpContext.pages()) attachPageListeners(p);

      const firstWinTimeout = Math.min(args.windowTimeout, remainingMs());
      const winEnd = Date.now() + firstWinTimeout;
      while (Date.now() < winEnd && !appExited && !killedForTimeout) {
        const openPages = cdpContext.pages().filter((p) => !p.isClosed());
        if (openPages.length > 0) {
          activePage = openPages[0];
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      if (!activePage) {
        const stderrText = stderrChunks.join('');
        if (appExited) {
          const line = firstMeaningfulLine(stderrText);
          if (line) result.errors.push(line);
          exitCode = EXIT_APP_FAULT;
          finalReason = line
            ? `App exited before opening a window (exit code ${appExitCode ?? appExitSignal}): ${line}`
            : `App exited with exit code ${appExitCode ?? appExitSignal} before opening any window.`;
        } else {
          exitCode = EXIT_APP_FAULT;
          finalReason = `App stayed running but never opened a window within ${firstWinTimeout}ms.`;
        }
        return;
      }
      attachPageListeners(activePage);
      try {
        await activePage.waitForLoadState('domcontentloaded', {
          timeout: Math.min(5000, remainingMs())
        });
      } catch {
        // Proceed; step assertions will report any load problem.
      }
      await new Promise((r) => setTimeout(r, 150));
      await recordWindow(activePage, result.windows);
      await sampleMemory();
    } else {
      result.connection = 'electron';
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
        const exitCodeMatch = msg.match(/exited?\s+(?:with\s+)?code\s+(\d+)/i);
        const parsedExitCode = exitCodeMatch ? Number(exitCodeMatch[1]) : null;
        const hasAppStartupError =
          /App threw an error during load|\[err\]\s*(Uncaught|SyntaxError|ReferenceError|TypeError|RangeError|Error:)/i.test(
            msg
          );
        const processClosedEarly =
          /Process failed to launch|Target page, context or browser has been closed|WebSocket error:\s*read ECONNRESET|WebSocket.*closed|EPIPE|exited?\s+(?:with\s+)?code\s+\d+/i.test(
            msg
          );
        if (hasAppStartupError) {
          result.errors.push(stderrLine || msg.slice(0, 300));
          exitCode = EXIT_APP_FAULT;
          finalReason = `App crashed during startup: ${stderrLine}`;
          return;
        }
        if (processClosedEarly) {
          result.errors.push(stderrLine || msg.slice(0, 300));
          exitCode = EXIT_APP_FAULT;
          finalReason =
            parsedExitCode !== null
              ? `App exited with exit code ${parsedExitCode} before opening any window.`
              : 'App exited before opening any window (inspector connection closed during startup).';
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
      } catch {
        // Give the exit event a brief chance to arrive.
        await new Promise((r) => setTimeout(r, 150));
        const stderrText = stderrChunks.join('');
        if (appExited) {
          const line = firstMeaningfulLine(stderrText);
          if (stderrText.trim()) result.errors.push(stderrText.trim().slice(0, 500));
          exitCode = EXIT_APP_FAULT;
          finalReason = line
            ? `App exited before opening a window (exit code ${appExitCode ?? appExitSignal}): ${line}`
            : `App exited with exit code ${appExitCode ?? appExitSignal} before opening any window.`;
        } else if (killedForTimeout) {
          exitCode = EXIT_APP_FAULT;
          finalReason = `App stayed running without opening a window before the ${args.timeout}ms timeout.`;
        } else {
          exitCode = EXIT_APP_FAULT;
          finalReason = `App stayed running but never opened a window within ${firstWinTimeout}ms.`;
        }
        return;
      }

      for (const p of electronApp.windows()) {
        attachPageListeners(p);
      }
    }

    let explicitlyClosed = false;

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const stepStart = Date.now();
      result.stoppedAt = i;

      if (appExited) {
        const stderrLine = firstMeaningfulLine(stderrChunks.join(''));
        const detail = `App exited before step ${i} (${step.action}) with exit code ${appExitCode ?? appExitSignal}.`;
        result.steps.push({ index: i, action: step.action, status: 'failed', durationMs: 0, detail });
        exitCode = EXIT_APP_FAULT;
        finalReason = stderrLine ? `${detail} (${stderrLine})` : detail;
        return;
      }

      if (killedForTimeout || Date.now() >= deadline) {
        const rendererOk = await checkResponsive(activePage, 800);
        const detail = rendererOk
          ? `Total timeout of ${args.timeout}ms exceeded at step ${i} (${step.action}).`
          : `App stopped responding before step ${i} (${step.action}) (total timeout ${args.timeout}ms exceeded).`;
        result.steps.push({ index: i, action: step.action, status: 'failed', durationMs: 0, detail });
        exitCode = EXIT_APP_FAULT;
        finalReason = detail;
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
            const value = String(step.value !== undefined ? step.value : step.text);
            if (step.clear === false) {
              await loc.first().type(value, { timeout: stepTimeout });
            } else {
              await loc.first().fill(value, { timeout: stepTimeout });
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
              const pages = getPages().filter((p) => !p.isClosed());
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
              if (appExited) {
                throw new AppFaultError(
                  `App exited during step ${i} (switchWindow) with exit code ${appExitCode ?? appExitSignal}.`
                );
              }
              await new Promise((r) => setTimeout(r, 100));
            }
            if (!matched) {
              throw new AppFaultError(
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
            const remaining = getPages().filter((p) => !p.isClosed());
            if (remaining.length > 0) {
              activePage = remaining[0];
            }
            break;
          }
          case 'mockDialog':
          case 'answerDialog': {
            if (!electronApp) {
              throw new DriverError(
                `Step ${i} (${step.action}) requires main-process access, which is unavailable in CDP-only mode.`
              );
            }
            const method = step.method;
            const response = structuredClone(step.response ?? {});
            if (step.tempFileContent !== undefined) {
              let tmpDir;
              try {
                tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'look-dialog-'));
                ownedTempDirs.push(tmpDir);
                const tmpFile = path.join(tmpDir, step.tempFileName || 'input.txt');
                fs.writeFileSync(tmpFile, String(step.tempFileContent), 'utf8');
                response.filePaths = [tmpFile];
                response.filePath = tmpFile;
              } catch (fsErr) {
                throw new DriverError(`Could not create temporary dialog file: ${fsErr.message}`);
              }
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
            if (!electronApp) {
              throw new DriverError(
                `Step ${i} (assertDialogCalled) requires main-process access, which is unavailable in CDP-only mode.`
              );
            }
            const method = step.method;
            const minCount = step.minCount ?? 1;
            const count = await electronApp.evaluate(({ }, m) => {
              return (globalThis.__lookDialogCalls?.[m] || []).length;
            }, method);
            if (count < minCount) {
              throw new AppFaultError(
                `Expected dialog.${method} to be called at least ${minCount} time(s), got ${count}.`
              );
            }
            break;
          }
          case 'triggerMenu': {
            if (!electronApp) {
              throw new DriverError(
                `Step ${i} (triggerMenu) requires main-process access, which is unavailable in CDP-only mode.`
              );
            }
            const menuPath = Array.isArray(step.path) ? step.path : [step.label];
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
              throw new AppFaultError(info.error);
            }
            break;
          }
          case 'screenshot': {
            const fileName = step.file || `step-${i}.png`;
            const targetPath = path.join(outDir, fileName);
            try {
              fs.mkdirSync(path.dirname(targetPath), { recursive: true });
            } catch (fsErr) {
              throw new DriverError(`Could not prepare screenshot directory: ${fsErr.message}`);
            }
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
              throw new AppFaultError(
                `App refused to quit within ${args.closeTimeout}ms and had to be force-killed.`
              );
            }
            break;
          }
          default:
            throw new DriverError(`Unknown step action: ${step.action}`);
        }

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
        if (err instanceof DriverError) {
          result.steps.push({
            index: i,
            action: step.action,
            status: 'failed',
            durationMs: Date.now() - stepStart,
            detail: err.message
          });
          result.errors.push(`driver error at step ${i} (${step.action}): ${err.message}`);
          exitCode = EXIT_COULD_NOT_CHECK;
          finalReason = err.message;
          return;
        }

        const rawMsg = stripAnsi(err?.message || String(err));
        const errMsg = firstMeaningfulLine(rawMsg);

        // Distinguish unexpected driver-side JS/FS errors from app faults.
        const isDriverSideError =
          !(err instanceof AppFaultError) &&
          !isTargetClosedMessage(rawMsg) &&
          !isTimeoutMessage(rawMsg) &&
          (err?.code === 'EACCES' ||
            err?.code === 'ENOSPC' ||
            err?.code === 'ENOENT' ||
            err instanceof TypeError ||
            err instanceof ReferenceError ||
            err instanceof RangeError ||
            err instanceof SyntaxError);
        if (isDriverSideError) {
          result.steps.push({
            index: i,
            action: step.action,
            status: 'failed',
            durationMs: Date.now() - stepStart,
            detail: errMsg
          });
          result.errors.push(`driver error at step ${i} (${step.action}): ${errMsg}`);
          exitCode = EXIT_COULD_NOT_CHECK;
          finalReason = `Driver failed at step ${i} (${step.action}): ${errMsg}`;
          return;
        }

        // Wait briefly so child 'exit' event delivers exit code when target closes.
        if (isTargetClosedMessage(rawMsg) && !appExited) {
          await new Promise((r) => setTimeout(r, 200));
        }

        let reason;
        if (appExited && step.action !== 'close') {
          const stderrLine = firstMeaningfulLine(stderrChunks.join(''));
          reason = `App exited during step ${i} (${step.action}) with exit code ${appExitCode ?? appExitSignal}.`;
          if (stderrLine) reason += ` (${stderrLine})`;
        } else if (isTargetClosedMessage(rawMsg) && step.action !== 'close') {
          reason = `Window closed during step ${i} (${step.action}).`;
        } else if (isTimeoutMessage(rawMsg) && step.action !== 'close') {
          const rendererAlive = await checkResponsive(activePage, 1000);
          if (!rendererAlive) {
            reason = `App stopped responding during step ${i} (${step.action}) (renderer did not answer after ${stepTimeout}ms timeout).`;
          } else if (electronApp) {
            const mainAlive = await checkResponsive(electronApp, 1000);
            if (!mainAlive) {
              reason = `App stopped responding during step ${i} (${step.action}) (main process did not answer after ${stepTimeout}ms timeout).`;
            } else {
              const extraPageErr =
                pageErrors.length > 0 ? ` (page error: ${firstMeaningfulLine(pageErrors[0])})` : '';
              reason = `Step ${i} (${step.action}) failed: ${errMsg}${extraPageErr}`;
            }
          } else {
            const extraPageErr =
              pageErrors.length > 0 ? ` (page error: ${firstMeaningfulLine(pageErrors[0])})` : '';
            reason = `Step ${i} (${step.action}) failed: ${errMsg}${extraPageErr}`;
          }
        } else {
          const extraPageErr =
            pageErrors.length > 0 ? ` (page error: ${firstMeaningfulLine(pageErrors[0])})` : '';
          reason = `Step ${i} (${step.action}) failed: ${errMsg}${extraPageErr}`;
        }

        result.steps.push({
          index: i,
          action: step.action,
          status: 'failed',
          durationMs: Date.now() - stepStart,
          detail: reason
        });
        result.errors.push(`step ${i} (${step.action}): ${reason}`);
        exitCode = EXIT_APP_FAULT;
        finalReason = reason;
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
    if (electronApp || cdpBrowser || cdpChild || (rootPid && isProcessAlive(rootPid))) {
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
