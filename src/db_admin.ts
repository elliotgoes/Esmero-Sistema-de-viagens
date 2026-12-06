import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ValidationError } from './errors.ts';

export interface DatabaseBackup {
  file_name: string;
  size_bytes: number;
  created_at: string;
}

const SNAPSHOT_NAME = /^voyage-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-[a-f0-9-]{36})?\.db$/;

export function inspectDatabase(db: DatabaseSync): { integrity: string; foreign_key_violations: number } {
  const checks = db.prepare('PRAGMA integrity_check').all();
  return {
    integrity: checks.map((row) => String(Object.values(row)[0])).join('\n'),
    foreign_key_violations: db.prepare('PRAGMA foreign_key_check').all().length,
  };
}

export function listDatabaseBackups(directory = path.resolve('data', 'backups')): DatabaseBackup[] {
  if (!fs.existsSync(directory)) return [];
  const result: DatabaseBackup[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !SNAPSHOT_NAME.test(entry.name)) continue;
    const stat = fs.statSync(path.join(directory, entry.name), { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    result.push({ file_name: entry.name, size_bytes: stat.size, created_at: stat.mtime.toISOString() });
  }
  return result.sort((a, b) =>
    b.created_at.localeCompare(a.created_at) || b.file_name.localeCompare(a.file_name),
  );
}

export function createDatabaseBackup(
  db: DatabaseSync,
  dbPath: string,
  directory = path.resolve('data', 'backups'),
): DatabaseBackup & { file_path: string } {
  if (dbPath === ':memory:') {
    throw new ValidationError('Backup via VACUUM INTO indisponível para banco em memória (:memory:)');
  }
  const maxBackups = Number(process.env.MAX_BACKUPS || 10);
  if (!Number.isSafeInteger(maxBackups) || maxBackups < 1) {
    throw new ValidationError('MAX_BACKUPS deve ser um inteiro positivo');
  }
  fs.mkdirSync(directory, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `voyage-backup-${stamp}-${randomUUID()}.db`;
  const targetPath = path.join(directory, fileName);
  const temporaryPath = `${targetPath}.tmp`;
  let stat: fs.Stats;
  try {
    db.prepare('VACUUM INTO ?').run(temporaryPath);
    const snapshot = new DatabaseSync(temporaryPath, { readOnly: true });
    try {
      const results = snapshot.prepare('PRAGMA integrity_check').all();
      if (results.length !== 1 || Object.values(results[0] ?? {})[0] !== 'ok') {
        throw new Error('O snapshot não passou na verificação de integridade');
      }
    } finally {
      snapshot.close();
    }
    stat = fs.statSync(temporaryPath);
    fs.renameSync(temporaryPath, targetPath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }

  for (const backup of listDatabaseBackups(directory).slice(maxBackups)) {
    fs.rmSync(path.join(directory, backup.file_name), { force: true });
  }
  return { file_name: fileName, file_path: targetPath, size_bytes: stat.size, created_at: stat.mtime.toISOString() };
}
