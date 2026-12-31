import assert from 'node:assert/strict';
import { execFile as execFileCallback, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  buildServerEnv,
  getExpectedMigrationFilenames,
  inspectDatabaseDetails,
  inspectDatabaseState,
  isMigrationLockActive,
  resolveDbPath,
  resolveEnvFilePath,
  resolveNodeEnv,
  superviseBackend,
  waitForActiveMigrationLock,
} from './start-dev-server.mjs';

const execFile = promisify(execFileCallback);
const require = createRequire(import.meta.url);
const BetterSqlite = require('better-sqlite3');
const SCRIPT_PATH = path.resolve(import.meta.dirname, 'start-dev-server.mjs');
const CONCURRENTLY_BIN = path.resolve(import.meta.dirname, '..', 'node_modules', '.bin', 'concurrently');

function makeTempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bb-start-dev-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFakeNpm(binDir, logPath, mode) {
  const script = `#!/usr/bin/env bash
echo "$*" >> "${logPath}"
if [[ "$1" == "run" && "$2" == "db:migration:up" ]]; then
  if [[ "${mode}" == "fail-migration" ]]; then
    echo "simulated migration failure" >&2
    exit 42
  fi
  exit 0
fi
exit 99
`;
  const npmPath = path.join(binDir, 'npm');
  writeFileSync(npmPath, script, 'utf8');
  chmodSync(npmPath, 0o755);
}

function createFakeMigrationRoot(dir, filenames) {
  const migDir = path.join(dir, 'server', 'src', 'db', 'migrations');
  mkdirSync(migDir, { recursive: true });
  for (const name of filenames) {
    writeFileSync(path.join(migDir, name), 'export function up() {} export function down() {}\n', 'utf8');
  }
  return dir;
}

