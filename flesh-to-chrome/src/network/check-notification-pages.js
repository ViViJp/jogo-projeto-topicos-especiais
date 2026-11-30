const assert = require("assert");
const { applyNotificationPage, migrationStep, openNotificationCenter } = require("./notification-pages");

const reopened = openNotificationCenter();
assert.equal(reopened.migrationAttempts, 0);
assert.equal(reopened.migrationCursor, null);
assert.equal(reopened.page, 0);
assert.equal(reopened.nextCursor, null);
assert.equal(reopened.loadingPage, false);
assert.equal(reopened.emptyHops, 0);

let attempts = 7;
let cursor = null;
for (let index = 0; index < 9; index += 1) {
  const next = `cursor-${index + 1}`;
  const step = migrationStep(attempts, true, next, cursor);
  assert.equal(step.action, "continue");
  attempts = step.attempts;
  cursor = step.cursor;
}
assert.equal(attempts, 16, "a migração não para na sexta tentativa");
assert.equal(migrationStep(attempts, true, cursor, cursor).action, "paused");
assert.equal(migrationStep(attempts, false, null, cursor).action, "ready");
const again = openNotificationCenter();
assert.equal(again.migrationAttempts, 0, "abrir a central zera a contagem local");

const expired = applyNotificationPage({
  open: true,
  items: [{ id: "a", createdAt: "2026-11-02T00:00:00.000Z" }],
  page: 0,
  pageSize: 8,
  cursor: "page-1",
  hops: 0,
}, { items: [], nextCursor: "page-2", generation: 1, currentGeneration: 1 });
assert.equal(expired.action, "follow");
const expiredAgain = applyNotificationPage({
  open: true,
  items: expired.items,
  page: 0,
  pageSize: 8,
  cursor: expired.cursor,
  hops: expired.hops,
}, { items: [], nextCursor: "page-3", generation: 1, currentGeneration: 1 });
const expiredStop = applyNotificationPage({
  open: true,
  items: expiredAgain.items,
  page: 0,
  pageSize: 8,
  cursor: expiredAgain.cursor,
  hops: expiredAgain.hops,
}, { items: [], nextCursor: "page-4", generation: 1, currentGeneration: 1 });
assert.equal(expiredStop.action, "exhausted");
assert.equal(expiredStop.hops, 0);

const duplicates = applyNotificationPage({
  open: true,
  items: [{ id: "a", createdAt: "2026-11-02T00:00:00.000Z" }],
  page: 1,
  pageSize: 8,
  cursor: "page-1",
  hops: 3,
}, {
  items: [{ id: "a", createdAt: "2026-11-02T00:00:00.000Z" }],
  nextCursor: "page-2",
  generation: 2,
  currentGeneration: 2,
});
assert.equal(duplicates.action, "exhausted");
assert.equal(duplicates.page, 0, "uma página vazia volta para a anterior");

const left = applyNotificationPage({
  open: true,
  items: [{ id: "a", createdAt: "2026-11-02T00:00:00.000Z" }],
  page: 0,
  pageSize: 8,
  cursor: "page-1",
  hops: 0,
}, {
  items: [{ id: "b", createdAt: "2026-11-03T00:00:00.000Z" }],
  nextCursor: "page-2",
  generation: 1,
  currentGeneration: 2,
});
assert.equal(left.action, "ignore");
assert.deepEqual(left.items.map((item) => item.id), ["a"]);

console.log("notification pages ok");
