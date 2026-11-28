import { DatabaseSync } from "node:sqlite";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  existsSync,
  chmodSync,
} from "node:fs";
import { dirname, join, basename } from "node:path";
import { randomUUID } from "node:crypto";
import { encode, decode } from "../src/state/serialization.js";
const empty = () => ({ version: 1, revision: 0, accounts: {}, reports: [] });
const sqliteFile = (file) => /\.(sqlite|db)$/i.test(file);

function readSqlite(database) {
  const rows = database.prepare("SELECT kind, id, value FROM records").all();
  const snapshot = empty();
  for (const row of rows) {
    if (row.kind === "account") snapshot.accounts[row.id] = decode(row.value);
    else snapshot[row.id] = decode(row.value);
  }
  return snapshot;
}
export function readWorkspaceSnapshot(file) {
  if (!sqliteFile(file)) return decode(readFileSync(file, "utf8"));
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    database.exec("BEGIN");
    const snapshot = readSqlite(database);
    database.exec("COMMIT");
    return snapshot;
  } finally {
    database.close();
  }
}

// Every record row, for comparing or seeding another copy of the database.
export function readSqliteRecords(file) {
  if (!existsSync(file)) return [];
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const table = database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='records'",
      )
      .get();
    return table
      ? database.prepare("SELECT kind, id, value FROM records").all()
      : [];
  } finally {
    database.close();
  }
}

// Replaces every record row with `rows`. When the file already held other
// data, a copy of it is kept beside it first and its path returned.
export function replaceSqliteRecords(file, rows, keepCopy = true) {
  mkdirSync(dirname(file), { recursive: true });
  const database = new DatabaseSync(file);
  try {
    database.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind, id));",
    );
    let copy = null;
    const count = database.prepare("SELECT COUNT(*) AS n FROM records").get().n;
    if (keepCopy && count > 0) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      copy = join(dirname(file), `synergy.before-supabase-${stamp}.sqlite`);
      database.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`);
    }
    const insert = database.prepare(
      "INSERT INTO records(kind,id,value) VALUES (?,?,?)",
    );
    database.exec("BEGIN IMMEDIATE");
    try {
      database.exec("DELETE FROM records");
      for (const row of rows) insert.run(row.kind, row.id, row.value);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    chmodSync(file, 0o600);
    return copy;
  } finally {
    database.close();
  }
}

// `replica` (server/supabase.js) receives every committed change, so a
// hosted database keeps the permanent copy of this file.
export function createStorage(file, { replica = null } = {}) {
  if (!sqliteFile(file) && replica)
    throw new Error("Supabase needs a .sqlite data file.");
  if (!sqliteFile(file))
    return {
      load: () => (existsSync(file) ? readWorkspaceSnapshot(file) : empty()),
      commit(snapshot) {
        const temporary = `${file}.${randomUUID()}.tmp`;
        try {
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(temporary, encode(snapshot), { mode: 0o600 });
          for (let attempt = 0; ; attempt++) {
            try {
              renameSync(temporary, file);
              break;
            } catch (error) {
              if (
                !["EPERM", "EBUSY", "EACCES"].includes(error.code) ||
                attempt >= 10
              )
                throw error;
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
            }
          }
        } catch (error) {
          try {
            unlinkSync(temporary);
          } catch {
            /* Preserve the original error. */
          }
          throw error;
        }
      },
      health() {
        if (existsSync(file)) readWorkspaceSnapshot(file);
      },
      // The JSON file has no shared revision to compare.
      revision: () => null,
      close() {},
    };
  mkdirSync(dirname(file), { recursive: true });
  const database = new DatabaseSync(file);
  database.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(kind, id));",
  );
  chmodSync(file, 0o600);
  const rows = () =>
    new Map(
      database
        .prepare("SELECT kind, id, value FROM records")
        .all()
        .map((row) => [`${row.kind}:${row.id}`, row.value]),
    );
  // What this process last read or wrote, so a commit writes only changes.
  let cached = rows();
  const upsert = database.prepare(
    "INSERT INTO records(kind,id,value) VALUES (?,?,?) ON CONFLICT(kind,id) DO UPDATE SET value=excluded.value",
  );
  const remove = database.prepare("DELETE FROM records WHERE kind=? AND id=?");
  const revision = database.prepare(
    "SELECT value FROM records WHERE kind='meta' AND id='revision'",
  );
  const storage = {
    load() {
      database.exec("BEGIN");
      try {
        const snapshot = readSqlite(database);
        cached = rows();
        database.exec("COMMIT");
        return snapshot;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    // The revision on disk, which another server sharing the file may have
    // moved on.
    revision: () => Number(revision.get()?.value || 0),
    commit(snapshot, expectedRevision = 0) {
      const next = new Map();
      for (const [id, value] of Object.entries(snapshot)) {
        if (id === "accounts")
          for (const [accountId, account] of Object.entries(value))
            next.set(`account:${accountId}`, encode(account));
        else next.set(`meta:${id}`, encode(value));
      }
      // Refuses the save before anything changes when the hosted copy can
      // no longer be kept in step.
      replica?.ready();
      const upserts = [];
      const removes = [];
      database.exec("BEGIN IMMEDIATE");
      try {
        if (Number(revision.get()?.value || 0) !== expectedRevision)
          throw new Error(
            "Another server changed this database. Run one Synergy server per database and restart to reload it.",
          );
        for (const [key, value] of next)
          if (cached.get(key) !== value) {
            const split = key.indexOf(":");
            const row = {
              kind: key.slice(0, split),
              id: key.slice(split + 1),
              value,
            };
            upsert.run(row.kind, row.id, row.value);
            upserts.push(row);
          }
        for (const key of cached.keys())
          if (!next.has(key)) {
            const split = key.indexOf(":");
            const row = { kind: key.slice(0, split), id: key.slice(split + 1) };
            remove.run(row.kind, row.id);
            removes.push(row);
          }
        database.exec("COMMIT");
        cached = next;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
      replica?.queue(upserts, removes);
    },
    health() {
      if (database.prepare("PRAGMA quick_check").get().quick_check !== "ok")
        throw new Error("Storage integrity check failed");
    },
    close: () => database.close(),
  };
  // Import the previous default once, leaving its original JSON file intact.
  const legacy = join(dirname(file), "synergy.json");
  if (
    cached.size === 0 &&
    basename(file) === "synergy.sqlite" &&
    existsSync(legacy)
  ) {
    try {
      const snapshot = readWorkspaceSnapshot(legacy);
      if (snapshot.version !== 1 || !snapshot.accounts)
        throw new Error("Invalid legacy workspace. Migration stopped.");
      storage.commit(snapshot, 0);
    } catch (error) {
      storage.close();
      throw error;
    }
  }
  return storage;
}
