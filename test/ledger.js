import { DatabaseSync } from 'node:sqlite'
import { Ledger } from '../src/ledger.js'

export function ledger(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const kv = new Map()
  return new Ledger({
    kv: { get: key => kv.get(key), put: (key, value) => kv.set(key, value) },
    sql: {
      databaseSize: 0,
      exec(sql, ...args) {
        if (/^\s*CREATE /i.test(sql)) return db.exec(sql)
        const params = args.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value)
        const rows = db.prepare(sql).all(...params)
        return { toArray: () => rows, [Symbol.iterator]: () => rows.values() }
      },
    },
    transactionSync(fn) {
      db.exec('BEGIN')
      try {
        const result = fn()
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  })
}
