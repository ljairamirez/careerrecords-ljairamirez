const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");
const root = path.join(__dirname, "..");
const clone = (value) => JSON.parse(JSON.stringify(value));
const fixture = process.env.SYNC_FIXTURE ? JSON.parse(fs.readFileSync(process.env.SYNC_FIXTURE, "utf8")) : { sessions: [], personalSessions: [], schedules: [] };
let record = { exists: true, state: clone(fixture), revision: "initial", updatedAt: fixture.localUpdatedAt };
let version = 1;
const storePath = require.resolve("../server/blob-storage");
require.cache[storePath] = { id: storePath, filename: storePath, loaded: true, exports: {
  STATE_PATH: "test-state",
  getPrivate: async () => ({ buffer: Buffer.from(JSON.stringify(record)), etag: String(version) }),
  putPrivate: async (key, body, type, options) => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (options.ifMatch !== String(version)) {
      const error = new Error("precondition failed");
      error.name = "BlobPreconditionFailedError";
      throw error;
    }
    record = JSON.parse(body);
    version++;
  }
} };
const handler = require("../api/salary-state");
const errors = [];
let holdResponse;
let responseHeld;
const held = new Promise((resolve) => { responseHeld = resolve; });
let releaseResponse;
const release = new Promise((resolve) => { releaseResponse = resolve; });

async function testBrowser(browser, viewport) {
  const context = await browser.newContext({ viewport, timezoneId: "Asia/Singapore" });
  const transport = { offline: false };
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname !== "sync-test.invalid") return route.abort();
    if (url.pathname === "/api/salary-state") {
      if (transport.offline) return route.abort("internetdisconnected");
      const res = {
        statusCode: 200, headers: {}, setHeader(key, value) { this.headers[key] = value; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = JSON.stringify(body); return this; },
        send(body) { this.body = body.toString(); return this; }
      };
      await handler({ method: request.method(), body: request.postDataJSON() }, res);
      if (holdResponse && request.method() === "POST") {
        holdResponse = false;
        responseHeld();
        await release;
      }
      return route.fulfill({ status: res.statusCode, headers: res.headers, body: res.body });
    }
    const relative = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
    const target = path.resolve(root, relative);
    if (!target.startsWith(root + path.sep) || !fs.existsSync(target)) return route.fulfill({ status: 404 });
    const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml" };
    return route.fulfill({ status: 200, contentType: types[path.extname(target)] || "application/octet-stream", body: fs.readFileSync(target) });
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => dialog.accept());
  await page.goto("https://sync-test.invalid/#sessions");
  await synced(page);
  return { context, page, transport };
}

async function synced(page) {
  try {
    await page.waitForFunction(() => cloudSync.ready && !cloudSync.loading && !cloudSync.saving && !cloudSync.dirty && !cloudSync.error, null, { timeout: 20000 });
  } catch (error) {
    console.error(await page.evaluate(() => ({ ready: cloudSync.ready, error: cloudSync.error, dirty: cloudSync.dirty, saving: cloudSync.saving, loading: cloudSync.loading, changes: diffState(cloudSync.baseState || {}, state).slice(0, 3) })));
    throw error;
  }
}

async function addLog(page, student) {
  await page.evaluate(() => { location.hash = "#sessions"; });
  await page.locator("#sessionStudent").fill(student);
  await page.locator("#sessionDate").fill("2026-12-15");
  await page.locator("#sessionStart").fill("18:00");
  await page.locator("#sessionEnd").fill("19:00");
  await page.locator("#sessionHours").fill("1");
  await page.locator("#sessionRate").fill("450");
  await page.locator("#sessionForm").evaluate((form) => form.requestSubmit());
  await page.waitForFunction((name) => state.sessions.some((row) => row.student === name), student);
}

