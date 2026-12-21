import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export type SqliteErrorCode = 'MISSING_FILE' | 'BUSY_OR_LOCKED' | 'SCHEMA_DRIFT' | 'UNKNOWN';

export interface SqliteQueryResult<T = Record<string, unknown>> {
  rows: T[] | null;
  errorCode?: SqliteErrorCode;
  errorMessage?: string;
}

function statPart(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '0:0';
  }
}

export function getSqliteFileStamp(dbPath: string): string | null {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return null;
  }
  return `${statPart(dbPath)}|${statPart(`${dbPath}-wal`)}|${statPart(`${dbPath}-shm`)}`;
}

function classifySqliteError(err: unknown): { errorCode: SqliteErrorCode; errorMessage: string } {
  const errorMessage = err instanceof Error ? err.message : String(err);
  if (/no such table|no such column|syntax error|has no column/i.test(errorMessage)) {
    return { errorCode: 'SCHEMA_DRIFT', errorMessage };
  }
  if (/locked|busy|disk i\/o/i.test(errorMessage)) {
    return { errorCode: 'BUSY_OR_LOCKED', errorMessage };
  }
  return { errorCode: 'UNKNOWN', errorMessage };
}

export function querySqliteReadOnlyDetailed<T = Record<string, unknown>>(
  dbPath: string,
  sql: string,
  params: Array<string | number | bigint | null> = [],
): SqliteQueryResult<T> {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { rows: [], errorCode: 'MISSING_FILE' };
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const stmt = db.prepare(sql);
    const rows = stmt.all(...params) as T[];
    return { rows };
  } catch (err: unknown) {
    // Handles SQLITE_BUSY during host WAL checkpoint, schema drift, or transient open errors
    const { errorCode, errorMessage } = classifySqliteError(err);
    return { rows: null, errorCode, errorMessage };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error
    }
  }
}

export function querySqliteReadOnly<T = Record<string, unknown>>(
  dbPath: string,
  sql: string,
  params: Array<string | number | bigint | null> = [],
): T[] | null {
  return querySqliteReadOnlyDetailed<T>(dbPath, sql, params).rows;
}

export function inspectSqliteTableFingerprint(dbPath: string, tableName: string): string | null {
  if (!dbPath || !fs.existsSync(dbPath) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tableName)) {
    return null;
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: unknown }>;
    if (!Array.isArray(rows) || rows.length === 0) {
      return null;
    }
    const cols = rows
      .map((r) => (typeof r.name === 'string' ? r.name : ''))
      .filter(Boolean)
      .sort();
    if (cols.length === 0) {
      return null;
    }
    return `${tableName}:${cols.length}:${cols.join(',')}`;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error
    }
  }
}
