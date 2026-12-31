import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import type { Db } from '../types.js';
import { DEFAULT_MIGRATIONS, type MigrationModule } from './defaults.js';

export type MigrationDirection = 'up' | 'down';
export type MigrationState = 'applied' | 'pending';

export interface MigrationRunnerOptions {
  migrationsDir?: string;
  migrationFileExtension?: '.ts' | '.js';
  lockTimeoutMs?: number;
}

interface MigrationLockMetadata {
  pid: number;
  token: string;
  createdAt: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const LOCK_POLL_MIN_MS = 40;
const LOCK_POLL_MAX_MS = 150;
const STALE_CORRUPT_LOCK_GRACE_MS = 5_000;
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function lockPathForDb(db: Db): string | null {
  if (db.memory === true) return null;
  const dbPath = db.name;
  if (!dbPath || dbPath === ':memory:') return null;
  return `${path.resolve(dbPath)}.migrate.lock`;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists under another user — definitely alive.
    return code === 'EPERM';
  }
}

function readLockFile(lockPath: string): { meta: MigrationLockMetadata | null; raw: string | null; mtimeMs: number } {
  try {
    const stat = fs.lstatSync(lockPath);
    if (!stat.isFile()) return { meta: null, raw: null, mtimeMs: stat.mtimeMs };
    const raw = fs.readFileSync(lockPath, 'utf8');
    try {
      const parsed = JSON.parse(raw) as Partial<MigrationLockMetadata>;
      if (
        typeof parsed.pid === 'number' &&
        Number.isInteger(parsed.pid) &&
        parsed.pid > 0 &&
        typeof parsed.token === 'string' &&
        parsed.token.length > 0 &&
        typeof parsed.createdAt === 'number'
      ) {
        return { meta: parsed as MigrationLockMetadata, raw, mtimeMs: stat.mtimeMs };
      }
    } catch {
      // Malformed/truncated JSON — preserve raw and mtimeMs so aged corrupt locks can be reclaimed.
    }
    return { meta: null, raw, mtimeMs: stat.mtimeMs };
  } catch {
    return { meta: null, raw: null, mtimeMs: 0 };
  }
}

function tryReclaimStaleLock(lockPath: string): boolean {
  const snapshot = readLockFile(lockPath);
  // Active process holds this lock — never touch it.
  if (snapshot.meta && isPidAlive(snapshot.meta.pid)) return false;
  // Unreadable/partial lockfile younger than grace window may be mid-write.
  if (!snapshot.meta && (snapshot.mtimeMs === 0 || Date.now() - snapshot.mtimeMs < STALE_CORRUPT_LOCK_GRACE_MS)) {
    return false;
  }

  // Re-check exact content before renaming aside so we never remove a lock
  // freshly acquired by another live process between read and reclaim.
  const latest = readLockFile(lockPath);
  if (latest.meta && isPidAlive(latest.meta.pid)) return false;
  if (latest.raw !== snapshot.raw || latest.mtimeMs !== snapshot.mtimeMs) return false;

  const reclaimedPath = `${lockPath}.stale.${crypto.randomUUID()}`;
  try {
    fs.renameSync(lockPath, reclaimedPath);
  } catch {
    return false;
  }
  try {
    fs.unlinkSync(reclaimedPath);
  } catch {
    // Best-effort cleanup of renamed stale marker.
  }
  return true;
}

