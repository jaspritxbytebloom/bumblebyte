import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');
const runtimeRequire = createRequire(import.meta.url);

const DEFAULT_LOCK_WAIT_MS = 30_000;
const DEFAULT_LOCK_POLL_MS = 100;
const CORRUPT_LOCK_GRACE_MS = 5_000;
const DEFAULT_RELOAD_DEBOUNCE_MS = 120;
const DEFAULT_KILL_TIMEOUT_MS = 3_000;
const WATCHED_EXTENSIONS = new Set(['.ts', '.mts', '.js', '.mjs', '.cjs', '.json']);
const IGNORED_PATH_SEGMENTS = new Set(['node_modules', 'dist', '.git', 'data']);

// In AI Studio, the platform sets PORT=3000 (for the preview app) or PORT=8080
// (used by platform nginx). Move the Express backend to BACKEND_PORT (default
// 3001) in those cases so Vite can serve the preview on 0.0.0.0:3000 and proxy
// /api and /v1 to the real backend. Normal local dev (PORT unset or custom) is
// passed through unchanged.
export function buildServerEnv(inputEnv = process.env) {
  const incomingPort = inputEnv.PORT;
  const isAiStudioEnv = incomingPort === '3000' || incomingPort === '8080';
  return isAiStudioEnv
    ? { ...inputEnv, PORT: inputEnv.BACKEND_PORT || '3001' }
    : { ...inputEnv };
}

function readDotEnvKey(envFilePath, key) {
  if (!fs.existsSync(envFilePath)) return undefined;
  const content = fs.readFileSync(envFilePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match || match[1] !== key) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const commentIdx = value.indexOf(' #');
      if (commentIdx >= 0) value = value.slice(0, commentIdx).trim();
    }
    return value;
  }
  return undefined;
}

export function resolveEnvFilePath(inputEnv = process.env, rootDir = DEFAULT_ROOT_DIR) {
  const serverDir = path.resolve(rootDir, 'server');
  const explicitEnv = inputEnv.FREEAPI_ENV_PATH;
  if (explicitEnv !== undefined) {
    return path.isAbsolute(explicitEnv) ? explicitEnv : path.resolve(serverDir, explicitEnv);
  }
  return path.resolve(rootDir, '.env');
}

function getEffectiveEnvValue(inputEnv, key, rootDir = DEFAULT_ROOT_DIR) {
  // Match dotenv's default precedence: an existing env property (even empty)
  // is not overwritten by .env.
  if (Object.prototype.hasOwnProperty.call(inputEnv, key) && inputEnv[key] !== undefined) {
    return inputEnv[key];
  }
  return readDotEnvKey(resolveEnvFilePath(inputEnv, rootDir), key);
}

export function resolveDbPath(inputEnv = process.env, rootDir = DEFAULT_ROOT_DIR) {
  const serverDir = path.resolve(rootDir, 'server');
  const raw = getEffectiveEnvValue(inputEnv, 'FREEAPI_DB_PATH', rootDir)?.trim();
  if (!raw) return path.resolve(serverDir, 'data', 'freeapi.db');
  if (raw === ':memory:') return ':memory:';
  return path.isAbsolute(raw) ? raw : path.resolve(serverDir, raw);
}

export function resolveNodeEnv(inputEnv = process.env, rootDir = DEFAULT_ROOT_DIR) {
  return getEffectiveEnvValue(inputEnv, 'NODE_ENV', rootDir)?.trim();
}

export function getExpectedMigrationFilenames(rootDir = DEFAULT_ROOT_DIR) {
  const migrationsDir = path.resolve(rootDir, 'server', 'src', 'db', 'migrations');
  if (!fs.existsSync(migrationsDir)) return [];
  return fs.readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((filename) => filename.endsWith('.ts') && !filename.endsWith('.d.ts'))
    .sort((left, right) => left.localeCompare(right));
}

function openReadOnlySqlite(dbPath) {
  let BetterSqlite;
  try {
    BetterSqlite = runtimeRequire('better-sqlite3');
    new BetterSqlite(':memory:').close();
  } catch {
    const { DatabaseSync } = runtimeRequire('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    return {
      get: (sql) => db.prepare(sql).get(),
      all: (sql) => db.prepare(sql).all(),
      close: () => db.close(),
    };
  }
  const db = new BetterSqlite(dbPath, { readonly: true, fileMustExist: true });
  return {
    get: (sql) => db.prepare(sql).get(),
    all: (sql) => db.prepare(sql).all(),
    close: () => db.close(),
  };
}

