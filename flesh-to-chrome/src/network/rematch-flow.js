const RETRY_MS = 1000;
const CONFIRM_MS = 1000;
const OFFER_TIMEOUT_MS = 8000;
const ACCEPT_TIMEOUT_MS = 45000;
const GO_TIMEOUT_MS = 4000;
const TIMEOUT_MS = OFFER_TIMEOUT_MS;

function sameOffer(flow, message) {
  return Boolean(message && message.matchId === flow.offer.matchId && message.inviteCode === flow.offer.inviteCode);
}

const VERIFY_ATTEMPTS = 3;

function guestOnMatch(flow, match) {
  return Boolean(
    match
    && match.id === flow.offer.matchId
    && match.guestUserId
    && (match.state === "lobby" || match.state === "running"),
  );
}

function beginRematch(flow, created, now) {
  if (flow?.offer) {
    if (flow.moving || flow.guestJoined || flow.declined || flow.decision) return { ...flow, action: "wait" };
    return {
      ...flow,
      timedOut: false,
      unknown: false,
      verifying: false,
      verifyFailures: 0,
      disconnected: false,
      offer: { ...flow.offer, startedAt: now },
      seenAt: flow.seen ? now : flow.seenAt,
      nextSendAt: now + RETRY_MS,
      nextConfirmAt: now + CONFIRM_MS,
      action: flow.seen ? "wait" : "resend",
    };
  }
  if (!created?.id || !created.inviteCode || created.id === created.previousMatchId) {
    return { ...(flow || {}), action: "blocked" };
  }
  return {
    role: "host",
    offer: { matchId: created.id, inviteCode: created.inviteCode, startedAt: now },
    seen: false,
    accepted: false,
    guestJoined: false,
    moving: false,
    attempts: 1,
    nextSendAt: now + RETRY_MS,
    nextConfirmAt: now + CONFIRM_MS,
    action: "send",
  };
}

function settleCreatedRematch(flow, created, sceneOpen, now) {
  if (!sceneOpen) return { ...(flow || {}), action: "abandon", matchId: created?.id || null };
  return beginRematch(flow, created, now);
}

function onRematchAck(flow, message, now) {
  if (!flow?.offer || flow.role !== "host" || flow.moving) return { ...(flow || {}), action: "ignore" };
  if (!sameOffer(flow, message)) return { ...flow, action: "ignore" };
  if (flow.seen) return { ...flow, action: "wait" };
  return { ...flow, seen: true, seenAt: now, action: "wait" };
}

function onRematchAccept(flow, message, now) {
  if (!flow?.offer || flow.role !== "host" || flow.moving || flow.decision === "cancel") {
    return { ...(flow || {}), action: "ignore" };
  }
  if (!sameOffer(flow, message)) return { ...flow, action: "ignore" };
  return { ...flow, seen: true, seenAt: flow.seenAt || now, accepted: true, nextConfirmAt: now, action: "confirm" };
}

function onGuestPresent(flow, match, now) {
  if (!flow?.offer || flow.role !== "host" || flow.moving || flow.decision === "cancel") {
    return { ...(flow || {}), action: "ignore" };
  }
  if (!guestOnMatch(flow, match)) return { ...flow, nextConfirmAt: now + CONFIRM_MS, action: "wait" };
  return { ...flow, seen: true, accepted: true, guestJoined: true, decision: "go", verifying: false, action: "go" };
}

/**
 * Última consulta ao backend antes de desistir da revanche. Só cancela com
 * leitura bem-sucedida que mostre a partida sem convidado; leitura indisponível
 * nunca cancela uma sala cujo estado é desconhecido. A primeira decisão vence.
 */
function onVerifyResult(flow, result, now) {
  if (!flow?.offer || flow.role !== "host" || flow.moving) return { ...(flow || {}), action: "ignore" };
  if (flow.decision === "go") return { ...flow, action: "go" };
  if (flow.decision === "cancel") return { ...flow, action: "ignore" };
  const match = result?.status === "ok" ? result.match || null : null;
  if (match && match.id === flow.offer.matchId) {
    if (guestOnMatch(flow, match)) {
      return { ...flow, seen: true, accepted: true, guestJoined: true, decision: "go", verifying: false, action: "go" };
    }
    return { ...flow, decision: "cancel", verifying: false, timedOut: true, action: "timeout", matchId: flow.offer.matchId };
  }
  const failures = (flow.verifyFailures || 0) + 1;
  if (failures >= VERIFY_ATTEMPTS) {
    return { ...flow, verifying: false, verifyFailures: 0, timedOut: true, unknown: true, action: "unknown" };
  }
  return { ...flow, verifying: true, verifyFailures: failures, nextVerifyAt: now + CONFIRM_MS, action: "wait" };
}

function onRematchDecline(flow, message) {
  if (!flow?.offer || flow.role !== "host" || flow.moving || flow.guestJoined) return { ...(flow || {}), action: "ignore" };
  if (!sameOffer(flow, message)) return { ...flow, action: "ignore" };
  return { ...flow, declined: true, action: "declined", matchId: flow.offer.matchId };
}

