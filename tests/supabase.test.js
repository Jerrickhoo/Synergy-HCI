// Supabase as the permanent copy of the workspace and uploads. Disposable
// directories and an in-memory stand-in for Supabase's REST and Storage APIs;
// nothing leaves the machine.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createApi } from "../server/api.js";
import { configuration } from "../server/config.js";
import { readWorkspaceSnapshot } from "../server/storage.js";
import {
  openSupabase,
  createSupabaseClient,
  createUploadStore,
} from "../server/supabase.js";

const URL_ = "https://synergy-test.supabase.co";
const KEY = "sb_secret_test-key";
const BUCKET = "synergy-uploads";

function fakeSupabase() {
  const rows = new Map();
  const objects = new Map();
  const fake = { rows, objects, calls: [], down: false, failCommits: 0 };
  fake.fetcher = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    const method = init.method || "GET";
    fake.calls.push({ method, pathname, headers: init.headers });
    if (fake.down) throw new TypeError("fetch failed");
    if (pathname === "/rest/v1/synergy_records") {
      if (searchParams.get("kind")) {
        const value = rows.get("meta:revision");
        return Response.json(value === undefined ? [] : [{ value }]);
      }
      const offset = Number(searchParams.get("offset"));
      const limit = Number(searchParams.get("limit"));
      const all = [...rows]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, value]) => {
          const split = key.indexOf(":");
          return { kind: key.slice(0, split), id: key.slice(split + 1), value };
        });
      return Response.json(all.slice(offset, offset + limit));
    }
    if (pathname === "/rest/v1/rpc/synergy_commit") {
      if (fake.failCommits > 0) {
        fake.failCommits -= 1;
        return Response.json({ message: "upstream timeout" }, { status: 503 });
      }
      const { expected, upserts, removes } = JSON.parse(init.body);
      if ((rows.get("meta:revision") ?? null) !== expected)
        return Response.json(
          { code: "P0001", message: "synergy_revision_conflict" },
          { status: 400 },
        );
      for (const row of upserts) rows.set(`${row.kind}:${row.id}`, row.value);
      for (const row of removes) rows.delete(`${row.kind}:${row.id}`);
      return new Response(null, { status: 204 });
    }
    if (pathname === `/storage/v1/bucket/${BUCKET}`)
      return Response.json({ id: BUCKET });
    const object = new RegExp(`^/storage/v1/object/${BUCKET}/(.+)$`).exec(
      pathname,
    );
    if (object) {
      const id = decodeURIComponent(object[1]);
      if (method === "POST") {
        objects.set(id, Buffer.from(init.body));
        return Response.json({ Key: `${BUCKET}/${id}` });
      }
      if (method === "DELETE") {
        objects.delete(id);
        return Response.json([]);
      }
      return objects.has(id)
        ? new Response(objects.get(id))
        : Response.json({ error: "not_found" }, { status: 400 });
    }
    return Response.json({ message: "Not found" }, { status: 404 });
  };
  return fake;
}

const env = (file, extra = {}) => ({
  SYNERGY_DEMO_MODE: "false",
  SYNERGY_DEV_ACCOUNTS: "false",
  SYNERGY_DATA_FILE: file,
  SUPABASE_URL: URL_,
  SUPABASE_SECRET_KEY: KEY,
  ...extra,
});

// Removed after every server has closed, since Windows keeps open database
// files locked.
const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "synergy-supabase-"));
  dirs.push(dir);
  return dir;
}