export function inspectDatabaseDetails(dbPath, rootDir = DEFAULT_ROOT_DIR) {
  if (dbPath === ':memory:') {
    return { state: 'memory', appliedCount: 0, totalCount: 0, missingFilenames: [] };
  }
  if (!fs.existsSync(dbPath)) {
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath) && fs.statSync(walPath).size > 0) {
      throw new Error(`Found non-empty WAL sidecar (${walPath}) without main database file (${dbPath}). Refusing to auto-initialize.`);
    }
    return { state: 'missing', appliedCount: 0, totalCount: 0, missingFilenames: [] };
  }
  const stat = fs.statSync(dbPath);
  if (!stat.isFile()) {
    throw new Error(`Database path is not a regular file: ${dbPath}`);
  }
  if (stat.size === 0) {
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath) && fs.statSync(walPath).size > 0) {
      throw new Error(`Main database file is 0 bytes but WAL sidecar (${walPath}) is non-empty. Refusing to auto-initialize.`);
    }
    return { state: 'empty', appliedCount: 0, totalCount: 0, missingFilenames: [] };
  }

  const db = openReadOnlySqlite(dbPath);
  try {
    const hasMigrationsTable = db
      .get("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'migrations' LIMIT 1");
    if (hasMigrationsTable) {
      const expected = getExpectedMigrationFilenames(rootDir);
      const appliedRows = db.all('SELECT filename FROM migrations');
      const appliedSet = new Set(appliedRows.map((row) => row.filename));
      if (expected.length > 0) {
        const missingFilenames = expected.filter((filename) => !appliedSet.has(filename));
        if (missingFilenames.length > 0) {
          return {
            state: 'partial',
            appliedCount: expected.length - missingFilenames.length,
            totalCount: expected.length,
            missingFilenames,
          };
        }
      }
      return {
        state: 'initialized',
        appliedCount: appliedSet.size,
        totalCount: expected.length || appliedSet.size,
        missingFilenames: [],
      };
    }

    const hasUserTable = db
      .get("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1");
    return {
      state: hasUserTable ? 'untracked_tables' : 'empty',
      appliedCount: 0,
      totalCount: 0,
      missingFilenames: [],
    };
  } finally {
    db.close();
  }
}