async function run() {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const phone = await testBrowser(browser, { width: 390, height: 844 });
    const desktop = await testBrowser(browser, { width: 1365, height: 900 });
    await Promise.all([addLog(phone.page, "Sync, Phone"), addLog(desktop.page, "Sync, Desktop")]);
    await Promise.all([synced(phone.page), synced(desktop.page)]);
    await desktop.page.evaluate(() => refreshCloudState());
    await desktop.page.waitForFunction(() => state.sessions.some((row) => row.student === "Sync, Phone"));
    assert(record.state.sessions.some((row) => row.student === "Sync, Desktop"));

    phone.transport.offline = true;
    await phone.context.setOffline(true);
    await phone.page.evaluate(() => { location.hash = "#schedule"; });
    await phone.page.locator("#scheduleStudent").fill("Sync, One-time");
    await phone.page.locator("#scheduleFrequency").selectOption("One-time");
    await phone.page.locator("#scheduleOccurrenceDate").fill("2027-01-10");
    await phone.page.locator("#scheduleStart").selectOption("18:00");
    await phone.page.locator("#scheduleEnd").selectOption("19:00");
    await phone.page.locator("#scheduleForm").evaluate((form) => form.requestSubmit());
    await phone.page.waitForFunction(() => state.schedules.some((row) => row.student === "Sync, One-time"));
    const scheduleId = await phone.page.evaluate(() => state.schedules.find((row) => row.student === "Sync, One-time").id);
    await phone.page.reload();
    await phone.page.waitForFunction(() => state.schedules.some((row) => row.student === "Sync, One-time"));
    assert.equal(await phone.page.evaluate(() => state.schedules.find((row) => row.student === "Sync, One-time").occurrenceDate), "2027-01-10");
    await phone.page.evaluate(() => { clearTimeout(cloudSync.timer); clearTimeout(cloudSync.retryTimer); });
    phone.transport.offline = false;
    await phone.context.setOffline(false);
    await synced(phone.page);
    await desktop.page.evaluate(() => refreshCloudState());
    await desktop.page.waitForFunction(() => state.schedules.some((row) => row.student === "Sync, One-time"));

    await phone.page.evaluate((id) => editSchedule(id), scheduleId);
    await phone.page.locator("#scheduleOccurrenceDate").fill("2027-01-12");
    await phone.page.locator("#scheduleStart").selectOption("18:30");
    await phone.page.locator("#scheduleEnd").selectOption("19:30");
    await phone.page.locator("#scheduleForm").evaluate((form) => form.requestSubmit());
    await synced(phone.page);
    await desktop.page.evaluate(() => refreshCloudState());
    await desktop.page.waitForFunction((id) => state.schedules.find((row) => row.id === id).occurrenceDate === "2027-01-12", scheduleId);
    assert.equal(record.state.schedules.find((row) => row.id === scheduleId).start, "18:30");

    await desktop.page.evaluate((id) => { state.schedules = state.schedules.filter((row) => row.id !== id); state.deletedScheduleIds.push(id); saveState(); }, scheduleId);
    await synced(desktop.page);
    await addLog(phone.page, "Sync, After Delete");
    await synced(phone.page);
    assert(!record.state.schedules.some((row) => row.id === scheduleId));

    holdResponse = true;
    await addLog(phone.page, "Sync, Delayed");
    await held;
    await phone.page.evaluate(() => { state.sessions.find((row) => row.student === "Sync, Delayed").notes = "edited while saving"; saveState(); });
    releaseResponse();
    await synced(phone.page);
    assert.equal(record.state.sessions.find((row) => row.student === "Sync, Delayed").notes, "edited while saving");

    await desktop.page.evaluate(() => refreshCloudState());
    await phone.page.evaluate(() => refreshCloudState());
    phone.transport.offline = true;
    await phone.context.setOffline(true);
    await phone.page.evaluate(() => { state.sessions.find((row) => row.student === "Sync, Phone").rate = 475; saveState(); });
    await desktop.page.evaluate(() => { state.sessions.find((row) => row.student === "Sync, Phone").rate = 500; saveState(); });
    await synced(desktop.page);
    phone.transport.offline = false;
    await phone.context.setOffline(false);
    await phone.page.waitForFunction(() => Boolean(cloudSync.conflictState));
    assert.equal(record.state.sessions.find((row) => row.student === "Sync, Phone").rate, 500);
    assert.equal(await phone.page.evaluate(() => state.sessions.find((row) => row.student === "Sync, Phone").rate), 475);
    await phone.page.evaluate(() => syncCloudNow());
    await synced(phone.page);
    assert.equal(record.state.sessions.find((row) => row.student === "Sync, Phone").rate, 475);
    await desktop.page.evaluate(() => refreshCloudState());
    await desktop.page.waitForFunction(() => state.sessions.find((row) => row.student === "Sync, Phone").rate === 475);
    assert.deepEqual(errors, []);
    fs.mkdirSync(path.join(__dirname, ".sync-artifacts"), { recursive: true });
    await phone.page.evaluate(() => { location.hash = "#sessions"; scrollTo(0, 0); });
    await phone.page.screenshot({ path: path.join(__dirname, ".sync-artifacts/phone.png") });
    await desktop.page.screenshot({ path: path.join(__dirname, ".sync-artifacts/desktop.png") });
    console.log(JSON.stringify({ passed: ["simultaneous phone and Chrome logs", "one-time schedule survives offline reload", "automatic reconnect sync", "phone schedule date/time edit reaches Chrome", "deleted schedule stays deleted", "edit during save retained", "same-field conflict preserves both copies", "explicit conflict resolution"], browserErrors: errors, testWrites: version - 1, productionWrites: 0 }));
  } finally { await browser.close(); }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
