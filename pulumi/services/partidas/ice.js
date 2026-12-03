const crypto = require("crypto");

const DEFAULT_STUN = "stun:stun.l.google.com:19302";
/** Cobre lobby (10 min), corrida e renegociações; depois disso a credencial não abre relay novo. */
const DEFAULT_TTL_SECONDS = 60 * 60;

function list(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function validTurnUrl(url) {
  return /^turns?:[^\s]+$/.test(url);
}

/**
 * Servidores ICE para um participante. TURN usa credencial temporária no
 * formato TURN REST (coturn `use-auth-secret`): usuário `<expira>:<userId>` e
 * senha HMAC-SHA1 do segredo compartilhado. Sem TURN configurado, só STUN.
 */
function iceServersFor(userId, nowMs, env = process.env) {
  const stun = list(env.STUN_URLS);
  const iceServers = [{ urls: stun.length ? stun : [DEFAULT_STUN] }];
  const turnUrls = list(env.TURN_URLS).filter(validTurnUrl);
  const secret = env.TURN_SECRET || "";
  const requestedTtl = Number.parseInt(env.TURN_TTL_SECONDS || "", 10);
  const ttlSeconds = Number.isFinite(requestedTtl) && requestedTtl > 0
    ? Math.min(DEFAULT_TTL_SECONDS, Math.max(300, requestedTtl))
    : DEFAULT_TTL_SECONDS;
  if (!turnUrls.length || !secret || !userId) return { iceServers, ttlSeconds: null };
  const expiresAt = Math.floor(nowMs / 1000) + ttlSeconds;
  const username = `${expiresAt}:${userId}`;
  const credential = crypto.createHmac("sha1", secret).update(username).digest("base64");
  iceServers.push({ urls: turnUrls, username, credential });
  return { iceServers, ttlSeconds };
}

module.exports = { DEFAULT_STUN, DEFAULT_TTL_SECONDS, iceServersFor };
