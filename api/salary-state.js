const { STATE_PATH, getPrivate, putPrivate } = require("../server/blob-storage");
const { applyChanges, validateChanges } = require("../sync-state");
const { randomUUID } = require("node:crypto");

module.exports = async function handler(request, response) {
  response.setHeader("Content-Type", "application/json");
  response.setHeader("Cache-Control", "no-store");

  try {
    if (request.method === "GET") {
      const saved = await getPrivate(STATE_PATH);
      if (!saved) return response.status(200).json({ exists: false });
      return response.status(200).send(saved.buffer);
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "GET, POST");
      return response.status(405).json({ error: "Method not allowed." });
    }
    const body = typeof request.body === "string" ? JSON.parse(request.body) : request.body || {};
    if (body.protocol !== 2) {
      return response.status(409).json({ code: "UPGRADE_REQUIRED", error: "Refresh this page to update syncing. Your browser copy is still saved." });
    }
    if (!validateChanges(body.changes)) return response.status(400).json({ error: "Invalid sync changes." });

    // A simultaneous phone/desktop save must re-read and merge, never blindly overwrite.
    for (let attempt = 0; attempt < 5; attempt++) {
      const saved = await getPrivate(STATE_PATH, { forUpdate: true });
      const previous = saved ? JSON.parse(saved.buffer.toString("utf8")) : { state: {} };
      const merged = applyChanges(previous.state, body.changes);
      if (merged.conflicts.length) {
        return response.status(409).json({
          code: "SYNC_CONFLICT", error: "Another device changed the same field. Both copies are kept; choose which edit to use in Sync Now.",
          conflicts: merged.conflicts, state: previous.state, updatedAt: previous.updatedAt
        });
      }
      if (!body.changes.length) return response.status(200).json(previous);
      if (saved && !saved.etag) throw new Error("Storage version unavailable; changes remain saved on this device.");
      const record = { exists: true, revision: randomUUID(), updatedAt: new Date().toISOString(), state: merged.state };
      record.state.localUpdatedAt = record.updatedAt;
      try {
        await putPrivate(STATE_PATH, JSON.stringify(record), "application/json", saved
          ? { ifMatch: saved.etag }
          : { allowOverwrite: false });
        return response.status(200).json(record);
      } catch (error) {
        if (!/precondition|already exists/i.test(`${error.name} ${error.message}`) && error.statusCode !== 412) throw error;
      }
    }
    return response.status(503).json({ error: "Another save is finishing. Your changes will retry automatically." });
  } catch (error) {
    const status = error.code === "BLOB_NOT_CONNECTED" ? 503 : 500;
    return response.status(status).json({ error: error.message || "Salary Sheet storage failed." });
  }
};
