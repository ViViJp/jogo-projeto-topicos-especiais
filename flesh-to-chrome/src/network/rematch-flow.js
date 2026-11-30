const RETRY_MS = 1000;
const CONFIRM_MS = 1000;
const OFFER_TIMEOUT_MS = 8000;
const ACCEPT_TIMEOUT_MS = 45000;
const GO_TIMEOUT_MS = 4000;
const TIMEOUT_MS = OFFER_TIMEOUT_MS;

function sameOffer(flow, message) {
  return Boolean(message && message.matchId === flow.offer.matchId && message.inviteCode === flow.offer.inviteCode);
}

function beginRematch(flow, created, now) {
  if (flow?.offer) {
    if (flow.moving || flow.guestJoined || flow.declined) return { ...flow, action: "wait" };
    return {
      ...flow,
      timedOut: false,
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
  if (!flow?.offer || flow.role !== "host" || flow.moving) return { ...(flow || {}), action: "ignore" };
  if (!sameOffer(flow, message)) return { ...flow, action: "ignore" };
  return { ...flow, seen: true, seenAt: flow.seenAt || now, accepted: true, nextConfirmAt: now, action: "confirm" };
}

function onGuestPresent(flow, match, now) {
  if (!flow?.offer || flow.role !== "host" || flow.moving) return { ...(flow || {}), action: "ignore" };
  const joined = Boolean(match && match.id === flow.offer.matchId && match.guestUserId && match.state === "lobby");
  if (!joined) return { ...flow, nextConfirmAt: now + CONFIRM_MS, action: "wait" };
  return { ...flow, seen: true, accepted: true, guestJoined: true, action: "go" };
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
  if (flow.guestJoined) return { ...flow, action: connected ? "go" : "restart" };
  if (!connected) {
    if (flow.disconnected) return { ...flow, action: "wait" };
    return { ...flow, disconnected: true, action: "disconnected" };
  }
  if (flow.disconnected) {
    return { ...flow, disconnected: false, nextSendAt: now, nextConfirmAt: now, action: "resend" };
  }
  const deadline = flow.seen
    ? (flow.seenAt || flow.offer.startedAt) + ACCEPT_TIMEOUT_MS
    : flow.offer.startedAt + OFFER_TIMEOUT_MS;
  if (now >= deadline) return { ...flow, timedOut: true, action: "timeout", matchId: flow.offer.matchId };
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
  receiveRematchOffer,
  settleCreatedRematch,
  tickRematch,
};
