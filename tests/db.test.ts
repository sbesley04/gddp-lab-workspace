import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Db } from '../src/main/db/db'

describe('Db.transaction', () => {
  it('rolls back and stays usable when COMMIT fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bari-dbtx-'))
    const path = join(dir, 'w.sqlite')
    const db = new Db(path)
    try {
      db.exec('PRAGMA busy_timeout = 0')
      db.exec('CREATE TABLE t(x)')
      db.exec('INSERT INTO t VALUES (0)')
      // A second connection holding a read open keeps a SHARED lock, so COMMIT fails with SQLITE_BUSY.
      const reader = new DatabaseSync(path)
      reader.exec('BEGIN')
      const it = reader.prepare('SELECT x FROM t').iterate()
      it.next()
      expect(() => db.transaction(() => db.run('INSERT INTO t VALUES (1)'))).toThrow(/locked|busy/i)
      expect(db.raw.isTransaction).toBe(false)
      it.return?.()
      reader.exec('COMMIT')
      reader.close()

      db.transaction(() => db.run('INSERT INTO t VALUES (2)'))
      expect(db.all<{ x: number }>('SELECT x FROM t ORDER BY x').map((r) => r.x)).toEqual([0, 2])
    } finally {
      db.raw.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rolls back a nested savepoint without touching the outer work', () => {
    const db = new Db(':memory:')
    db.exec('CREATE TABLE t(x)')
    db.transaction(() => {
      db.run('INSERT INTO t VALUES (1)')
      expect(() =>
        db.transaction(() => {
          db.run('INSERT INTO t VALUES (2)')
          throw new Error('inner')
        })
      ).toThrow('inner')
    })
    expect(db.all<{ x: number }>('SELECT x FROM t').map((r) => r.x)).toEqual([1])
  })
})