export function inspectDatabaseState(dbPath, rootDir = DEFAULT_ROOT_DIR) {
  return inspectDatabaseDetails(dbPath, rootDir).state;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function isMigrationLockActive(dbPath) {
  if (!dbPath || dbPath === ':memory:') return false;
  const lockPath = `${path.resolve(dbPath)}.migrate.lock`;
  try {
    const stat = fs.lstatSync(lockPath);
    if (!stat.isFile()) return false;
    const raw = fs.readFileSync(lockPath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Mid-write lockfile younger than grace window may belong to an active starter.
      return Date.now() - stat.mtimeMs < CORRUPT_LOCK_GRACE_MS;
    }
    if (Number.isInteger(parsed?.pid) && parsed.pid > 0) {
      return isPidAlive(parsed.pid);
    }
    return Date.now() - stat.mtimeMs < CORRUPT_LOCK_GRACE_MS;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForActiveMigrationLock(
  dbPath,
  { timeoutMs = DEFAULT_LOCK_WAIT_MS, pollMs = DEFAULT_LOCK_POLL_MS } = {},
) {
  if (!isMigrationLockActive(dbPath)) return true;
  const deadline = Date.now() + timeoutMs;
  while (isMigrationLockActive(dbPath)) {
    if (Date.now() >= deadline) return false;
    await sleep(pollMs);
  }
  return true;
}

function shouldReloadForFile(filename) {
  if (!filename) return false;
  const normalized = String(filename).replace(/\\/g, '/');
  const parts = normalized.split('/');
  for (const part of parts) {
    if (IGNORED_PATH_SEGMENTS.has(part)) return false;
  }
  const base = parts[parts.length - 1];
  if (
    base.startsWith('.env') ||
    base.endsWith('.db') ||
    base.endsWith('.db-wal') ||
    base.endsWith('.db-shm') ||
    base.endsWith('.lock') ||
    base.endsWith('.tmp')
  ) {
    return false;
  }
  return WATCHED_EXTENSIONS.has(path.extname(base));
}

function resolveTsxCliPath(rootDir = DEFAULT_ROOT_DIR) {
  const candidates = [
    path.resolve(rootDir, 'server', 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    path.resolve(rootDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Could not locate tsx CLI entrypoint (node_modules/tsx/dist/cli.mjs). Run npm install.');
}

function runNpmCommand(args, env, onSpawn) {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', args, {
      stdio: 'inherit',
      env,
      shell: process.platform === 'win32',
    });
    onSpawn?.(child);
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
}

function signalToExitCode(signal) {
  const signalNumbers = {
    SIGHUP: 1,
    SIGINT: 2,
    SIGQUIT: 3,
    SIGKILL: 9,
    SIGTERM: 15,
  };
  return signal && signalNumbers[signal] ? 128 + signalNumbers[signal] : 1;
}

/**
 * Directly supervise the backend Node process without `tsx watch`, so any
 * unexpected crash immediately terminates the supervisor (and lets
 * `concurrently --kill-others-on-fail` stop Vite) instead of leaving a dead
 * backend behind. Preserves hot reload via debounced recursive file watches.
 */
export function superviseBackend({
  command,
  args,
  cwd,
  env = process.env,
  watchDirs = [],
  debounceMs = DEFAULT_RELOAD_DEBOUNCE_MS,
  killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS,
  stdio = 'inherit',
  onLog = (msg) => console.log(msg),
  onError = (msg) => console.error(msg),
  registerSignalHandlers = true,
  onChildSpawn,
}) {
  return new Promise((resolve) => {
    let activeChild = null;
    let shuttingDown = false;
    let shutdownSignal = null;
    let reloading = false;
    let reloadQueued = false;
    let reloadTimer = null;
    let settled = false;
    const watchers = [];
    const signalListeners = [];

    const cleanupWatchers = () => {
      if (reloadTimer) {
        clearTimeout(reloadTimer);
        reloadTimer = null;
      }
      for (const watcher of watchers.splice(0)) {
        try {
          watcher.close();
        } catch {
          // ignore close errors
        }
      }
    };

    const cleanupSignals = () => {
      for (const [sig, handler] of signalListeners.splice(0)) {
        process.removeListener(sig, handler);
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanupWatchers();
      cleanupSignals();
      resolve(result);
    };

    const killChildWithEscalation = (child, signal) => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill(signal);
      } catch {
        return;
      }
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, killTimeoutMs);
      timer.unref?.();
      child.once('exit', () => clearTimeout(timer));
    };

    const requestShutdown = (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      shutdownSignal = signal;
      reloadQueued = false;
      cleanupWatchers();
      if (!activeChild || activeChild.exitCode !== null || activeChild.signalCode !== null) {
        finish({ code: 0, signal, stoppedBySignal: true });
        return;
      }
      killChildWithEscalation(activeChild, signal);
    };

    const startReload = () => {
      if (shuttingDown || settled) return;
      if (reloading) {
        reloadQueued = true;
        return;
      }
      if (!activeChild || activeChild.exitCode !== null || activeChild.signalCode !== null) return;
      reloading = true;
      onLog('[dev] Source change detected; restarting backend...');
      killChildWithEscalation(activeChild, 'SIGTERM');
    };

    const scheduleReload = (changedFile) => {
      if (shuttingDown || settled || !shouldReloadForFile(changedFile)) return;
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        reloadTimer = null;
        startReload();
      }, debounceMs);
    };

    const spawnBackend = () => {
      if (shuttingDown || settled) return;
      const child = spawn(command, args, {
        cwd,
        env,
        stdio,
        shell: false,
      });
      activeChild = child;
      onChildSpawn?.(child);

      let handled = false;
      child.on('error', (err) => {
        if (handled) return;
        handled = true;
        if (activeChild === child) activeChild = null;
        onError(`\n[dev] Failed to start backend process: ${err?.message ?? err}\n`);
        finish({ code: 1, signal: null, error: err });
      });

      child.on('exit', (code, signal) => {
        if (handled) return;
        handled = true;
        if (activeChild === child) activeChild = null;

        if (shuttingDown) {
          finish({ code: code ?? 0, signal: shutdownSignal ?? signal, stoppedBySignal: true });
          return;
        }

        if (reloading) {
          reloading = false;
          spawnBackend();
          if (reloadQueued) {
            reloadQueued = false;
            startReload();
          }
          return;
        }

        // Unexpected backend exit: fail loudly with NO restart loop so Vite stops too.
        if (signal) {
          const exitCode = signalToExitCode(signal);
          onError(`\n[dev] Backend terminated unexpectedly by signal ${signal}. Stopping dev environment (exit ${exitCode}).\n`);
          finish({ code: exitCode, signal, crashed: true });
          return;
        }
        if (code === 0) {
          onError('\n[dev] Backend exited unexpectedly with status 0. Stopping dev environment (exit 1).\n');
          finish({ code: 1, signal: null, crashed: true, unexpectedZeroExit: true });
          return;
        }
        onError(`\n[dev] Backend exited unexpectedly with code ${code ?? 1}. Stopping dev environment.\n`);
        finish({ code: code ?? 1, signal: null, crashed: true });
      });
    };

    for (const watchDir of watchDirs) {
      if (!fs.existsSync(watchDir)) continue;
      try {
        const watcher = fs.watch(watchDir, { recursive: true }, (_eventType, filename) => {
          scheduleReload(filename);
        });
        watcher.on('error', (err) => {
          onError(`[dev] File watcher error on ${watchDir}: ${err?.message ?? err}`);
        });
        watchers.push(watcher);
      } catch (err) {
        onError(`[dev] Could not watch ${watchDir}: ${err?.message ?? err}`);
      }
    }

    if (registerSignalHandlers) {
      for (const sig of ['SIGINT', 'SIGTERM']) {
        const handler = () => requestShutdown(sig);
        signalListeners.push([sig, handler]);
        process.on(sig, handler);
      }
    }

    spawnBackend();
  });
}