function receiveRematchOffer(flow, message, now) {
  if (!message?.matchId || !message.inviteCode) return { ...(flow || {}), action: "ignore" };
  if (flow?.moving) return { ...flow, action: "ignore" };
  if (flow?.offer && (flow.offer.matchId !== message.matchId || flow.offer.inviteCode !== message.inviteCode)) {
    return { ...flow, action: "ignore" };
  }
  if (flow?.offer?.matchId === message.matchId) {
    return { ...flow, seen: true, action: flow.joined ? "wait" : "resend-seen" };
  }
  return {
    role: "guest",
    offer: { matchId: message.matchId, inviteCode: message.inviteCode, startedAt: now },
    seen: true,
    joined: false,
    joining: false,
    moving: false,
    action: "seen",
  };
}

function noteGuestAccept(flow, now) {
  if (!flow?.offer || flow.role !== "guest" || flow.moving || flow.joining || flow.joined) {
    return { ...(flow || {}), action: "wait" };
  }
  return { ...flow, joining: true, joinedAt: now, action: "join" };
}

function noteGuestJoined(flow, match, now) {
  if (!flow?.offer || flow.role !== "guest") return { ...(flow || {}), action: "ignore" };
  if (!match || match.id !== flow.offer.matchId || !match.guestUserId) {
    return { ...flow, joining: false, action: "blocked" };
  }
  return { ...flow, joining: false, joined: true, joinedAt: now, action: "accept" };
}

function onRematchGo(flow, message) {
  if (!flow?.offer || flow.role !== "guest" || flow.moving) return { ...(flow || {}), action: "ignore" };
  if (!flow.joined || !sameOffer(flow, message)) return { ...flow, action: "ignore" };
  return { ...flow, action: "restart" };
}

function markRematchMoving(flow) {
  if (!flow?.offer || flow.moving) return { ...(flow || {}), action: "ignore" };
  if (flow.decision === "cancel") return { ...flow, action: "wait" };
  if (flow.role === "host" && !flow.guestJoined) return { ...flow, action: "wait" };
  if (flow.role === "guest" && !flow.joined) return { ...flow, action: "wait" };
  return { ...flow, moving: true, action: "restart" };
}

function tickRematch(flow, now, connected) {
  if (!flow?.offer || flow.moving || flow.declined || flow.timedOut) return { ...(flow || {}), action: "wait" };
  if (flow.role === "guest") return tickGuest(flow, now, connected);
  return tickHost(flow, now, connected);
}

function tickHost(flow, now, connected) {
  if (flow.decision === "cancel") return { ...flow, action: "wait" };
  if (flow.guestJoined) return { ...flow, action: connected ? "go" : "restart" };
  if (flow.verifying) {
    if (now >= (flow.nextVerifyAt || 0)) return { ...flow, action: "verify" };
    return { ...flow, action: "wait" };
  }
  if (!connected) {
    if (!flow.disconnected) return { ...flow, disconnected: true, nextConfirmAt: now + CONFIRM_MS, action: "disconnected" };
    // Sem canal, o backend continua sendo o caminho para saber se o convidado entrou.
    if (now >= (flow.nextConfirmAt || 0)) return { ...flow, nextConfirmAt: now + CONFIRM_MS, action: "confirm" };
    return { ...flow, action: "wait" };
  }
  if (flow.disconnected) {
    return { ...flow, disconnected: false, nextSendAt: now, nextConfirmAt: now, action: "resend" };
  }
  const deadline = flow.seen
    ? (flow.seenAt || flow.offer.startedAt) + ACCEPT_TIMEOUT_MS
    : flow.offer.startedAt + OFFER_TIMEOUT_MS;
  if (now >= deadline) {
    return { ...flow, verifying: true, verifyFailures: 0, nextVerifyAt: now, action: "verify" };
  }
  if (now >= (flow.nextConfirmAt || 0)) {
    const resend = !flow.seen && now >= (flow.nextSendAt || 0);
    return {
      ...flow,
      attempts: resend ? (flow.attempts || 1) + 1 : flow.attempts,
      nextSendAt: resend ? now + RETRY_MS : flow.nextSendAt,
      nextConfirmAt: now + CONFIRM_MS,
      action: resend ? "resend" : "confirm",
    };
  }
  if (!flow.seen && now >= (flow.nextSendAt || 0)) {
    return { ...flow, attempts: (flow.attempts || 1) + 1, nextSendAt: now + RETRY_MS, action: "resend" };
  }
  return { ...flow, action: "wait" };
}

function tickGuest(flow, now, connected) {
  if (flow.joined) {
    if (!connected || now >= (flow.joinedAt || now) + GO_TIMEOUT_MS) return { ...flow, action: "restart" };
    return { ...flow, action: "wait" };
  }
  if (!connected) {
    if (flow.disconnected) return { ...flow, action: "wait" };
    return { ...flow, disconnected: true, action: "disconnected" };
  }
  if (flow.disconnected) return { ...flow, disconnected: false, action: "wait" };
  return { ...flow, action: "wait" };
}

module.exports = {
  ACCEPT_TIMEOUT_MS,
  GO_TIMEOUT_MS,
  OFFER_TIMEOUT_MS,
  TIMEOUT_MS,
  beginRematch,
  markRematchMoving,
  noteGuestAccept,
  noteGuestJoined,
  onGuestPresent,
  onRematchAck,
  onRematchAccept,
  onRematchDecline,
  onRematchGo,
  onVerifyResult,
  receiveRematchOffer,
  settleCreatedRematch,
  tickRematch,
};
