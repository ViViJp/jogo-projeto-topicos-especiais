const assert = require("assert");
const {
  PRESENCE_LEASE_MS,
  allParticipantsStale,
  awardDisconnectAllowed,
  earlyAbandon,
  guestIds,
  participantIds,
  presenceFresh,
  presenceMap,
  presenceState,
} = require("./lease");

const now = Date.parse("2026-11-25T12:00:00.000Z");
const match = {
  hostUserId: "host",
  guestUserId: "guest",
  presence: {
    host: { lastSeenAt: new Date(now - 5_000).toISOString(), connected: true },
    guest: { lastSeenAt: new Date(now - 10_000).toISOString(), connected: true },
  },
};
assert.equal(allParticipantsStale(match, now), false, "partida ativa não pode ser removida");
match.presence.host.lastSeenAt = new Date(now - PRESENCE_LEASE_MS - 1).toISOString();
assert.equal(allParticipantsStale(match, now), false, "um participante ativo preserva a retomada");
match.presence.guest.lastSeenAt = new Date(now - PRESENCE_LEASE_MS - 1).toISOString();
assert.equal(allParticipantsStale(match, now), true, "dois leases expirados liberam os vínculos");
assert.equal(presenceFresh(match, "host", now), false);
assert.equal(presenceState(match, "guest", now), "absent");
assert.equal(presenceState({ presence: {} }, "guest", now), "unknown", "sem sinal não prova abandono");
match.presence.guest.lastSeenAt = new Date(now - 1_000).toISOString();
assert.equal(presenceState(match, "guest", now), "present");
assert.equal(awardDisconnectAllowed(match, "host", now), false, "adversário conectado não perde por pedido do cliente");
match.presence.guest.lastSeenAt = new Date(now - PRESENCE_LEASE_MS - 1).toISOString();
assert.equal(awardDisconnectAllowed(match, "host", now), true, "ausência confirmada depois do prazo libera o abandono");
assert.equal(awardDisconnectAllowed({ hostUserId: "host", guestUserId: "guest", presence: {} }, "host", now), false);

// Até quatro participantes; o campo legado guestUserId continua aceito.
assert.deepEqual(participantIds({ hostUserId: "h", guestUserIds: ["a", "b", "c"] }), ["h", "a", "b", "c"]);
assert.deepEqual(guestIds({ hostUserId: "h", guestUserId: "a", guestUserIds: ["a", "b"] }), ["a", "b"]);
const fresh = new Date(now - 1_000).toISOString();
const stale = new Date(now - PRESENCE_LEASE_MS - 1).toISOString();
const squad = {
  hostUserId: "h",
  guestUserIds: ["a", "b"],
  presence: { h: { lastSeenAt: fresh }, a: { lastSeenAt: stale }, b: { lastSeenAt: fresh } },
};
assert.equal(awardDisconnectAllowed(squad, "h", now), false, "um rival ainda presente impede a vitória por abandono");
squad.presence.b.lastSeenAt = stale;
assert.equal(awardDisconnectAllowed(squad, "h", now), true);
assert.equal(presenceState({ ...squad, departedUserIds: ["h"] }, "h", now), "absent", "quem saiu da corrida conta como ausente");
assert.deepEqual(presenceMap(squad, now), { h: "present", a: "absent", b: "absent" });
assert.equal(earlyAbandon({ startedAt: new Date(now - 5_000).toISOString() }, now), true, "a contagem não gera vitória");
assert.equal(earlyAbandon({ startedAt: new Date(now - 60_000).toISOString() }, now), false);
assert.equal(earlyAbandon({}, now), true);

console.log("match lease: presença de 2 a 4, retomada, abandono precoce e expiração OK");
