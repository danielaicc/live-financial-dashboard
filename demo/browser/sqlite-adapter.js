// Makes a sql.js database (SQLite compiled for the browser) look like the
// better-sqlite3 database the app's services expect. Only the parts the
// services use are covered.

const isNamed = (args) =>
  args.length === 1 && args[0] !== null && typeof args[0] === 'object' && !Array.isArray(args[0]) && !(args[0] instanceof Uint8Array);

class Statement {
  constructor(raw, sql) {
    this.raw = raw;
    this.sql = sql;
    this.plucked = false;
  }

  pluck(on = true) {
    this.plucked = on;
    return this;
  }

  params(args) {
    if (isNamed(args)) {
      // better-sqlite3 takes { name } for @name, :name or $name; sql.js wants the prefix.
      const bound = {};
      for (const [, prefix, name] of this.sql.matchAll(/([@:$])([A-Za-z_]\w*)/g)) {
        if (name in args[0]) bound[prefix + name] = args[0][name] ?? null;
      }
      return bound;
    }
    return args.flat().map((v) => v ?? null);
  }

  all(...args) {
    const stmt = this.raw.prepare(this.sql);
    try {
      stmt.bind(this.params(args));
      const rows = [];
      while (stmt.step()) rows.push(this.plucked ? stmt.get()[0] : stmt.getAsObject());
      return rows;
    } finally {
      stmt.free();
    }
  }

  get(...args) {
    return this.all(...args)[0];
  }

  iterate(...args) {
    return this.all(...args)[Symbol.iterator]();
  }

  run(...args) {
    this.raw.run(this.sql, this.params(args));
    const changes = this.raw.getRowsModified();
    const lastInsertRowid = this.raw.exec('SELECT last_insert_rowid()')[0].values[0][0];
    return { changes, lastInsertRowid };
  }
}

export function adaptDatabase(raw) {
  let depth = 0;
  raw.run('PRAGMA foreign_keys = ON');
  return {
    prepare: (sql) => new Statement(raw, sql),
    exec(sql) {
      raw.exec(sql);
      return this;
    },
    pragma() {},
    transaction(fn) {
      return (...args) => {
        const name = `demo_${depth}`;
        raw.run(depth === 0 ? 'BEGIN' : `SAVEPOINT ${name}`);
        depth += 1;
        try {
          const result = fn(...args);
          depth -= 1;
          raw.run(depth === 0 ? 'COMMIT' : `RELEASE ${name}`);
          return result;
        } catch (err) {
          depth -= 1;
          raw.run(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
          throw err;
        }
      };
    },
  };
}
