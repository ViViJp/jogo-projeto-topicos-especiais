const assert = require("assert");
const crypto = require("crypto");
const { DEFAULT_STUN, iceServersFor } = require("./ice");

const now = Date.parse("2026-12-03T12:00:00.000Z");

const stunOnly = iceServersFor("user-1", now, {});
assert.deepEqual(stunOnly.iceServers, [{ urls: [DEFAULT_STUN] }], "sem TURN configurado, continua só STUN");
assert.equal(stunOnly.ttlSeconds, null);

const env = {
  STUN_URLS: "stun:stun.exemplo.com:3478",
  TURN_URLS: "turn:turn.exemplo.com:3478?transport=udp, turns:turn.exemplo.com:443?transport=tcp, http://errado",
  TURN_SECRET: "segredo-compartilhado",
  TURN_TTL_SECONDS: "600",
};
const withTurn = iceServersFor("user-1", now, env);
assert.deepEqual(withTurn.iceServers[0], { urls: ["stun:stun.exemplo.com:3478"] });
const turn = withTurn.iceServers[1];
assert.deepEqual(turn.urls, ["turn:turn.exemplo.com:3478?transport=udp", "turns:turn.exemplo.com:443?transport=tcp"],
  "URLs que não são turn:/turns: ficam de fora");
const expiresAt = Math.floor(now / 1000) + 600;
assert.equal(turn.username, `${expiresAt}:user-1`, "usuário TURN REST: expiração e jogador");
assert.equal(
  turn.credential,
  crypto.createHmac("sha1", "segredo-compartilhado").update(`${expiresAt}:user-1`).digest("base64"),
  "senha é o HMAC-SHA1 do usuário com o segredo (coturn use-auth-secret)",
);
assert.notEqual(iceServersFor("user-2", now, env).iceServers[1].credential, turn.credential, "cada jogador tem a própria credencial");
assert.equal(withTurn.ttlSeconds, 600);
assert.equal(iceServersFor("user-1", now, { TURN_URLS: env.TURN_URLS }).iceServers.length, 1, "sem segredo não há TURN");
assert.equal(iceServersFor("user-1", now, { ...env, TURN_TTL_SECONDS: "abc" }).ttlSeconds, 3600);

console.log("ice servers: STUN padrão, TURN com credencial temporária e validação OK");
