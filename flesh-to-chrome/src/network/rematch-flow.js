const RETRY_MS = 1000;
const TIMEOUT_MS = 8000;

function beginRematch(flow, created, now) {
  if (flow?.offer) {
    return {
      ...flow,
      acked: false,
      timedOut: false,
      disconnected: false,
      offer: { ...flow.offer, startedAt: now },
      nextSendAt: now + RETRY_MS,
      action: "resend",
    };
  }
  if (!created?.id || !created.inviteCode || created.id === created.previousMatchId) {
    return { ...(flow || {}), action: "blocked" };
  }
  return {
    offer: { matchId: created.id, inviteCode: created.inviteCode, startedAt: now },
    acked: false,
    attempts: 1,
    nextSendAt: now + RETRY_MS,
    action: "send",
  };
}

function onRematchAck(flow, message, now) {
  if (!flow?.offer || flow.acked) return { ...flow, action: "ignore" };
  if (!message || message.matchId !== flow.offer.matchId || message.inviteCode !== flow.offer.inviteCode) {
    return { ...flow, action: "ignore" };
  }
  if (now < flow.offer.startedAt) return { ...flow, action: "ignore" };
  return { ...flow, acked: true, action: "restart" };
}

function tickRematch(flow, now, connected) {
  if (!flow?.offer || flow.acked || flow.timedOut) return { ...flow, action: "wait" };
  if (!connected) {
    if (flow.disconnected) return { ...flow, action: "wait" };
    return { ...flow, disconnected: true, action: "disconnected" };
  }
  if (flow.disconnected) return { ...flow, disconnected: false, nextSendAt: now, action: "resend" };
  if (now >= flow.offer.startedAt + TIMEOUT_MS) return { ...flow, timedOut: true, action: "timeout" };
  if (now >= flow.nextSendAt) {
    return { ...flow, attempts: flow.attempts + 1, nextSendAt: now + RETRY_MS, action: "resend" };
  }
  return { ...flow, action: "wait" };
}

module.exports = { TIMEOUT_MS, beginRematch, onRematchAck, tickRematch };
