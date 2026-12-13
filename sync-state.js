(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.SalarySheetSync = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const equal = (a, b) => {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => equal(v, b[i]));
    if (!object(a) || !object(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => own(b, k) && equal(a[k], b[k]));
  };

  function arrayKey(a, b) {
    const rows = [...a, ...b];
    if (rows.every((row) => typeof row === "string" || typeof row === "number")) return null;
    for (const key of ["id", "key"]) {
      if (rows.length && rows.every((row) => object(row) && typeof row[key] === "string") &&
          [a, b].every((list) => new Set(list.map((row) => row[key])).size === list.length)) return key;
    }
    return false;
  }

  function diffState(before, after) {
    const changes = [];
    function visit(a, b, path, hasBefore = true, hasAfter = true) {
      if (hasBefore === hasAfter && equal(a, b)) return;
      if (hasBefore && hasAfter && object(a) && object(b)) {
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
          if (!path.length && key === "localUpdatedAt") continue;
          visit(a[key], b[key], [...path, key], own(a, key), own(b, key));
        }
        return;
      }
      if (hasBefore && hasAfter && Array.isArray(a) && Array.isArray(b)) {
        const key = arrayKey(a, b);
        if (key !== false) {
          const identity = (row) => key === null ? row : row[key];
          const left = new Map(a.map((row) => [identity(row), row]));
          const right = new Map(b.map((row) => [identity(row), row]));
          for (const value of new Set([...left.keys(), ...right.keys()])) {
            visit(left.get(value), right.get(value), [...path, { key, value }], left.has(value), right.has(value));
          }
          return;
        }
      }
      changes.push({ path, hasBefore, hasAfter, ...(hasBefore ? { before: clone(a) } : {}), ...(hasAfter ? { after: clone(b) } : {}) });
    }
    visit(clone(before || {}), clone(after || {}), []);
    return changes;
  }

  function validateChanges(changes) {
    if (!Array.isArray(changes) || changes.length > 20000) return false;
    return changes.every((change) => object(change) && Array.isArray(change.path) && change.path.length > 0 &&
      change.path.length <= 30 && typeof change.hasBefore === "boolean" && typeof change.hasAfter === "boolean" &&
      change.path.every((part) => typeof part === "string"
        ? !["__proto__", "prototype", "constructor"].includes(part)
        : object(part) && [null, "id", "key"].includes(part.key) && ["string", "number"].includes(typeof part.value)));
  }

  function legacyUpgradeChanges(remote, local) {
    return diffState(remote, local).filter((change) => {
      if (change.hasAfter) return true;
      const deletedKey = { sessions: "deletedSessionIds", schedules: "deletedScheduleIds" }[change.path[0]];
      const row = change.path[1];
      return Boolean(deletedKey && row?.key === "id" && local[deletedKey]?.includes(row.value));
    });
  }

  function applyChanges(current, changes, preferLocal = false) {
    if (!validateChanges(changes)) throw new Error("Invalid sync changes.");
    const state = clone(current || {});
    const conflicts = [];
    const unresolved = [];
    for (const change of changes) {
      let parent = state;
      let missingParent = false;
      for (const part of change.path.slice(0, -1)) {
        if (typeof part === "string") parent = object(parent) && own(parent, part) ? parent[part] : undefined;
        else parent = Array.isArray(parent) ? parent.find((row) => part.key === null ? equal(row, part.value) : row?.[part.key] === part.value) : undefined;
        if (parent === undefined) { missingParent = true; break; }
      }
      const part = change.path[change.path.length - 1];
      const isRow = typeof part !== "string";
      let key = part;
      if (isRow) key = Array.isArray(parent) ? parent.findIndex((row) => part.key === null ? equal(row, part.value) : row?.[part.key] === part.value) : -1;
      const exists = !missingParent && (isRow ? key >= 0 : object(parent) && own(parent, key));
      const value = exists ? parent[key] : undefined;
      if (exists === change.hasAfter && (!exists || equal(value, change.after))) continue;
      if (missingParent || (isRow ? !Array.isArray(parent) : !object(parent))) {
        conflicts.push(change.path);
        unresolved.push(change.path);
        continue;
      }
      if (exists !== change.hasBefore || (exists && !equal(value, change.before))) {
        conflicts.push(change.path);
        if (!preferLocal) continue;
      }
      if (change.hasAfter) {
        if (isRow && key < 0) parent.push(clone(change.after));
        else parent[key] = clone(change.after);
      } else if (isRow) {
        if (key >= 0) parent.splice(key, 1);
      } else delete parent[key];
    }
    return { state, conflicts, unresolved };
  }

  function resolveWithLocal(current, changes, local) {
    const restored = clone(current);
    for (const change of changes) {
      if (!change.hasAfter) continue;
      let target = restored;
      let source = local;
      for (const part of change.path.slice(0, -1)) {
        if (typeof part === "string") {
          if (!object(source) || !own(source, part) || !object(target)) break;
          if (!own(target, part)) target[part] = clone(source[part]);
          source = source[part];
          target = target[part];
        } else {
          if (!Array.isArray(source) || !Array.isArray(target)) break;
          const matches = (row) => part.key === null ? equal(row, part.value) : row?.[part.key] === part.value;
          const row = source.find(matches);
          if (!row) break;
          if (!target.some(matches)) {
            target.push(clone(row));
            const deletedKey = { sessions: "deletedSessionIds", schedules: "deletedScheduleIds" }[change.path[0]];
            if (deletedKey && Array.isArray(restored[deletedKey])) restored[deletedKey] = restored[deletedKey].filter((id) => id !== part.value);
          }
          source = row;
          target = target.find(matches);
        }
      }
    }
    return applyChanges(restored, changes, true);
  }

  return { diffState, applyChanges, validateChanges, resolveWithLocal, legacyUpgradeChanges };
});
