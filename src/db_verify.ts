import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDatabase } from './database.ts';
import { createDatabaseBackup, inspectDatabase } from './db_admin.ts';

function readSchema(db: DatabaseSync): Map<string, string[]> {
  const tables = db.prepare(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all();
  const columns = db.prepare('SELECT name FROM pragma_table_info(?)');
  return new Map(tables.map(({ name }) => [
    String(name),
    columns.all(String(name)).map((column) => String(column.name)),
  ]));
}

function verify(db: DatabaseSync, expected: Map<string, string[]>): void {
  const actual = readSchema(db);
  for (const [table, columns] of expected) {
    for (const column of columns) {
      if (!actual.get(table)?.includes(column)) throw new Error(`Coluna ausente: ${table}.${column}`);
    }
  }
  const checks = inspectDatabase(db);
  if (checks.integrity !== 'ok') throw new Error(`integrity_check: ${checks.integrity}`);
  if (checks.foreign_key_violations !== 0) {
    throw new Error(`foreign_key_check: ${checks.foreign_key_violations} violações`);
  }
}

function verifyBackup(source: DatabaseSync, sourcePath: string, directory: string, expected: Map<string, string[]>): void {
  const { file_path } = createDatabaseBackup(source, sourcePath, directory);
  const snapshot = new DatabaseSync(file_path, { readOnly: true });
  try {
    verify(snapshot, expected);
  } finally {
    snapshot.close();
  }
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agency-db-verify-'));
const expectedDb = createDatabase();
try {
  const expected = readSchema(expectedDb);
  const configuredPath = process.env.DB_PATH ?? path.resolve('data', 'agency.db');
  const useExisting = configuredPath !== ':memory:' && fs.existsSync(configuredPath);
  if (!useExisting && process.env.DB_PATH && configuredPath !== ':memory:') {
    throw new Error(`Banco configurado não encontrado: ${configuredPath}`);
  }
  const sourcePath = useExisting ? configuredPath : path.join(scratch, 'verify.db');
  const source = useExisting
    ? new DatabaseSync(sourcePath, { readOnly: true })
    : createDatabase(sourcePath);
  try {
    verify(source, expected);
    verifyBackup(source, sourcePath, path.join(scratch, 'backups'), expected);
  } finally {
    source.close();
  }
  console.log(`SQLite OK | ${expected.size} tabelas | integridade e chaves estrangeiras OK | snapshot reaberto e validado`);
} finally {
  expectedDb.close();
  fs.rmSync(scratch, { recursive: true, force: true });
}
