// Adapts Cloudflare Workers SQLite-backed Durable Object storage
// (`ctx.storage.sql` + `ctx.storage.transactionSync`) to the synchronous
// `better-sqlite3` API expected by `src/services/*` and `src/db/migrations/*`.

const isNamedArgs = (args) =>
  args.length === 1 &&
  args[0] !== null &&
  typeof args[0] === 'object' &&
  !Array.isArray(args[0]) &&
  !(args[0] instanceof Uint8Array) &&
  !(args[0] instanceof ArrayBuffer);

const isIdentStart = (ch) =>
  (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_';
const isIdentChar = (ch) => isIdentStart(ch) || (ch >= '0' && ch <= '9');

const DML_START_RE = /^\s*(?:--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*(?:INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i;

function normalizeBindValue(val) {
  if (val === undefined || val === null) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  return val;
}

/**
 * Translates SQLite named parameter placeholders (`@name`, `:name`, `$name`)
 * into positional `?` placeholders while skipping single-quoted strings,
 * double-quoted/backtick/bracket identifiers, and `--` / `/* *\/` comments.
 */
export function rewriteNamedParams(sql) {
  const paramNames = [];
  let out = '';
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    // Line comment: -- ... \n
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i + 2);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    // Block comment: /* ... */
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    // Single-quoted string literal (handles '' escapes)
    if (ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // Double-quoted or backtick identifier (handles doubled delimiter escapes)
    if (ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // Bracket-quoted identifier: [...]
    if (ch === '[') {
      const end = sql.indexOf(']', i + 1);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    // Named parameter: @name, :name, or $name
    if ((ch === '@' || ch === ':' || ch === '$') && isIdentStart(next)) {
      let j = i + 2;
      while (j < len && isIdentChar(sql[j])) j += 1;
      paramNames.push({ prefix: ch, name: sql.slice(i + 1, j) });
      out += '?';
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }

  return { sql: out, paramNames };
}

class DoStatement {
  constructor(sqlStorage, rawSql) {
    this.sqlStorage = sqlStorage;
    this.rawSql = rawSql;
    this.plucked = false;
    this.compiled = null;
    this.isDml = DML_START_RE.test(rawSql);
  }

  pluck(on = true) {
    this.plucked = Boolean(on);
    return this;
  }

  _compile() {
    if (!this.compiled) {
      this.compiled = rewriteNamedParams(this.rawSql);
    }
    return this.compiled;
  }

  _prepareCall(args) {
    if (isNamedArgs(args)) {
      const { sql, paramNames } = this._compile();
      const obj = args[0];
      const bindings = paramNames.map(({ prefix, name }) => {
        if (Object.prototype.hasOwnProperty.call(obj, name)) {
          return normalizeBindValue(obj[name]);
        }
        const prefixed = prefix + name;
        if (Object.prototype.hasOwnProperty.call(obj, prefixed)) {
          return normalizeBindValue(obj[prefixed]);
        }
        return null;
      });
      return { sql, bindings };
    }
    return {
      sql: this.rawSql,
      bindings: args.flat().map(normalizeBindValue),
    };
  }

  all(...args) {
    const { sql, bindings } = this._prepareCall(args);
    const cursor = this.sqlStorage.exec(sql, ...bindings);
    if (this.plucked) {
      if (typeof cursor.raw === 'function') {
        const rows = [];
        for (const row of cursor.raw()) rows.push(row[0]);
        return rows;
      }
      const cols = Array.isArray(cursor.columnNames) ? cursor.columnNames : [];
      return cursor.toArray().map((row) => (cols.length ? row[cols[0]] : Object.values(row)[0]));
    }
    return cursor.toArray();
  }

  get(...args) {
    return this.all(...args)[0];
  }

  iterate(...args) {
    return this.all(...args)[Symbol.iterator]();
  }

  run(...args) {
    const { sql, bindings } = this._prepareCall(args);
    const cursor = this.sqlStorage.exec(sql, ...bindings);
    // Drain cursor so the statement executes fully before reading metadata.
    cursor.toArray();
    if (!this.isDml) {
      return { changes: cursor.rowsWritten ?? 0, lastInsertRowid: 0 };
    }
    const meta = this.sqlStorage
      .exec('SELECT changes() AS changes, last_insert_rowid() AS last_insert_rowid')
      .toArray()[0];
    return {
      changes: meta?.changes ?? cursor.rowsWritten ?? 0,
      lastInsertRowid: meta?.last_insert_rowid ?? 0,
    };
  }
}

/**
 * Creates a `better-sqlite3`-compatible adapter wrapping a Durable Object's
 * `ctx.storage` (requiring `.sql.exec(...)` and optionally `.transactionSync`).
 */
export function createDoDatabase(storage) {
  const sqlStorage = storage?.sql ?? storage;
  if (!sqlStorage || typeof sqlStorage.exec !== 'function') {
    throw new Error('Durable Object SQLite storage (ctx.storage.sql) is required.');
  }
  const hasTransactionSync = typeof storage?.transactionSync === 'function';
  let depth = 0;

  sqlStorage.exec('PRAGMA foreign_keys = ON');

  const db = {
    prepare(sql) {
      return new DoStatement(sqlStorage, sql);
    },

    exec(sql) {
      const cursor = sqlStorage.exec(sql);
      if (cursor && typeof cursor.toArray === 'function') cursor.toArray();
      return db;
    },

    pragma() {
      // PRAGMA journal_mode / busy_timeout are managed by Durable Objects; keep foreign_keys ON.
      return [];
    },

    transaction(fn) {
      return (...args) => {
        if (depth === 0 && hasTransactionSync) {
          return storage.transactionSync(() => {
            depth += 1;
            try {
              return fn(...args);
            } finally {
              depth -= 1;
            }
          });
        }
        const sp = `cf_sp_${depth}`;
        if (depth === 0) {
          sqlStorage.exec('BEGIN');
        } else {
          sqlStorage.exec(`SAVEPOINT ${sp}`);
        }
        depth += 1;
        try {
          const result = fn(...args);
          depth -= 1;
          sqlStorage.exec(depth === 0 ? 'COMMIT' : `RELEASE ${sp}`);
          return result;
        } catch (err) {
          depth -= 1;
          if (depth === 0) {
            sqlStorage.exec('ROLLBACK');
          } else {
            sqlStorage.exec(`ROLLBACK TO ${sp}`);
            sqlStorage.exec(`RELEASE ${sp}`);
          }
          throw err;
        }
      };
    },
  };

  return db;
}

/**
 * Applies embedded SQL migrations (`[{ name, sql }, ...]`) once each in order,
 * tracking applied names in `schema_migrations` (same schema as `src/db/index.js`).
 */
export function applyDoMigrations(db, migrations) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  const applied = new Set(db.prepare('SELECT name FROM schema_migrations').pluck().all());
  const ordered = [...migrations].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const m of ordered) {
    if (applied.has(m.name)) continue;
    db.transaction(() => {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(m.name);
    })();
  }
}
