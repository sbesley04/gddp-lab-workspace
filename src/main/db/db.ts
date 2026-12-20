// Thin wrapper over node:sqlite (built into Electron's Node runtime: no native modules to rebuild).
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { copyFileSync, existsSync } from 'node:fs'
import { MIGRATIONS } from './migrations'

export type Row = Record<string, any>

export class Db {
  readonly raw: DatabaseSync
  private cache = new Map<string, StatementSync>()
  private depth = 0

  constructor(private readonly path: string, opts: { readOnly?: boolean } = {}) {
    this.raw = new DatabaseSync(path, { readOnly: opts.readOnly ?? false })
    // Rollback journal (not WAL): a single file plus a transient journal is safer to copy and back up,
    // and avoids WAL's shared-memory requirements on network filesystems.
    if (opts.readOnly) this.raw.exec('PRAGMA busy_timeout = 3000; PRAGMA query_only = ON;')
    else this.raw.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 3000;')
  }

  stmt(sql: string): StatementSync {
    let s = this.cache.get(sql)
    if (!s) {
      s = this.raw.prepare(sql)
      this.cache.set(sql, s)
    }
    return s
  }

  run(sql: string, ...params: any[]) {
    return this.stmt(sql).run(...params)
  }

  get<T = Row>(sql: string, ...params: any[]): T | undefined {
    return this.stmt(sql).get(...params) as T | undefined
  }

  all<T = Row>(sql: string, ...params: any[]): T[] {
    return this.stmt(sql).all(...params) as T[]
  }

  exec(sql: string) {
    this.raw.exec(sql)
  }

  /** Runs fn atomically. Nested calls use savepoints. Any thrown error, including a failed COMMIT, rolls everything back. */
  transaction<T>(fn: () => T): T {
    const sp = `sp${this.depth}`
    const outer = this.depth === 0
    if (outer) this.raw.exec('BEGIN IMMEDIATE')
    else this.raw.exec(`SAVEPOINT ${sp}`)
    this.depth++
    let out: T
    try {
      out = fn()
    } catch (e) {
      this.depth--
      this.undo(outer, sp)
      throw e
    }
    this.depth--
    try {
      // COMMIT can fail (SQLITE_BUSY while another connection reads, a full disk). Roll back so the connection is
      // usable again and depth stays consistent; otherwise every later transaction fails until restart.
      this.raw.exec(outer ? 'COMMIT' : `RELEASE ${sp}`)
    } catch (e) {
      this.undo(outer, sp)
      throw e
    }
    return out
  }

  private undo(outer: boolean, sp: string) {
    // SQLite may already have rolled back by itself (SQLITE_FULL, IOERR, NOMEM); a second ROLLBACK would throw and
    // hide the real error.
    if (!this.raw.isTransaction) return
    try {
      this.raw.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`)
    } catch {
      // Keep the original error.
    }
  }

  migrate(): number {
    this.raw.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const current = (this.get<{ v: number | null }>('SELECT MAX(version) AS v FROM schema_migrations')?.v ?? 0) as number
    if (current > MIGRATIONS.length)
      throw new Error(`This project was created by a newer version of the app (schema ${current}; this app supports ${MIGRATIONS.length}). Update the app to open it.`)
    // Before changing the schema of an existing project, keep a copy of the database as it was. Nothing else has it
    // open for writing (the project lock), and the rollback journal means the single file is the whole database.
    if (current > 0 && current < MIGRATIONS.length && this.path !== ':memory:') {
      const copy = `${this.path}.before-schema-${MIGRATIONS.length}.bak`
      if (!existsSync(copy)) copyFileSync(this.path, copy)
    }
    for (let v = current + 1; v <= MIGRATIONS.length; v++) {
      this.transaction(() => {
        this.raw.exec(MIGRATIONS[v - 1])
        this.run('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)', v, new Date().toISOString())
      })
    }
    return MIGRATIONS.length
  }

  close() {
    this.cache.clear()
    this.raw.close()
  }
}