function waitForFileLines(filePath, minLines, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (existsSync(filePath)) {
        const lines = readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
        if (lines.length >= minLines) {
          resolve(lines);
          return;
        }
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out waiting for ${minLines} lines in ${filePath}`));
        return;
      }
      setTimeout(tick, 30);
    };
    tick();
  });
}

function findUnusedPid() {
  // Use a very high PID unlikely to exist; verify with kill(pid, 0) === ESRCH.
  for (let pid = 400_000; pid < 410_000; pid += 1) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err?.code === 'ESRCH') return pid;
    }
  }
  throw new Error('Could not find unused PID for stale-lock test');
}

test('buildServerEnv remaps preview ports 3000/8080 and preserves others', () => {
  assert.equal(buildServerEnv({ PORT: '3000' }).PORT, '3001');
  assert.equal(buildServerEnv({ PORT: '8080' }).PORT, '3001');
  assert.equal(buildServerEnv({ PORT: '3000', BACKEND_PORT: '4005' }).PORT, '4005');
  assert.equal(buildServerEnv({ PORT: '4567' }).PORT, '4567');
  assert.equal(buildServerEnv({}).PORT, undefined);
});

test('resolveEnvFilePath, resolveDbPath, and resolveNodeEnv match server/src/env.ts and dotenv precedence', (t) => {
  const root = makeTempDir(t);
  const serverDir = path.join(root, 'server');
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(
    path.join(root, '.env'),
    'FREEAPI_DB_PATH="./custom/from-env.db"\nNODE_ENV=development\n',
    'utf8',
  );
  writeFileSync(
    path.join(serverDir, 'alt.env'),
    'FREEAPI_DB_PATH="./alt/db.sqlite"\nNODE_ENV=production\n',
    'utf8',
  );

  assert.equal(resolveEnvFilePath({}, root), path.join(root, '.env'));
  assert.equal(
    resolveEnvFilePath({ FREEAPI_ENV_PATH: './alt.env' }, root),
    path.join(serverDir, 'alt.env'),
  );
  assert.equal(
    resolveDbPath({ FREEAPI_ENV_PATH: './alt.env' }, root),
    path.resolve(serverDir, 'alt', 'db.sqlite'),
  );
  assert.equal(
    resolveNodeEnv({ FREEAPI_ENV_PATH: './alt.env' }, root),
    'production',
  );
  assert.equal(
    resolveDbPath({}, root),
    path.resolve(serverDir, 'custom', 'from-env.db'),
  );
  assert.equal(resolveNodeEnv({}, root), 'development');
  // Explicit empty env var must NOT fall through to .env (matches dotenv)
  assert.equal(
    resolveDbPath({ FREEAPI_DB_PATH: '' }, root),
    path.resolve(serverDir, 'data', 'freeapi.db'),
  );
  assert.equal(
    resolveDbPath({ FREEAPI_DB_PATH: '/abs/override.db' }, root),
    '/abs/override.db',
  );
  assert.equal(resolveDbPath({ FREEAPI_DB_PATH: ':memory:' }, root), ':memory:');
  assert.equal(
    resolveDbPath({ FREEAPI_ENV_PATH: path.join(root, 'missing.env') }, root),
    path.resolve(serverDir, 'data', 'freeapi.db'),
  );
});

test('inspectDatabaseDetails distinguishes missing, empty, partial, initialized, untracked, non-file, orphan WAL, and corrupted DBs', (t) => {
  const dir = makeTempDir(t);
  const expectedFiles = ['001_init.ts', '002_extra.ts'];
  const fakeRoot = createFakeMigrationRoot(path.join(dir, 'repo'), expectedFiles);
  assert.deepEqual(getExpectedMigrationFilenames(fakeRoot), expectedFiles);

  assert.equal(inspectDatabaseState(':memory:', fakeRoot), 'memory');
  assert.equal(inspectDatabaseState(path.join(dir, 'absent.db'), fakeRoot), 'missing');

  const zeroBytes = path.join(dir, 'zero.db');
  writeFileSync(zeroBytes, '');
  assert.equal(inspectDatabaseState(zeroBytes, fakeRoot), 'empty');

  const emptySqlite = path.join(dir, 'empty.db');
  const d1 = new BetterSqlite(emptySqlite);
  d1.pragma('user_version = 0');
  d1.close();
  assert.equal(inspectDatabaseState(emptySqlite, fakeRoot), 'empty');

  // Empty migrations table (0 applied out of 2 expected) -> partial
  const partialZero = path.join(dir, 'partial-zero.db');
  const dP0 = new BetterSqlite(partialZero);
  dP0.exec('CREATE TABLE migrations (id INTEGER PRIMARY KEY, filename TEXT NOT NULL UNIQUE)');
  dP0.close();
  const p0Details = inspectDatabaseDetails(partialZero, fakeRoot);
  assert.equal(p0Details.state, 'partial');
  assert.equal(p0Details.appliedCount, 0);
  assert.equal(p0Details.totalCount, 2);
  assert.deepEqual(p0Details.missingFilenames, ['001_init.ts', '002_extra.ts']);

  // 1 of 2 applied -> partial
  const partialOne = path.join(dir, 'partial-one.db');
  const dP1 = new BetterSqlite(partialOne);
  dP1.exec('CREATE TABLE migrations (id INTEGER PRIMARY KEY, filename TEXT NOT NULL UNIQUE)');
  dP1.prepare('INSERT INTO migrations (filename) VALUES (?)').run('001_init.ts');
  dP1.close();
  const p1Details = inspectDatabaseDetails(partialOne, fakeRoot);
  assert.equal(p1Details.state, 'partial');
  assert.equal(p1Details.appliedCount, 1);
  assert.equal(p1Details.totalCount, 2);
  assert.deepEqual(p1Details.missingFilenames, ['002_extra.ts']);

  // All expected applied -> initialized
  const initialized = path.join(dir, 'init.db');
  const d2 = new BetterSqlite(initialized);
  d2.exec('CREATE TABLE migrations (id INTEGER PRIMARY KEY, filename TEXT NOT NULL UNIQUE)');
  d2.prepare('INSERT INTO migrations (filename) VALUES (?)').run('001_init.ts');
  d2.prepare('INSERT INTO migrations (filename) VALUES (?)').run('002_extra.ts');
  d2.close();
  assert.equal(inspectDatabaseState(initialized, fakeRoot), 'initialized');

  const untracked = path.join(dir, 'untracked.db');
  const d3 = new BetterSqlite(untracked);
  d3.exec('CREATE TABLE legacy_users (id INTEGER PRIMARY KEY)');
  d3.close();
  assert.equal(inspectDatabaseState(untracked, fakeRoot), 'untracked_tables');

  const corrupt = path.join(dir, 'corrupt.db');
  writeFileSync(corrupt, 'not a sqlite database at all — garbage bytes');
  assert.throws(() => inspectDatabaseState(corrupt, fakeRoot));

  const asDir = path.join(dir, 'not-a-file');
  mkdirSync(asDir);
  assert.throws(() => inspectDatabaseState(asDir, fakeRoot), /not a regular file/);

  const orphanWalMissing = path.join(dir, 'orphan-missing.db');
  writeFileSync(`${orphanWalMissing}-wal`, 'non-empty wal bytes');
  assert.throws(() => inspectDatabaseState(orphanWalMissing, fakeRoot), /non-empty WAL sidecar/);

  const orphanWalZero = path.join(dir, 'orphan-zero.db');
  writeFileSync(orphanWalZero, '');
  writeFileSync(`${orphanWalZero}-wal`, 'non-empty wal bytes');
  assert.throws(() => inspectDatabaseState(orphanWalZero, fakeRoot), /WAL sidecar/);
});

test('isMigrationLockActive and waitForActiveMigrationLock respect live PIDs and ignore dead PIDs', async (t) => {
  const dir = makeTempDir(t);
  const dbPath = path.join(dir, 'locktest.db');
  const lockPath = `${dbPath}.migrate.lock`;

  assert.equal(isMigrationLockActive(dbPath), false);

  // Dead PID -> inactive
  writeFileSync(lockPath, JSON.stringify({ pid: findUnusedPid(), token: 'stale', createdAt: Date.now() }));
  assert.equal(isMigrationLockActive(dbPath), false);

  // Live PID (current process) -> active; times out when not cleared
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'live', createdAt: Date.now() }));
  assert.equal(isMigrationLockActive(dbPath), true);
  assert.equal(await waitForActiveMigrationLock(dbPath, { timeoutMs: 120, pollMs: 25 }), false);

  // Live PID cleared shortly -> wait succeeds
  setTimeout(() => rmSync(lockPath, { force: true }), 80);
  assert.equal(await waitForActiveMigrationLock(dbPath, { timeoutMs: 1000, pollMs: 25 }), true);
});

test('startup rejects partial/untracked/corrupt DBs and propagates migration failures without starting server', { skip: process.platform === 'win32' }, async (t) => {
  const dir = makeTempDir(t);
  const binDir = path.join(dir, 'bin');
  const logPath = path.join(dir, 'npm.log');
  mkdirSync(binDir);

  const runCase = async (name, envOverrides, mode) => {
    const caseLog = `${logPath}.${name}`;
    writeFakeNpm(binDir, caseLog, mode);
    try {
      const result = await execFile(process.execPath, [SCRIPT_PATH], {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          PORT: '3000',
          ...envOverrides,
        },
      });
      const calls = existsSync(caseLog)
        ? readFileSync(caseLog, 'utf8').trim().split('\n').filter(Boolean)
        : [];
      return { code: 0, stdout: result.stdout, stderr: result.stderr, calls };
    } catch (err) {
      const calls = existsSync(caseLog)
        ? readFileSync(caseLog, 'utf8').trim().split('\n').filter(Boolean)
        : [];
      return { code: err.code, stdout: err.stdout ?? '', stderr: err.stderr ?? '', calls };
    }
  };

  // 1. Fresh missing DB -> runs db:migration:up; failure aborts with exact code 42
  const failRes = await runCase('fail', { NODE_ENV: 'development', FREEAPI_DB_PATH: path.join(dir, 'fail.db') }, 'fail-migration');
  assert.equal(failRes.code, 42);
  assert.deepEqual(failRes.calls, ['run db:migration:up -w server']);
  assert.match(failRes.stderr, /Initial database migration failed/);

  // 2. Empty zero-table SQLite file -> runs db:migration:up (and propagates error)
  const emptyDb = path.join(dir, 'empty.db');
  const dEmpty = new BetterSqlite(emptyDb);
  dEmpty.pragma('user_version = 0');
  dEmpty.close();
  const emptyRes = await runCase('empty', { NODE_ENV: 'development', FREEAPI_DB_PATH: emptyDb }, 'fail-migration');
  assert.equal(emptyRes.code, 42);
  assert.deepEqual(emptyRes.calls, ['run db:migration:up -w server']);

  // 3. Partially migrated DB (1 migration out of real repo set) with no lock -> refuses startup with exit 1
  const partialDb = path.join(dir, 'partial.db');
  const dPartial = new BetterSqlite(partialDb);
  dPartial.exec('CREATE TABLE migrations (id INTEGER PRIMARY KEY, filename TEXT NOT NULL UNIQUE)');
  dPartial.prepare('INSERT INTO migrations (filename) VALUES (?)').run('20260101_000000_legacy_baseline.ts');
  dPartial.close();
  const partialRes = await runCase('partial', { NODE_ENV: 'development', FREEAPI_DB_PATH: partialDb }, 'ok');
  assert.equal(partialRes.code, 1);
  assert.deepEqual(partialRes.calls, []);
  assert.match(partialRes.stderr, /partially migrated/);
  assert.match(partialRes.stderr, /npm run db:migration:up/);

  // 4. Untracked legacy tables -> refuses auto-migration, exits 1
  const untrackedDb = path.join(dir, 'untracked.db');
  const dUntracked = new BetterSqlite(untrackedDb);
  dUntracked.exec('CREATE TABLE existing_data (id INTEGER PRIMARY KEY)');
  dUntracked.close();
  const untrackedRes = await runCase('untracked', { NODE_ENV: 'development', FREEAPI_DB_PATH: untrackedDb }, 'ok');
  assert.equal(untrackedRes.code, 1);
  assert.deepEqual(untrackedRes.calls, []);
  assert.match(untrackedRes.stderr, /Refusing to auto-migrate/);

  // 5. Corrupted DB file -> exits 1 loudly
  const corruptDb = path.join(dir, 'corrupt.db');
  writeFileSync(corruptDb, 'corrupted bytes');
  const corruptRes = await runCase('corrupt', { NODE_ENV: 'development', FREEAPI_DB_PATH: corruptDb }, 'ok');
  assert.equal(corruptRes.code, 1);
  assert.deepEqual(corruptRes.calls, []);

  // 6. NODE_ENV=development set only inside FREEAPI_ENV_PATH -> still detects fresh DB and runs migrations
  const dotEnv = path.join(dir, 'dev.env');
  writeFileSync(dotEnv, `NODE_ENV=development\nFREEAPI_DB_PATH="${path.join(dir, 'from-dotenv.db')}"\n`, 'utf8');
  const dotEnvLog = `${logPath}.dotenv`;
  writeFakeNpm(binDir, dotEnvLog, 'fail-migration');
  const childEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, PORT: '3000', FREEAPI_ENV_PATH: dotEnv };
  delete childEnv.NODE_ENV;
  delete childEnv.FREEAPI_DB_PATH;
  await assert.rejects(
    execFile(process.execPath, [SCRIPT_PATH], { env: childEnv }),
    (err) => err.code === 42,
  );
  const dotEnvCalls = readFileSync(dotEnvLog, 'utf8').trim().split('\n').filter(Boolean);
  assert.deepEqual(dotEnvCalls, ['run db:migration:up -w server']);
});

test('superviseBackend exits immediately on backend crash with exact code and no restart loop', async (t) => {
  const dir = makeTempDir(t);
  const logFile = path.join(dir, 'spawns.log');
  const childScript = path.join(dir, 'crash.mjs');
  writeFileSync(
    childScript,
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(logFile)}, String(process.pid) + '\\n');\nprocess.exit(17);\n`,
    'utf8',
  );

  const errors = [];
  const res = await superviseBackend({
    command: process.execPath,
    args: [childScript],
    cwd: dir,
    watchDirs: [dir],
    stdio: 'ignore',
    registerSignalHandlers: false,
    onLog: () => {},
    onError: (msg) => errors.push(msg),
  });

  assert.equal(res.code, 17);
  assert.equal(res.crashed, true);
  assert.equal(readFileSync(logFile, 'utf8').trim().split('\n').length, 1);
  assert.match(errors.join('\n'), /exited unexpectedly with code 17/);
});

