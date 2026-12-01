const PRESENCE_LEASE_MS = 45 * 1000;
const MAX_PARTICIPANTS = 4;
/** Abandono dentro desta janela após a largada no servidor cancela em vez de premiar. */
const EARLY_ABANDON_MS = 15 * 1000;

/** Convidados atuais; aceita o campo legado `guestUserId` das partidas 1v1. */
function guestIds(match) {
  const list = Array.isArray(match?.guestUserIds) ? match.guestUserIds : [];
  return [...new Set([...list, match?.guestUserId].filter(Boolean))].filter((id) => id !== match?.hostUserId);
}

function participantIds(match) {
  return [match?.hostUserId, ...guestIds(match)].filter(Boolean);
}

/** Quem saiu da corrida em andamento: continua no placar, mas não volta à sala. */
function departedIds(match) {
  return Array.isArray(match?.departedUserIds) ? match.departedUserIds : [];
}

function presenceFresh(match, userId, now = Date.now(), leaseMs = PRESENCE_LEASE_MS) {
  if (departedIds(match).includes(userId)) return false;
  const seen = Date.parse(match.presence?.[userId]?.lastSeenAt || "");
  return Number.isFinite(seen) && now - seen <= leaseMs;
}

function allParticipantsStale(match, now = Date.now(), leaseMs = PRESENCE_LEASE_MS) {
  return participantIds(match).every((userId) => !presenceFresh(match, userId, now, leaseMs));
}

function presenceState(match, userId, now = Date.now(), leaseMs = PRESENCE_LEASE_MS) {
  if (departedIds(match).includes(userId)) return "absent";
  const seen = Date.parse(match.presence?.[userId]?.lastSeenAt || "");
  if (!Number.isFinite(seen)) return "unknown";
  return now - seen <= leaseMs ? "present" : "absent";
}

/** Estado de presença de todos os outros participantes. */
function presenceMap(match, now = Date.now(), leaseMs = PRESENCE_LEASE_MS) {
  return Object.fromEntries(participantIds(match).map((id) => [id, presenceState(match, id, now, leaseMs)]));
}

function awardDisconnectAllowed(match, userId, now = Date.now(), leaseMs = PRESENCE_LEASE_MS) {
  const others = participantIds(match).filter((id) => id !== userId);
  if (!others.length) return false;
  return others.every((id) => presenceState(match, id, now, leaseMs) === "absent");
}

/** A contagem regressiva e o início da corrida não geram vitória por abandono. */
function earlyAbandon(match, now = Date.now()) {
  const startedAt = Date.parse(match?.startedAt || "");
  return !Number.isFinite(startedAt) || now - startedAt < EARLY_ABANDON_MS;
}

module.exports = {
  EARLY_ABANDON_MS,
  MAX_PARTICIPANTS,
  PRESENCE_LEASE_MS,
  allParticipantsStale,
  awardDisconnectAllowed,
  departedIds,
  earlyAbandon,
  guestIds,
  participantIds,
  presenceFresh,
  presenceMap,
  presenceState,
};
