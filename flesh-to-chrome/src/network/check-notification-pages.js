const assert = require("assert");
const { applyNotificationPage, migrationStep, openNotificationCenter } = require("./notification-pages");

const reopened = openNotificationCenter();
assert.equal(reopened.migrationAttempts, 0);
assert.equal(reopened.migrationCursor, null);
assert.equal(reopened.page, 0);
assert.equal(reopened.nextCursor, null);
assert.equal(reopened.loadingPage, false);
assert.equal(reopened.emptyHops, 0);

let stalls = 0;
for (let index = 0; index < 60; index += 1) {
  const step = migrationStep(stalls, true, true);
  assert.equal(step.action, "continue", "enquanto o servidor avança não há limite de tentativas");
  stalls = step.stalls;
}
assert.equal(stalls, 0);
let stuck = migrationStep(stalls, true, false);
assert.equal(stuck.action, "continue");
stuck = migrationStep(stuck.stalls, true, false);
assert.equal(stuck.action, "continue");
stuck = migrationStep(stuck.stalls, true, false);
assert.equal(stuck.action, "paused", "rodadas seguidas sem avanço pausam");
assert.equal(migrationStep(1, true, true).stalls, 0, "um avanço zera as rodadas paradas");
assert.equal(migrationStep(2, false, false).action, "ready");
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
assert.equal(expiredStop.action, "paused", "o limite automático não encerra a paginação");
assert.equal(expiredStop.cursor, "page-4", "o cursor segue disponível para continuar");
assert.equal(expiredStop.hops, 0);
const realEnd = applyNotificationPage({
  open: true,
  items: [{ id: "a", createdAt: "2026-11-02T00:00:00.000Z" }],
  page: 0,
  pageSize: 8,
  cursor: "page-4",
  hops: 0,
}, { items: [], nextCursor: null, generation: 1, currentGeneration: 1 });
assert.equal(realEnd.action, "exhausted");
assert.equal(realEnd.cursor, null);
const repeated = applyNotificationPage({
  open: true,
  items: [{ id: "a", createdAt: "2026-11-02T00:00:00.000Z" }],
  page: 0,
  pageSize: 8,
  cursor: "page-4",
  hops: 0,
}, { items: [], nextCursor: "page-4", generation: 1, currentGeneration: 1 });
assert.equal(repeated.action, "exhausted", "cursor repetido encerra em vez de prender o usuário");
assert.equal(repeated.cursor, null);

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
assert.equal(duplicates.action, "paused");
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