test('superviseBackend treats unexpected exit 0 as a failure (exit 1)', async (t) => {
  const dir = makeTempDir(t);
  const childScript = path.join(dir, 'exit0.mjs');
  writeFileSync(childScript, 'process.exit(0);\n', 'utf8');

  const res = await superviseBackend({
    command: process.execPath,
    args: [childScript],
    cwd: dir,
    watchDirs: [dir],
    stdio: 'ignore',
    registerSignalHandlers: false,
    onLog: () => {},
    onError: () => {},
  });

  assert.equal(res.code, 1);
  assert.equal(res.crashed, true);
  assert.equal(res.unexpectedZeroExit, true);
});

test('superviseBackend hot-reloads on source edit and exits immediately on persistent post-reload crash', async (t) => {
  const dir = makeTempDir(t);
  const watchDir = path.join(dir, 'src');
  mkdirSync(watchDir);
  const stateFile = path.join(watchDir, 'mode.json');
  const logFile = path.join(dir, 'pids.log');
  const childScript = path.join(dir, 'server.mjs');
  writeFileSync(stateFile, JSON.stringify({ crash: false }), 'utf8');
  writeFileSync(
    childScript,
    `
import { appendFileSync, readFileSync } from 'node:fs';
const mode = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ pid: process.pid, crash: mode.crash }) + '\\n');
if (mode.crash) process.exit(23);
setInterval(() => {}, 10_000);
process.on('SIGTERM', () => process.exit(0));
`,
    'utf8',
  );

  const resultPromise = superviseBackend({
    command: process.execPath,
    args: [childScript],
    cwd: dir,
    watchDirs: [watchDir],
    debounceMs: 80,
    stdio: 'ignore',
    registerSignalHandlers: false,
    onLog: () => {},
    onError: () => {},
  });

  // 1. Wait for first healthy boot
  const firstBoot = await waitForFileLines(logFile, 1);
  const pid1 = JSON.parse(firstBoot[0]).pid;

  // 2. Edit a watched file -> triggers hot reload into a healthy second instance
  const helperFile = path.join(watchDir, 'helper.ts');
  writeFileSync(helperFile, 'export const v = 1;\n', 'utf8');
  const secondBoot = await waitForFileLines(logFile, 2);
  const pid2 = JSON.parse(secondBoot[1]).pid;
  assert.notEqual(pid2, pid1);
  assert.equal(JSON.parse(secondBoot[1]).crash, false);

  // 3. Edit watched file to trigger persistent crash -> supervisor exits 23 with NO loop (exactly 3 spawns total)
  writeFileSync(stateFile, JSON.stringify({ crash: true }), 'utf8');
  const res = await resultPromise;
  assert.equal(res.code, 23);
  assert.equal(res.crashed, true);
  const allSpawns = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(allSpawns.length, 3);
  assert.equal(JSON.parse(allSpawns[2]).crash, true);
});

