const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { diffState, applyChanges, validateChanges, resolveWithLocal, legacyUpgradeChanges } = require("../sync-state");

const initial = () => ({
  sessions: [{ id: "a", rate: 400, notes: "original" }],
  schedules: [{ id: "s", start: "18:00", end: "19:00", occurrenceDate: "2026-12-15" }],
  personalSessions: [], settings: { students: ["Existing"] }, deletedScheduleIds: []
});

test("a stale Chrome save cannot erase a phone log or schedule", () => {
  const base = initial();
  const phone = structuredClone(base);
  phone.sessions.push({ id: "phone-log", rate: 450 });
  phone.schedules.push({ id: "phone-schedule", occurrenceDate: "2027-01-10" });
  const desktop = structuredClone(base);
  desktop.sessions[0].notes = "Chrome edit";
  const remote = applyChanges(base, diffState(base, phone)).state;
  const result = applyChanges(remote, diffState(base, desktop));
  assert.equal(result.conflicts.length, 0);
  assert.equal(result.state.sessions.length, 2);
  assert.equal(result.state.schedules.length, 2);
  assert.equal(result.state.sessions[0].notes, "Chrome edit");
});

test("different fields on the same log merge without reverting a rate edit", () => {
  const base = initial();
  const phone = structuredClone(base);
  phone.sessions[0].rate = 450;
  const desktop = structuredClone(base);
  desktop.sessions[0].notes = "updated note";
  const remote = applyChanges(base, diffState(base, phone)).state;
  const result = applyChanges(remote, diffState(base, desktop));
  assert.equal(result.conflicts.length, 0);
  assert.deepEqual(result.state.sessions[0], { id: "a", rate: 450, notes: "updated note" });
});

test("repeated saves are idempotent and deleted schedules stay deleted", () => {
  const base = initial();
  const phone = structuredClone(base);
  phone.schedules = [];
  phone.deletedScheduleIds.push("s");
  const changes = diffState(base, phone);
  const saved = applyChanges(base, changes).state;
  assert.deepEqual(applyChanges(saved, changes).state, saved);
  const staleDesktop = structuredClone(base);
  staleDesktop.sessions[0].notes = "desktop";
  assert.deepEqual(applyChanges(saved, diffState(base, staleDesktop)).state.schedules, []);
  const editedDeleted = structuredClone(base);
  editedDeleted.schedules[0].start = "19:00";
  assert.equal(applyChanges(saved, diffState(base, editedDeleted)).conflicts.length, 1);
});

test("same-field conflicts never silently overwrite the other device", () => {
  const base = initial();
  const phone = structuredClone(base);
  const desktop = structuredClone(base);
  phone.sessions[0].rate = 450;
  desktop.sessions[0].rate = 500;
  const saved = applyChanges(base, diffState(base, phone)).state;
  const result = applyChanges(saved, diffState(base, desktop));
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.state.sessions[0].rate, 450);
  assert.equal(desktop.sessions[0].rate, 500);
  assert.equal(applyChanges(saved, diffState(base, desktop), true).state.sessions[0].rate, 500);
});

test("concurrent student additions and nested bill edits merge independently", () => {
  const base = { ...initial(), management: { bills: [{ id: "bill", rent: 8000, aircon: { current: 100 } }] } };
  const phone = structuredClone(base);
  const desktop = structuredClone(base);
  phone.settings.students.push("Phone student");
  phone.management.bills[0].aircon.current = 120;
  desktop.settings.students.push("Desktop student");
  desktop.management.bills[0].rent = 8500;
  const saved = applyChanges(base, diffState(base, phone)).state;
  const result = applyChanges(saved, diffState(base, desktop));
  assert.equal(result.conflicts.length, 0);
  assert.deepEqual(result.state.settings.students, ["Existing", "Phone student", "Desktop student"]);
  assert.deepEqual(result.state.management.bills[0], { id: "bill", rent: 8500, aircon: { current: 120 } });
});

test("unsafe paths and whole-state replacements are rejected", () => {
  for (const key of ["__proto__", "constructor", "prototype"]) {
    assert.equal(validateChanges([{ path: [key, "polluted"], hasBefore: false, hasAfter: true, after: true }]), false);
  }
  assert.equal(validateChanges([{ path: [], hasBefore: true, hasAfter: true }]), false);
});

test("optional undefined fields do not cause endless migration uploads", () => {
  assert.deepEqual(diffState({ sessions: [{ id: "a" }] }, { sessions: [{ id: "a", optional: undefined }] }), []);
});

test("the first upgrade cannot treat missing remote logs as intentional deletions", () => {
  const remote = initial();
  remote.sessions.push({ id: "new-from-phone", rate: 450 });
  const oldBrowser = initial();
  oldBrowser.sessions.push({ id: "unsent-local", rate: 400 });
  const result = applyChanges(remote, legacyUpgradeChanges(remote, oldBrowser));
  assert.equal(result.conflicts.length, 0);
  assert(result.state.sessions.some((row) => row.id === "new-from-phone"));
  assert(result.state.sessions.some((row) => row.id === "unsent-local"));
});

test("only explicit conflict resolution restores an edited record deleted elsewhere", () => {
  const base = initial();
  const local = initial();
  local.schedules[0].start = "18:30";
  const remote = initial();
  remote.schedules = [];
  remote.deletedScheduleIds = ["s"];
  const changes = diffState(base, local);
  assert.equal(applyChanges(remote, changes).unresolved.length, 1);
  const resolved = resolveWithLocal(remote, changes, local);
  assert.equal(resolved.unresolved.length, 0);
  assert.equal(resolved.state.schedules[0].start, "18:30");
  assert.deepEqual(resolved.state.deletedScheduleIds, []);
  assert.equal(applyChanges(remote, diffState(remote, resolved.state)).conflicts.length, 0);
});

test("simultaneous backend writes use conditional storage and retry the loser", async () => {
  let record = { state: initial(), updatedAt: "2026-12-01T00:00:00Z" };
  let version = 1;
  let firstReads = 0;
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  let retries = 0;
  const store = {
    STATE_PATH: "state",
    getPrivate: async () => {
      const snapshot = { buffer: Buffer.from(JSON.stringify(record)), etag: String(version) };
      if (++firstReads <= 2) { if (firstReads === 2) release(); await barrier; }
      return snapshot;
    },
    putPrivate: async (key, value, type, options) => {
      if (options.ifMatch !== String(version)) {
        retries++;
        const error = new Error("precondition failed");
        error.name = "BlobPreconditionFailedError";
        throw error;
      }
      record = JSON.parse(value);
      version++;
    }
  };
  const scope = { module: { exports: {} }, require: (name) => name.startsWith("node:") ? require(name) : name.includes("sync-state") ? require("../sync-state") : store };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../api/salary-state.js"), "utf8"), scope);
  const phone = initial();
  phone.sessions.push({ id: "phone", rate: 450 });
  const desktop = initial();
  desktop.schedules.push({ id: "desktop", start: "20:00" });
  const responses = [phone, desktop].map(() => ({ setHeader() {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } }));
  await Promise.all([phone, desktop].map((state, i) => scope.module.exports({ method: "POST", body: { protocol: 2, changes: diffState(initial(), state) } }, responses[i])));
  assert.deepEqual(responses.map((r) => r.code), [200, 200]);
  assert.equal(retries, 1);
  assert.equal(record.state.sessions.length, 2);
  assert.equal(record.state.schedules.length, 2);
});
