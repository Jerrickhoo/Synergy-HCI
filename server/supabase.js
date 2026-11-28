// Supabase (Free plan) as the permanent home of Synergy's data and uploads.
//
// The server keeps working from its local SQLite file, which stays fast and
// synchronous. Supabase holds the permanent copy:
//   - At startup the local file is rebuilt from Supabase (or, the first time,
//     Supabase is seeded from the local file).
//   - Every save is pushed to Supabase a moment later, in order, as one
//     atomic batch (supabase/schema.sql, synergy_commit).
//   - Uploaded files are stored in a private Storage bucket before the upload
//     is confirmed, and fetched back when this server's disk no longer has
//     them.
// This lets a host without a lasting disk (Render's free plan) restart or
// redeploy without losing accounts or evidence. Plain HTTPS; no SDK.
import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { logEvent, logFailure } from "./operations.js";
import { readSqliteRecords, replaceSqliteRecords } from "./storage.js";
import { decode } from "../src/state/serialization.js";

const pageSize = 500;

class SupabaseError extends Error {
  constructor(message, { status = null, code = "unavailable" } = {}) {
    super(message);
    this.name = "SupabaseError";
    this.status = status;
    this.code = code;
  }
}

export function createSupabaseClient({ url, key, bucket }, fetcher = fetch) {
  // New secret keys (sb_secret_...) are not JWTs and go only in `apikey`;
  // legacy service_role keys are JWTs and also go in Authorization.
  const auth = {
    apikey: key,
    ...(key.startsWith("eyJ") ? { Authorization: `Bearer ${key}` } : {}),
  };
  async function request(path, { method = "GET", body, headers } = {}) {
    try {
      return await fetcher(`${url}${path}`, {
        method,
        headers: { ...auth, ...headers },
        body,
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new SupabaseError("Couldn't reach Supabase.", {
        code: "unreachable",
      });
    }
  }
  async function failure(response, what) {
    const detail = await response.json().catch(() => null);
    const text = `${detail?.message || ""} ${detail?.error || ""}`;
    const conflict = text.includes("synergy_revision_conflict");
    return new SupabaseError(`${what} (HTTP ${response.status}).`, {
      status: response.status,
      code: conflict
        ? "revision_conflict"
        : response.status === 401 || response.status === 403
          ? "unauthorized"
          : response.status === 404 || detail?.code === "PGRST205"
            ? "missing_schema"
            : `http_${response.status}`,
    });
  }
  const object = (id) =>
    `/storage/v1/object/${encodeURIComponent(bucket)}/${encodeURIComponent(id)}`;
  return {
    async readRecords() {
      const rows = [];
      for (let offset = 0; ; offset += pageSize) {
        const response = await request(
          `/rest/v1/synergy_records?select=kind,id,value&order=kind.asc,id.asc&limit=${pageSize}&offset=${offset}`,
        );
        if (!response.ok)
          throw await failure(response, "Supabase didn't return the records");
        const page = await response.json();
        rows.push(...page);
        if (page.length < pageSize) return rows;
      }
    },
    async revision() {
      const response = await request(
        "/rest/v1/synergy_records?select=value&kind=eq.meta&id=eq.revision",
      );
      if (!response.ok)
        throw await failure(response, "Supabase didn't return the revision");
      return (await response.json())[0]?.value ?? null;
    },
    async commit(expected, upserts, removes) {
      const response = await request("/rest/v1/rpc/synergy_commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expected, upserts, removes }),
      });
      if (!response.ok)
        throw await failure(response, "Supabase didn't save the changes");
    },
    async checkBucket() {
      const response = await request(
        `/storage/v1/bucket/${encodeURIComponent(bucket)}`,
      );
      if (!response.ok) {
        const error = await failure(response, "Supabase Storage bucket check");
        if (response.status === 400 || response.status === 404)
          error.code = "missing_bucket";
        throw error;
      }
    },
    async putObject(id, bytes, type) {
      const response = await request(object(id), {
        method: "POST",
        headers: { "Content-Type": type, "x-upsert": "true" },
        body: bytes,
      });
      if (!response.ok)
        throw await failure(response, "Supabase didn't store the file");
    },
    // The bytes, or null when the bucket has no such file.
    async getObject(id) {
      const response = await request(object(id));
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      // Storage answers a missing object with 400 or 404.
      if (response.status === 400 || response.status === 404) return null;
      throw await failure(response, "Supabase didn't return the file");
    },
    async removeObject(id) {
      const response = await request(object(id), { method: "DELETE" });
      if (!response.ok && response.status !== 400 && response.status !== 404)
        throw await failure(response, "Supabase didn't remove the file");
    },
  };
}

// Pushes committed changes to Supabase in commit order. Changes made while a
// batch is on its way are merged by record, so each push carries only the
// latest value of every record it touches.
export function createReplica(client, baseline, { delay = 150 } = {}) {
  const pending = new Map(); // "kind:id" -> value, or null for a removal
  let expected = baseline;
  let timer = null;
  let running = false;
  let inFlight = 0;
  let retryMs = 0;
  let conflict = false;
  let lastError = null;
  // In step with Supabase as of startup, which just read or seeded it.
  let lastSyncAt = Date.now();
  const waiters = [];
  const idle = () => !pending.size && !running && !timer;
  const settle = () => {
    if (idle() || conflict) for (const done of waiters.splice(0)) done(idle());
  };
  const schedule = (ms) => {
    if (timer || running) return;
    timer = setTimeout(run, ms);
    timer.unref?.();
  };
  async function run() {
    timer = null;
    if (!pending.size || conflict) return settle();
    running = true;
    const batch = new Map(pending);
    pending.clear();
    inFlight = batch.size;
    const upserts = [];
    const removes = [];
    for (const [key, value] of batch) {
      const split = key.indexOf(":");
      const row = { kind: key.slice(0, split), id: key.slice(split + 1) };
      if (value === null) removes.push(row);
      else upserts.push({ ...row, value });
    }
    const next = batch.get("meta:revision") ?? expected;
    try {
      await client.commit(expected, upserts, removes);
      expected = next;
      lastSyncAt = Date.now();
      lastError = null;
      retryMs = 0;
    } catch (error) {
      // Newer changes to the same record win over the failed batch.
      for (const [key, value] of batch)
        if (!pending.has(key)) pending.set(key, value);
      let applied = false;
      if (error.code === "revision_conflict") {
        // A batch whose reply was lost may have been saved after all.
        try {
          applied = (await client.revision()) === next;
        } catch {
          /* Treat it as a conflict below. */
        }
        if (applied) expected = next;
        else {
          conflict = true;
          logFailure("supabase_revision_conflict", error);
        }
      }
      if (!applied) {
        lastError = error;
        if (!conflict) {
          retryMs = Math.min(retryMs ? retryMs * 2 : 1000, 30000);
          logFailure("supabase_sync_failed", error);
        }
      }
    }
    running = false;
    inFlight = 0;
    if (pending.size && !conflict) schedule(lastError ? retryMs : delay);
    settle();
  }
  return {
    ready() {
      if (conflict)
        throw new Error(
          "Another server saved to this Supabase project. Run one Synergy server per project and restart this one to reload its data.",
        );
    },
    queue(upserts, removes) {
      if (!upserts.length && !removes.length) return;
      for (const row of upserts)
        pending.set(`${row.kind}:${row.id}`, row.value);
      for (const row of removes) pending.set(`${row.kind}:${row.id}`, null);
      schedule(delay);
    },
    // Resolves true once every change is in Supabase, or false on timeout or
    // conflict.
    flush(timeout = 20000) {
      if (idle() || conflict) return Promise.resolve(idle());
      if (timer && !lastError) {
        clearTimeout(timer);
        timer = null;
        run();
      }
      return new Promise((resolve) => {
        const timeoutTimer = setTimeout(() => {
          const index = waiters.indexOf(finish);
          if (index >= 0) waiters.splice(index, 1);
          resolve(false);
        }, timeout);
        function finish(result) {
          clearTimeout(timeoutTimer);
          resolve(result);
        }
        waiters.push(finish);
      });
    },
    status: () => ({
      pending: pending.size + inFlight,
      lastSyncAt: lastSyncAt ? new Date(lastSyncAt).toISOString() : null,
      error: conflict ? "conflict" : lastError ? lastError.code : null,
    }),
  };
}

// Local copies of uploads, backed by the Storage bucket when `client` is set.
export function createUploadStore(directory, client = null) {
  const path = (id) => join(directory, id);
  return {
    // Saves the bytes here and, with Supabase, in the bucket before
    // returning, so a confirmed upload survives a restart.
    async put(metadata, bytes) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(path(metadata.id), bytes, { flag: "wx", mode: 0o600 });
      if (!client) return;
      try {
        await client.putObject(metadata.id, bytes, metadata.type);
      } catch (error) {
        try {
          unlinkSync(path(metadata.id));
        } catch {
          /* Preserve the original error. */
        }
        throw error;
      }
    },
    // The bytes, or an error with code ENOENT when the file exists nowhere.
    async read(id) {
      try {
        return readFileSync(path(id));
      } catch (error) {
        if (error.code !== "ENOENT" || !client) throw error;
      }
      const bytes = await client.getObject(id);
      if (!bytes)
        throw Object.assign(new Error("Upload not found."), { code: "ENOENT" });
      try {
        mkdirSync(directory, { recursive: true });
        writeFileSync(path(id), bytes, { flag: "wx", mode: 0o600 });
      } catch {
        /* The local copy is only a cache. */
      }
      return bytes;
    },
    // Best effort: an upload that was never attached to anything.
    discard(id) {
      try {
        unlinkSync(path(id));
      } catch {
        /* Already gone. */
      }
      client
        ?.removeObject(id)
        .catch((error) => logFailure("supabase_discard_failed", error));
    },
  };
}