test('superviseBackend forwards SIGTERM cleanly and stops child process', { skip: process.platform === 'win32' }, async (t) => {
  const dir = makeTempDir(t);
  const pidFile = path.join(dir, 'child.pid');
  const childScript = path.join(dir, 'child.mjs');
  const wrapperScript = path.join(dir, 'wrapper.mjs');
  writeFileSync(
    childScript,
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');\nsetInterval(() => {}, 10_000);\nprocess.on('SIGTERM', () => process.exit(0));\n`,
    'utf8',
  );
  writeFileSync(
    wrapperScript,
    `import { superviseBackend } from ${JSON.stringify(`file://${SCRIPT_PATH}`)};\nconst res = await superviseBackend({ command: process.execPath, args: [${JSON.stringify(childScript)}], cwd: ${JSON.stringify(dir)}, watchDirs: [${JSON.stringify(dir)}], stdio: 'ignore', onLog: () => {}, onError: () => {} });\nprocess.exit(res.stoppedBySignal ? 0 : (res.code ?? 1));\n`,
    'utf8',
  );

  const supervisor = spawn(process.execPath, [wrapperScript], { stdio: 'ignore' });
  const lines = await waitForFileLines(pidFile, 1);
  const childPid = Number(lines[0]);

  const exitCode = await new Promise((resolve) => {
    supervisor.once('exit', (code) => resolve(code));
    supervisor.kill('SIGTERM');
  });
  assert.equal(exitCode, 0);

  // Confirm child process is no longer alive
  await new Promise((r) => setTimeout(r, 100));
  assert.throws(() => process.kill(childPid, 0), (err) => err?.code === 'ESRCH');
});