function tryAcquireLock(lockPath: string): string | null {
  const token = crypto.randomUUID();
  let fd: number;
  try {
    // O_CREAT | O_EXCL ('wx') is atomic and refuses to follow existing symlinks.
    fd = fs.openSync(lockPath, 'wx', 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') return null;
    throw err;
  }
  try {
    const payload: MigrationLockMetadata = {
      pid: process.pid,
      token,
      createdAt: Date.now(),
    };
    fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    throw err;
  }
  fs.closeSync(fd);
  return token;
}

function releaseLock(lockPath: string, token: string): void {
  const current = readLockFile(lockPath);
  // Only remove the lockfile if this holder still owns the token.
  if (!current.meta || current.meta.token !== token) return;
  try {
    fs.unlinkSync(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
}

function withMigrationLockSync<T>(db: Db, timeoutMs: number, fn: () => T): T {
  const lockPath = lockPathForDb(db);
  if (!lockPath) return fn();

  const deadline = Date.now() + timeoutMs;
  let token: string | null = null;
  let waitMs = LOCK_POLL_MIN_MS;
  while (!token) {
    token = tryAcquireLock(lockPath);
    if (token) break;
    if (tryReclaimStaleLock(lockPath)) continue;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for migration lock at ${lockPath} after ${timeoutMs}ms`);
    }
    sleepSync(waitMs);
    waitMs = Math.min(LOCK_POLL_MAX_MS, waitMs + 20);
  }

  try {
    return fn();
  } finally {
    releaseLock(lockPath, token);
  }
}

async function withMigrationLockAsync<T>(db: Db, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
  const lockPath = lockPathForDb(db);
  if (!lockPath) return fn();

  const deadline = Date.now() + timeoutMs;
  let token: string | null = null;
  let waitMs = LOCK_POLL_MIN_MS;
  while (!token) {
    token = tryAcquireLock(lockPath);
    if (token) break;
    if (tryReclaimStaleLock(lockPath)) continue;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for migration lock at ${lockPath} after ${timeoutMs}ms`);
    }
    await sleepAsync(waitMs);
    waitMs = Math.min(LOCK_POLL_MAX_MS, waitMs + 20);
  }

  try {
    return await fn();
  } finally {
    releaseLock(lockPath, token);
  }
}

export interface MigrationStatus {
  filename: string;
  status: MigrationState;
  appliedAt: string | null;
}

interface AppliedMigrationRow {
  filename: string;
  applied_at: string;
}

interface MigrationRecord {
  filename: string;
  module?: MigrationModule;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');

const CREATE_MIGRATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    filename TEXT NOT NULL UNIQUE,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`;

export async function runMigrations(
  db: Db,
  direction: MigrationDirection = 'up',
  options: MigrationRunnerOptions = {},
): Promise<void> {
  const timeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  return withMigrationLockAsync(db, timeoutMs, async () => {
    initializeMigrationTracking(db);
    const records = getMigrationRecords(options);

    if (direction === 'up') {
      await runPendingMigrations(db, records, options);
      return;
    }

    if (direction === 'down') {
      await runLatestDownMigration(db, records, options);
      return;
    }

    throw new Error(`Unknown migration direction: ${direction}`);
  });
}

export function runMigrationsSync(
  db: Db,
  direction: MigrationDirection = 'up',
  options: { lockTimeoutMs?: number } = {},
): void {
  const timeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  withMigrationLockSync(db, timeoutMs, () => {
    initializeMigrationTracking(db);
    const records = getDefaultMigrationRecords();

    if (direction === 'up') {
      runPendingMigrationsSync(db, records);
      return;
    }

    if (direction === 'down') {
      runLatestDownMigrationSync(db, records);
      return;
    }

    throw new Error(`Unknown migration direction: ${direction}`);
  });
}

/** Apply only the named migrations, in their usual order. Builds a database as
 *  an older release left it. */
export function applyMigrationsSync(db: Db, filenames: ReadonlySet<string>): void {
  withMigrationLockSync(db, DEFAULT_LOCK_TIMEOUT_MS, () => {
    initializeMigrationTracking(db);
    runPendingMigrationsSync(db, getDefaultMigrationRecords().filter(record => filenames.has(record.filename)));
  });
}

export function getMigrationStatuses(
  db: Db,
  options: MigrationRunnerOptions = {},
): MigrationStatus[] {
  initializeMigrationTracking(db);

  const applied = getAppliedMigrations(db);
  return getMigrationRecords(options).map(record => ({
    filename: record.filename,
    status: applied.has(record.filename) ? 'applied' : 'pending',
    appliedAt: applied.get(record.filename) ?? null,
  }));
}

function initializeMigrationTracking(db: Db): void {
  ensureMigrationsTable(db);
}

function ensureMigrationsTable(db: Db): void {
  db.exec(CREATE_MIGRATIONS_TABLE_SQL);
}

async function runPendingMigrations(
  db: Db,
  records: readonly MigrationRecord[],
  options: MigrationRunnerOptions,
): Promise<void> {
  const applied = getAppliedMigrations(db);

  for (const record of records) {
    if (applied.has(record.filename)) continue;

    const migration = await loadMigrationModule(record, options);
    const applyMigration = db.transaction(() => {
      migration.up(db);
      db.prepare('INSERT INTO migrations (filename) VALUES (?)').run(record.filename);
    });

    applyMigration();
    applied.set(record.filename, new Date().toISOString());
  }
}

async function runLatestDownMigration(
  db: Db,
  records: readonly MigrationRecord[],
  options: MigrationRunnerOptions,
): Promise<void> {
  const row = db.prepare(`
    SELECT filename
      FROM migrations
     ORDER BY id DESC
     LIMIT 1
  `).get() as { filename: string } | undefined;

  if (!row) return;

  const record = records.find(record => record.filename === row.filename);
  if (!record) throw new Error(`Migration file not found: ${row.filename}`);

  const migration = await loadMigrationModule(record, options);
  const revertMigration = db.transaction(() => {
    migration.down(db);
    db.prepare('DELETE FROM migrations WHERE filename = ?').run(row.filename);
  });

  revertMigration();
}

function runPendingMigrationsSync(
  db: Db,
  records: readonly MigrationRecord[],
): void {
  const applied = getAppliedMigrations(db);

  for (const record of records) {
    if (applied.has(record.filename)) continue;
    if (!record.module) throw new Error(`Migration ${record.filename} cannot run synchronously`);

    const applyMigration = db.transaction(() => {
      record.module!.up(db);
      db.prepare('INSERT INTO migrations (filename) VALUES (?)').run(record.filename);
    });

    applyMigration();
    applied.set(record.filename, new Date().toISOString());
  }
}

function runLatestDownMigrationSync(
  db: Db,
  records: readonly MigrationRecord[],
): void {
  const row = db.prepare(`
    SELECT filename
      FROM migrations
     ORDER BY id DESC
     LIMIT 1
  `).get() as { filename: string } | undefined;

  if (!row) return;

  const record = records.find(record => record.filename === row.filename);
  if (!record?.module) throw new Error(`Migration ${row.filename} cannot run synchronously`);

  const revertMigration = db.transaction(() => {
    record.module!.down(db);
    db.prepare('DELETE FROM migrations WHERE filename = ?').run(row.filename);
  });

  revertMigration();
}

function getAppliedMigrations(db: Db): Map<string, string> {
  const rows = db.prepare(`
    SELECT filename, applied_at
      FROM migrations
     ORDER BY filename ASC
  `).all() as AppliedMigrationRow[];

  return new Map(rows.map(row => [row.filename, row.applied_at]));
}

function getMigrationRecords(options: MigrationRunnerOptions): MigrationRecord[] {
  if (isDefaultMigrationSet(options)) return getDefaultMigrationRecords();

  return getMigrationFilenames(options).map(filename => ({ filename }));
}

function getDefaultMigrationRecords(): MigrationRecord[] {
  return DEFAULT_MIGRATIONS.map(migration => ({
    filename: migration.filename,
    module: migration.module,
  }));
}

function getMigrationFilenames(options: MigrationRunnerOptions): string[] {
  const migrationsDir = getMigrationsDir(options);
  if (!fs.existsSync(migrationsDir)) return [];

  const extension = getMigrationFileExtension(options);
  return fs.readdirSync(migrationsDir, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
    .filter(filename => filename.endsWith(extension) && !filename.endsWith('.d.ts'))
    .sort((left, right) => left.localeCompare(right));
}

async function loadMigrationModule(
  record: MigrationRecord,
  options: MigrationRunnerOptions,
): Promise<MigrationModule> {
  if (record.module) return record.module;

  const migrationPath = path.join(getMigrationsDir(options), record.filename);
  if (!fs.existsSync(migrationPath)) {
    throw new Error(`Migration file not found: ${record.filename}`);
  }

  const imported = await import(pathToFileURL(migrationPath).href) as Partial<MigrationModule>;
  if (typeof imported.up !== 'function' || typeof imported.down !== 'function') {
    throw new Error(`Migration ${record.filename} must export up(db) and down(db) functions`);
  }

  return {
    up: imported.up,
    down: imported.down,
  };
}

function isDefaultMigrationSet(options: MigrationRunnerOptions): boolean {
  return options.migrationsDir === undefined && options.migrationFileExtension === undefined;
}

function getMigrationsDir(options: MigrationRunnerOptions): string {
  return options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
}

function getMigrationFileExtension(options: MigrationRunnerOptions): '.ts' | '.js' {
  if (options.migrationFileExtension) return options.migrationFileExtension;
  return fileURLToPath(import.meta.url).endsWith('.ts') ? '.ts' : '.js';
}