async function main() {
  const env = buildServerEnv(process.env);
  let activeMigrationChild = null;
  let shuttingDown = false;

  const onPreSuperviseSignal = (signal) => {
    shuttingDown = true;
    if (activeMigrationChild && !activeMigrationChild.killed) {
      activeMigrationChild.kill(signal);
    }
  };
  process.on('SIGINT', onPreSuperviseSignal);
  process.on('SIGTERM', onPreSuperviseSignal);

  // In NODE_ENV=development, server/src/db/index.ts intentionally skips
  // automatic migrations and exits if the database has never been initialized.
  // Initialize ONLY fresh (missing or zero-table) databases before starting the
  // dev server; wait if another starter currently holds the migration lock;
  // fail loudly on untracked or partially migrated databases; never reset DBs.
  if (resolveNodeEnv(env) === 'development') {
    const dbPath = resolveDbPath(env);
    let details = inspectDatabaseDetails(dbPath);

    if (details.state === 'partial' && isMigrationLockActive(dbPath)) {
      console.log(`[dev] Database migration lock is active for ${dbPath}; waiting for initialization to finish...`);
      const lockCleared = await waitForActiveMigrationLock(dbPath);
      if (!lockCleared) {
        console.error(
          `\n[dev] Timed out waiting for active migration lock on ${dbPath}. Aborting server startup.\n`,
        );
        process.exit(1);
      }
      details = inspectDatabaseDetails(dbPath);
    }

    if (details.state === 'untracked_tables') {
      console.error(
        `\n[dev] Database at ${dbPath} contains tables without a migrations table.\n` +
        'Refusing to auto-migrate over an untracked database. Back it up first, then run:\n\n' +
        '  npm run db:migration:up\n',
      );
      process.exit(1);
    }

    if (details.state === 'partial') {
      const sample = details.missingFilenames.slice(0, 3).join(', ');
      const extra = details.missingFilenames.length > 3 ? ` (+${details.missingFilenames.length - 3} more)` : '';
      console.error(
        `\n[dev] Database at ${dbPath} is partially migrated (${details.appliedCount}/${details.totalCount} applied).\n` +
        `Missing: ${sample}${extra}\n` +
        'Refusing to start against an incomplete schema. Run:\n\n' +
        '  npm run db:migration:up\n',
      );
      process.exit(1);
    }

    if (details.state === 'missing' || details.state === 'empty') {
      console.log(`[dev] Database at ${dbPath} is ${details.state}; running initial migrations...`);
      const migResult = await runNpmCommand(
        ['run', 'db:migration:up', '-w', 'server'],
        env,
        (child) => { activeMigrationChild = child; },
      );
      activeMigrationChild = null;
      if (migResult.signal) {
        process.kill(process.pid, migResult.signal);
        return;
      }
      if (migResult.code !== 0) {
        console.error(
          `\n[dev] Initial database migration failed (exit code ${migResult.code ?? 'unknown'}). Aborting server startup.\n`,
        );
        process.exit(migResult.code ?? 1);
      }
    }
  }

  process.removeListener('SIGINT', onPreSuperviseSignal);
  process.removeListener('SIGTERM', onPreSuperviseSignal);
  if (shuttingDown) {
    process.exit(0);
  }

  const tsxCliPath = resolveTsxCliPath(DEFAULT_ROOT_DIR);
  const serverDir = path.resolve(DEFAULT_ROOT_DIR, 'server');
  const watchDirs = [
    path.resolve(DEFAULT_ROOT_DIR, 'server', 'src'),
    path.resolve(DEFAULT_ROOT_DIR, 'shared'),
  ];

  const result = await superviseBackend({
    command: process.execPath,
    args: [tsxCliPath, 'src/index.ts'],
    cwd: serverDir,
    env,
    watchDirs,
  });

  if (result.stoppedBySignal && result.signal) {
    process.kill(process.pid, result.signal);
    return;
  }
  process.exit(result.code ?? 0);
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  main().catch((err) => {
    console.error('\n[dev] Failed to prepare development server:\n  ' + (err?.message ?? err) + '\n');
    process.exit(1);
  });
}