test('concurrently --kill-others-on-fail stops sibling client when supervised backend crashes', { skip: process.platform === 'win32' }, async (t) => {
  const dir = makeTempDir(t);
  const crashScript = path.join(dir, 'backend.mjs');
  const wrapperScript = path.join(dir, 'supervisor.mjs');
  const siblingScript = path.join(dir, 'sibling.mjs');
  const siblingStoppedFile = path.join(dir, 'sibling.stopped');

  writeFileSync(crashScript, 'setTimeout(() => process.exit(19), 200);\n', 'utf8');
  writeFileSync(
    wrapperScript,
    `import { superviseBackend } from ${JSON.stringify(`file://${SCRIPT_PATH}`)};\nconst res = await superviseBackend({ command: process.execPath, args: [${JSON.stringify(crashScript)}], cwd: ${JSON.stringify(dir)}, stdio: 'ignore', onLog: () => {}, onError: () => {} });\nprocess.exit(res.code ?? 1);\n`,
    'utf8',
  );
  writeFileSync(
    siblingScript,
    `import { writeFileSync } from 'node:fs';\nprocess.on('SIGTERM', () => { writeFileSync(${JSON.stringify(siblingStoppedFile)}, 'stopped'); process.exit(0); });\nsetInterval(() => {}, 10_000);\n`,
    'utf8',
  );

  const proc = spawn(
    CONCURRENTLY_BIN,
    [
      '--kill-others-on-fail',
      `${process.execPath} ${wrapperScript}`,
      `${process.execPath} ${siblingScript}`,
    ],
    { stdio: 'pipe' },
  );

  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve('timeout');
    }, 5000);
    proc.once('exit', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });

  assert.notEqual(code, 'timeout');
  assert.notEqual(code, 0);
  assert.equal(existsSync(siblingStoppedFile), true);
});
