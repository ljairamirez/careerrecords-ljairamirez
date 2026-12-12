const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(root, "script.js"), "utf8").replace(/\r\n/g, "\n");

function clientScope(names, values = {}) {
  const scope = vm.createContext(values);
  for (const name of names) {
    const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
    assert(start >= 0, name);
    const rest = source.slice(start);
    const next = rest.slice(1).search(/\n(?:async )?function /);
    vm.runInContext(next < 0 ? rest : rest.slice(0, next + 1), scope);
  }
  return scope;
}

function apiHandler(saved, writes) {
  const scope = {
    module: { exports: {} }, Buffer,
    require: () => ({
      STATE_PATH: "salary-sheet/state.json",
      getPrivate: async () => saved && { buffer: Buffer.from(JSON.stringify(saved)) },
      putPrivate: async (key, value) => writes.push(JSON.parse(value))
    })
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, "api/salary-state.js"), "utf8"), scope);
  return scope.module.exports;
}

function response() {
  return {
    statusCode: 200, setHeader() {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; }
  };
}

test("Personal navigation no longer has a password gate", () => {
  assert.doesNotMatch(source, /PERSONAL_ACCESS_HASH|PERSONAL_ACCESS_STORAGE_KEY|requestPersonalAccess|lockPersonalAccess/);
  assert.match(source, /personal-sessions/);
});

test("sync freshness follows the edit date, not the upload date", () => {
  const scope = clientScope([
    "stateUpdatedAtValue", "remotePayloadUpdatedAtValue", "localStateShouldWinCloud", "cloudPayloadIsNewerThanLocal"
  ]);
  const local = { localUpdatedAt: "2026-12-10T12:00:00Z" };
  const oldReupload = { updatedAt: "2026-12-13T00:00:00Z", state: { localUpdatedAt: "2026-11-12T12:00:00Z" } };
  assert.equal(scope.localStateShouldWinCloud(local, oldReupload), true);
  assert.equal(scope.cloudPayloadIsNewerThanLocal(oldReupload, local), false);
  assert.equal(scope.remotePayloadUpdatedAtValue({ updatedAt: "2026-12-01T00:00:00Z", state: {} }), Date.parse("2026-12-01T00:00:00Z"));
});

test("startup preserves edits made while the cloud read is in flight", async () => {
  let saved;
  const scope = clientScope(["initializeCloudSync"], {
    state: { sessions: ["local"] }, hadLocalStateAtStartup: false,
    cloudSync: { revision: 0 }, CLOUD_STATE_ENDPOINT: "/api/salary-state", STORAGE_KEY: "state",
    shouldUseCloudSync: () => true, setupCloudSaveLifecycle() {}, renderCloudStatus() {},
    consumePendingStateMigration: () => false, migrateState: (value) => value,
    localStateShouldWinCloud: () => false, hydrateControls() {}, render() {},
    migrateLegacyRecordAttachments() {}, syncPendingRecordAttachments: async () => 0,
    removeLapsedOneTimeSchedules: () => false, startCloudRefresh() {},
    localStorage: { setItem: (key, value) => { saved = JSON.parse(value); } },
    window: { setTimeout() {} }, console: { warn() {} },
    fetch: async (url, options) => {
      assert.equal(options.cache, "no-store");
      scope.state = { sessions: ["local", "new edit"] };
      scope.cloudSync.revision++;
      return { ok: true, json: async () => ({ state: { sessions: ["cloud"] }, updatedAt: "2026-12-12T00:00:00Z" }) };
    }
  });
  await scope.initializeCloudSync();
  assert.deepEqual(saved.sessions, ["local", "new edit"]);
  assert.equal(scope.cloudSync.dirty, true);
});

test("cloud saves include every collection and retain data on conflict", async () => {
  let posted;
  const state = {
    localUpdatedAt: "2026-12-10T12:00:00Z", sessions: [{ id: "one" }], personalSessions: [{ id: "two" }],
    schedules: [{ id: "three" }], rates: [{ id: "four" }], claimHistory: [{ amount: 450 }],
    management: { bills: [{ month: "2026-12" }], salaries: [], allocations: [] },
    records: [{ attachmentId: "file" }], cvSections: [{ id: "cv" }], deletedScheduleIds: ["deleted"]
  };
  const scope = clientScope(["cloudResponseError", "syncCloudSave"], {
    state, cloudSync: { enabled: true, revision: 1, dirty: true },
    CLOUD_STATE_ENDPOINT: "/api/salary-state", structuredClone,
    renderCloudStatus() {}, console: { warn() {} }, window: { setTimeout() {} },
    fetch: async (url, options) => {
      posted = JSON.parse(options.body).state;
      return { ok: false, status: 409, json: async () => ({ error: "Newer cloud records exist." }) };
    }
  });
  await scope.syncCloudSave();
  assert.deepEqual(posted, state);
  assert.equal(scope.state, state);
  assert.equal(scope.cloudSync.dirty, true);
  assert.equal(scope.cloudSync.error, "Newer cloud records exist.");
});