// An API on a loopback port, connected to `fake` (or to nothing).
async function serve(t, file, fake) {
  const config = configuration(
    fake
      ? env(file)
      : { ...env(file), SUPABASE_URL: "", SUPABASE_SECRET_KEY: "" },
  );
  const supabase = fake
    ? await openSupabase(config.supabase, file, { fetcher: fake.fetcher })
    : null;
  const handler = createApi({ config, supabase });
  const server = createServer((req, res) =>
    handler(req, res, () => {
      res.writeHead(404);
      res.end();
    }),
  );
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  let closed = null;
  const close = () =>
    (closed ||= new Promise((done) => {
      server.closeAllConnections();
      server.close(() => done(handler.close()));
    }));
  t.after(close);
  const base = `http://127.0.0.1:${server.address().port}/api/`;
  const post = async (path, body, token) => {
    const response = await fetch(base + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const health = async () => {
    const response = await fetch(base + "health");
    return { status: response.status, body: await response.json() };
  };
  const signup = (name) =>
    post("signup", {
      firstName: name,
      lastName: "Test",
      email: `${name.toLowerCase()}@example.com`,
      password: "private-password",
      role: "founder",
    });
  return { supabase, post, health, signup, close };
}

test("Supabase settings need the URL, a secret key and a SQLite file", () => {
  const file = join(tmpdir(), "synergy.sqlite");
  assert.equal(
    configuration(env(file, { SUPABASE_URL: "", SUPABASE_SECRET_KEY: "" }))
      .supabase,
    null,
  );
  assert.deepEqual(configuration(env(file)).supabase, {
    url: URL_,
    key: KEY,
    bucket: BUCKET,
  });
  assert.throws(
    () => configuration(env(file, { SUPABASE_SECRET_KEY: "" })),
    /both SUPABASE_URL and SUPABASE_SECRET_KEY/,
  );
  assert.throws(
    () => configuration(env(file, { SUPABASE_SECRET_KEY: "sb_publishable_x" })),
    /not the publishable key/,
  );
  assert.throws(
    () => configuration(env(file, { SUPABASE_URL: "http://example.com" })),
    /SUPABASE_URL/,
  );
  assert.throws(
    () => configuration(env(join(tmpdir(), "synergy.json"))),
    /\.sqlite file/,
  );
  assert.throws(
    () => createApi({ config: configuration(env(file)) }),
    /startApi/,
  );
});

test("secret keys go only in apikey; legacy JWT keys also in Authorization", async () => {
  const fake = fakeSupabase();
  await createSupabaseClient(
    { url: URL_, key: KEY, bucket: BUCKET },
    fake.fetcher,
  ).readRecords();
  await createSupabaseClient(
    { url: URL_, key: "eyJlegacy.service.role", bucket: BUCKET },
    fake.fetcher,
  ).readRecords();
  assert.deepEqual(fake.calls[0].headers, { apikey: KEY });
  assert.deepEqual(fake.calls[1].headers, {
    apikey: "eyJlegacy.service.role",
    Authorization: "Bearer eyJlegacy.service.role",
  });
});

test("a fresh server with an empty disk restores accounts from Supabase", async (t) => {
  const fake = fakeSupabase();
  const first = join(tempDir(), "synergy.sqlite");
  const a = await serve(t, first, fake);
  const created = await a.signup("Ada");
  assert.equal(created.status, 200);
  assert.equal(await a.close(), true, "every save reached Supabase");
  assert.ok([...fake.rows.keys()].some((key) => key.startsWith("account:")));

  // A redeploy: new disk, same Supabase project.
  const second = join(tempDir(), "synergy.sqlite");
  const b = await serve(t, second, fake);
  const login = await b.post("login", {
    email: "ada@example.com",
    password: "private-password",
  });
  assert.equal(login.status, 200);
  assert.ok(
    Object.values(readWorkspaceSnapshot(second).accounts).some(
      (account) => account.email === "ada@example.com",
    ),
  );
  const health = await b.health();
  assert.equal(health.status, 200);
  assert.equal(health.body.supabase.error, null);
});

test("the first connection seeds an empty project from the local data", async (t) => {
  const file = join(tempDir(), "synergy.sqlite");
  const local = await serve(t, file, null);
  assert.equal((await local.signup("Lin")).status, 200);
  await local.close();

  const fake = fakeSupabase();
  const connected = await serve(t, file, fake);
  assert.equal(
    fake.rows.get("meta:revision"),
    String(readWorkspaceSnapshot(file).revision),
  );
  assert.equal(
    (
      await connected.post("login", {
        email: "lin@example.com",
        password: "private-password",
      })
    ).status,
    200,
  );
});

test("different local data is replaced by Supabase's, keeping a copy", async (t) => {
  const fake = fakeSupabase();
  const dir = tempDir();
  const file = join(dir, "synergy.sqlite");
  const a = await serve(t, file, fake);
  await a.signup("Ada");
  await a.close();
  // This disk then gains an account Supabase never saw.
  const offline = await serve(t, file, null);
  await offline.signup("Ben");
  await offline.close();

  await serve(t, file, fake);
  const emails = Object.values(readWorkspaceSnapshot(file).accounts).map(
    (account) => account.email,
  );
  assert.ok(emails.includes("ada@example.com"));
  assert.ok(!emails.includes("ben@example.com"));
  assert.ok(
    readdirSync(dir).some((name) =>
      /^synergy\.before-supabase-.+\.sqlite$/.test(name),
    ),
  );
});

test("saves made while Supabase is unavailable are retried", async (t) => {
  const fake = fakeSupabase();
  const api = await serve(t, join(tempDir(), "synergy.sqlite"), fake);
  fake.failCommits = 1;
  assert.equal((await api.signup("Cy")).status, 200);
  assert.equal(await api.supabase.replica.flush(10000), true);
  assert.equal(api.supabase.replica.status().error, null);
  assert.ok(
    [...fake.rows.values()].some((value) => value.includes("cy@example.com")),
  );
});

test("another server writing to the project stops saves instead of losing them", async (t) => {
  const fake = fakeSupabase();
  const api = await serve(t, join(tempDir(), "synergy.sqlite"), fake);
  await api.signup("Dee");
  assert.equal(await api.supabase.replica.flush(), true);
  fake.rows.set("meta:revision", "999");

  assert.equal((await api.signup("Eve")).status, 200);
  assert.equal(await api.supabase.replica.flush(), false);
  const refused = await api.signup("Fay");
  assert.equal(refused.status, 500);
  const health = await api.health();
  assert.equal(health.status, 503);
  assert.equal(health.body.supabase.error, "conflict");
  assert.equal(fake.rows.get("meta:revision"), "999", "Supabase kept its data");
});

test("uploads are stored in the bucket and read back after the disk is lost", async (t) => {
  const fake = fakeSupabase();
  const client = createSupabaseClient(
    { url: URL_, key: KEY, bucket: BUCKET },
    fake.fetcher,
  );
  const dir = join(tempDir(), "uploads");
  const store = createUploadStore(dir, client);
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const bytes = Buffer.from("%PDF-1.7 evidence");
  await store.put({ id, type: "application/pdf" }, bytes);
  assert.deepEqual(fake.objects.get(id), bytes);

  rmSync(dir, { recursive: true });
  assert.deepEqual(await store.read(id), bytes);
  assert.ok(existsSync(join(dir, id)), "cached on this disk again");
  await assert.rejects(
    store.read("7c9e6679-7425-40de-944b-e07fc1f90ae7"),
    (error) => error.code === "ENOENT",
  );

  // A file Supabase couldn't take is not kept here either.
  fake.down = true;
  const failed = "16fd2706-8baf-433b-82eb-8c7fada847da";
  await assert.rejects(
    store.put({ id: failed, type: "text/plain" }, Buffer.from("x")),
  );
  assert.ok(!existsSync(join(dir, failed)));
});

test("startup explains a project that isn't set up", async (t) => {
  const file = join(tempDir(), "synergy.sqlite");
  const settings = { url: URL_, key: KEY, bucket: BUCKET };
  const missing = async () =>
    Response.json({ code: "PGRST205", message: "no table" }, { status: 404 });
  await assert.rejects(
    openSupabase(settings, file, { fetcher: missing }),
    /Run supabase\/schema\.sql/,
  );
  const refused = async () =>
    Response.json({ message: "Invalid API key" }, { status: 401 });
  await assert.rejects(
    openSupabase(settings, file, { fetcher: refused }),
    /refused SUPABASE_SECRET_KEY/,
  );
  const offline = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(
    openSupabase(settings, file, { fetcher: offline }),
    /Couldn't reach Supabase/,
  );
});