const startupMessages = {
  unreachable:
    "Couldn't reach Supabase. Check SUPABASE_URL, and if the free project is paused, restore it from the Supabase dashboard.",
  unauthorized:
    "Supabase refused SUPABASE_SECRET_KEY. Use the project's secret key (sb_secret_...) or legacy service_role key.",
  missing_schema:
    "Supabase has no synergy_records table yet. Run supabase/schema.sql in the project's SQL Editor.",
  missing_bucket:
    "Supabase Storage has no synergy-uploads bucket yet. Run supabase/schema.sql in the project's SQL Editor.",
};

const revisionOf = (rows) =>
  rows.find((row) => row.kind === "meta" && row.id === "revision")?.value ??
  null;
const sameRows = (a, b) => {
  if (a.length !== b.length) return false;
  const values = new Map(a.map((row) => [`${row.kind}:${row.id}`, row.value]));
  return b.every((row) => values.get(`${row.kind}:${row.id}`) === row.value);
};

// Connects before the workspace opens: brings the local file in line with
// Supabase and returns what createApi needs to keep them in step.
export async function openSupabase(settings, file, { fetcher } = {}) {
  const client = createSupabaseClient(settings, fetcher);
  let remote;
  try {
    await client.checkBucket();
    remote = await client.readRecords();
  } catch (error) {
    throw new Error(startupMessages[error.code] || error.message, {
      cause: error,
    });
  }
  const local = readSqliteRecords(file);
  let baseline;
  if (!remote.length) {
    // A new project: seed it from this server's data, if it has any.
    if (local.length) {
      await client.commit(null, local, []);
      logEvent("supabase_seeded", { records: local.length });
    }
    baseline = revisionOf(local);
  } else {
    if (!sameRows(local, remote)) {
      const copy = replaceSqliteRecords(file, remote);
      if (copy) logEvent("supabase_replaced_local_data", { keptCopy: true });
    }
    baseline = revisionOf(remote);
    logEvent("supabase_restored", {
      records: remote.length,
      revision: baseline === null ? 0 : decode(baseline),
    });
  }
  const replica = createReplica(client, baseline);
  return { client, replica };
}