test("manual sync retries attachments before saving and reports missing local files", async () => {
  const calls = [];
  const scope = clientScope(["syncCloudNow"], {
    cloudSync: { enabled: true }, renderCloudStatus() {},
    migrateLegacyRecordAttachments: async () => calls.push("embedded"),
    syncPendingRecordAttachments: async () => { calls.push("files"); return 1; },
    syncCloudSave: async () => calls.push("state")
  });
  await scope.syncCloudNow();
  assert.deepEqual(calls, ["embedded", "files", "state"]);
  assert.match(scope.cloudSync.error, /1 attachment/);
});

test("attachment retry uploads pending files without replacing hosted links", async () => {
  const uploaded = [];
  const scope = clientScope(["syncPendingRecordAttachments"], {
    cloudSync: { enabled: true }, CLOUD_FILE_ENDPOINT: "/api/record-file", File,
    state: { records: [
      { attachmentId: "hosted", attachmentUrl: "/api/record-file?id=hosted" },
      { attachmentId: "pending", fileName: "saved.pdf" }, { attachmentId: "missing" }
    ] },
    loadAttachmentBlob: async (id) => id === "pending" ? new Blob(["file"]) : null,
    uploadRecordAttachment: async (id) => { uploaded.push(id); return `/api/record-file?id=${id}`; },
    saveState() {}, syncCloudSave: async () => {}, console: { warn() {} }
  });
  assert.equal(await scope.syncPendingRecordAttachments(), 1);
  assert.deepEqual(uploaded, ["pending"]);
  assert.equal(scope.state.records[1].attachmentUrl, "/api/record-file?id=pending");
});

test("API rejects stale or undated uploads without overwriting newer records", async () => {
  for (const localUpdatedAt of ["2026-11-12T12:00:00Z", undefined, "invalid"]) {
    const writes = [];
    const handler = apiHandler({ state: { localUpdatedAt: "2026-12-10T12:00:00Z" } }, writes);
    const res = response();
    await handler({ method: "POST", body: { state: { localUpdatedAt, sessions: [] } } }, res);
    assert.equal(res.statusCode, 409);
    assert.equal(writes.length, 0);
  }
});

test("API accepts and preserves the complete latest browser snapshot", async () => {
  const writes = [];
  const handler = apiHandler({ state: { localUpdatedAt: "2026-12-01T12:00:00Z" } }, writes);
  const state = { localUpdatedAt: "2026-12-10T12:00:00Z", sessions: [{ id: "one" }], personalSessions: [], management: { bills: [] }, records: [], schedules: [] };
  const res = response();
  await handler({ method: "POST", body: { state } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(writes[0].state, state);
});

test("API does not overwrite state if its latest cloud read fails", async () => {
  const scope = { module: { exports: {} }, require: () => ({ getPrivate: async () => { throw new Error("storage offline"); } }) };
  vm.runInNewContext(fs.readFileSync(path.join(root, "api/salary-state.js"), "utf8"), scope);
  const res = response();
  await scope.module.exports({ method: "POST", body: { state: {} } }, res);
  assert.equal(res.statusCode, 500);
});

test("private reads bypass stale blob caches and preserve content type", async () => {
  let options;
  const scope = {
    module: { exports: {} }, process: { env: { BLOB_READ_WRITE_TOKEN: "test-only" } }, Buffer, Response,
    sdk: { get: async (key, supplied) => {
      options = supplied;
      return { statusCode: 200, stream: new Response("latest").body, blob: { contentType: "application/pdf" } };
    } }
  };
  const code = fs.readFileSync(path.join(root, "server/blob-storage.js"), "utf8")
    .replace('return import("@vercel/blob");', "return sdk;");
  vm.runInNewContext(code, scope);
  const result = await scope.module.exports.getPrivate("salary-sheet/state.json");
  assert.equal(options.access, "private");
  assert.equal(options.useCache, false);
  assert.equal(result.buffer.toString(), "latest");
  assert.equal(result.contentType, "application/pdf");
});
