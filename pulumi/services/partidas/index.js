const crypto = require("crypto");
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, DeleteCommand, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand } = require("@aws-sdk/lib-dynamodb");
const { generateCode, normalizeCode, hashCode } = require("./codes");
const { buildRaceResult, incompleteConfirmation, normalizeParticipant, resolveStandings } = require("./results");
const { consumeDecision, issueDecision } = require("./ticket");
const { iceServersFor } = require("./ice");
const {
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
} = require("./lease");

const MIN_PARTICIPANTS = 2;
const { rematchBlocked } = require("./rematch");

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const table = process.env.TABLE_NAME;
const lobbyMs = 10 * 60 * 1000;
const TURN_ISSUES_PER_MINUTE = 12;

function response(statusCode, body) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: body === undefined ? "" : JSON.stringify(body),
  };
}

function fail(statusCode, code, message, requestId) {
  return response(statusCode, { error: { code, message, requestId } });
}

function readBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  return JSON.parse(raw);
}

function nowIso() {
  return new Date().toISOString();
}

function publicMatch(item, userId) {
  const view = {
    id: item.id,
    state: item.state,
    track: item.track,
    rulesVersion: item.rulesVersion,
    lobbyExpiresAt: item.lobbyExpiresAt,
    hostUserId: item.hostUserId,
    // guestUserId: primeiro convidado, mantido para clientes 1v1.
    guestUserId: guestIds(item)[0] || null,
    guestUserIds: guestIds(item),
    departedUserIds: departedIds(item),
    // Lease de presença expirado: a largada remove esses convidados da sala.
    absentUserIds: participantIds(item).filter((id) => presenceState(item, id) === "absent"),
    maxParticipants: MAX_PARTICIPANTS,
    ready: item.ready || {},
    result: item.result || null,
    resultStatus: item.resultStatus || "none",
    revision: item.revision,
  };
  if (userId === item.hostUserId && item.state === "lobby") view.inviteCode = item.inviteCode;
  return view;
}

async function getKey(pk, sk) {
  const out = await db.send(new GetCommand({ TableName: table, Key: { pk, sk } }));
  return out.Item || null;
}

function releaseActive(userId, matchId) {
  return {
    Delete: {
      TableName: table,
      Key: { pk: `USER#${userId}`, sk: "ACTIVE" },
      ConditionExpression: "matchId = :id",
      ExpressionAttributeValues: { ":id": matchId },
    },
  };
}

function operationPut(userId, operationId, mark, statusCode, payload) {
  return {
    Put: {
      TableName: table,
      Item: { pk: `USER#${userId}`, sk: `OP#${operationId}`, fingerprint: mark, statusCode, response: payload },
      ConditionExpression: "attribute_not_exists(pk)",
    },
  };
}

function outboxPut(matchId, operationId, type, userIds, at, detail = {}) {
  return {
    Put: {
      TableName: table,
      Item: {
        pk: `MATCH#${matchId}`,
        sk: `OUTBOX#${operationId}`,
        id: operationId,
        userIds: [...new Set(userIds.filter(Boolean))],
        type,
        resource: matchId,
        result: "accepted",
        at,
        correlation: operationId,
        detail,
      },
      ConditionExpression: "attribute_not_exists(pk)",
    },
  };
}

exports.handler = async (event) => {
  if (event?.action === "consumeTicket") {
    try {
      return await consumeStoredTicket(event.ticket);
    } catch (err) {
      if (err.name === "ConditionalCheckFailedException") return { accepted: false, reason: "used" };
      console.error(err);
      return { accepted: false };
    }
  }
  const requestId = event.requestContext?.requestId || "";
  const userId = event.requestContext?.authorizer?.jwt?.claims?.sub || "";
  if (!userId) return fail(401, "UNAUTHENTICATED", "Sessão ausente.", requestId);

  const method = event.requestContext?.http?.method || "";
  const path = event.rawPath || "";

  try {
    const ticketRoute = path.match(/^\/matches\/([^/]+)\/connection-ticket$/);
    if (method === "POST" && ticketRoute) {
      const ticketMatch = await getKey(`MATCH#${ticketRoute[1]}`, "META");
      if (!ticketMatch) return fail(404, "NOT_FOUND", "Partida ausente.", requestId);
      return issueConnectionTicket(userId, ticketMatch, requestId);
    }
    const iceRoute = path.match(/^\/matches\/([^/]+)\/ice-servers$/);
    if (method === "POST" && iceRoute) {
      const iceMatch = await getKey(`MATCH#${iceRoute[1]}`, "META");
      if (!iceMatch) return fail(404, "NOT_FOUND", "Partida ausente.", requestId);
      return issueIceServers(userId, iceMatch, requestId);
    }
    if (method === "GET" && path === "/me/matches") return listResults(event, userId);

    const body = method === "GET" ? {} : readBody(event);
    const heartbeat = path.match(/^\/matches\/([^/]+)\/heartbeat$/);
    if (method !== "GET" && !heartbeat && !body.operationId) {
      return fail(422, "INVALID", "operationId ausente.", requestId);
    }
    const mark = crypto
      .createHash("sha256")
      .update(JSON.stringify({
        operationId: body.operationId,
        path,
        inviteCode: normalizeCode(body.inviteCode),
        result: body.result,
        observedOpponent: body.observedOpponent,
        observed: body.observed,
        ...(body.start === true ? { start: true } : {}),
        ...(body.disconnect === true ? { disconnect: true } : {}),
        ...(body.intent === "rematch" ? { intent: "rematch" } : {}),
      }))
      .digest("hex");
    if (body.operationId) {
      const previous = await getKey(`USER#${userId}`, `OP#${body.operationId}`);
      if (previous) {
        if (previous.fingerprint !== mark) return fail(409, "OPERATION_CONFLICT", "operationId reutilizado com outro conteúdo.", requestId);
        return response(previous.statusCode, previous.response);
      }
    }

    if (method === "POST" && path === "/matches") return createMatch(userId, body.operationId, mark, body, requestId);
    if (method === "POST" && path === "/matches/join") return joinMatch(userId, body, mark, requestId);

    const ready = path.match(/^\/matches\/([^/]+)\/ready$/);
    const leave = path.match(/^\/matches\/([^/]+)\/leave$/);
    const finish = path.match(/^\/matches\/([^/]+)\/finish$/);
    const recover = path.match(/^\/matches\/([^/]+)\/recover$/);
    const read = path.match(/^\/matches\/([^/]+)$/);
    const id = (ready || leave || finish || recover || heartbeat || read)?.[1];
    if (!id || id === "join") return fail(404, "NOT_FOUND", "Rota ausente.", requestId);

    const match = await getKey(`MATCH#${id}`, "META");
    if (!match) return fail(404, "NOT_FOUND", "Partida ausente.", requestId);
    const participant = participantIds(match).includes(userId);
    if (!participant) return fail(403, "FORBIDDEN", "Partida de outro jogador.", requestId);
    if (method === "GET" && read) return response(200, publicMatch(await settleIfExpired(match), userId));
    if (method === "POST" && heartbeat) return heartbeatMatch(userId, match, body, requestId);
    if (method === "POST" && ready) return markReady(userId, match, body, mark, requestId);
    if (method === "POST" && leave) return leaveMatch(userId, match, body.operationId, mark, requestId);
    if (method === "POST" && recover) return recoverMatch(userId, match, body.operationId, mark, requestId);
    if (method === "POST" && finish) return finishMatch(userId, match, body, mark, requestId);
    return fail(404, "NOT_FOUND", "Rota ausente.", requestId);
  } catch (err) {
    if (err.name === "TransactionCanceledException" || err.name === "ConditionalCheckFailedException") {
      return fail(409, "MATCH_CONFLICT", "A partida mudou ou o convite não vale mais.", requestId);
    }
    if (err instanceof SyntaxError) return fail(422, "INVALID", "JSON inválido.", requestId);
    console.error(err);
    return fail(503, "UNAVAILABLE", "Falha na partida.", requestId);
  }
};

async function issueConnectionTicket(userId, match, requestId) {
  const decision = issueDecision(match, userId, Date.now());
  if (decision.error === "not-participant") return fail(403, "FORBIDDEN", "Partida de outro jogador.", requestId);
  if (decision.error) return fail(409, "MATCH_CLOSED", "A partida não aceita mais conexão.", requestId);
  const ticket = crypto.randomBytes(32).toString("base64url");
  await db.send(new PutCommand({
    TableName: table,
    Item: {
      pk: `TICKET#${ticket}`,
      sk: "TICKET",
      userId,
      matchId: match.id,
      expiresAt: decision.expiresAt,
      ttl: Math.floor(Date.parse(decision.expiresAt) / 1000),
    },
    ConditionExpression: "attribute_not_exists(pk)",
  }));
  return response(201, { ticket, expiresAt: decision.expiresAt, userId, matchId: match.id });
}

/** STUN e TURN temporário só para quem está na partida, enquanto ela aceita conexão. */
async function issueIceServers(userId, match, requestId) {
  const decision = issueDecision(match, userId, Date.now());
  if (decision.error === "not-participant") return fail(403, "FORBIDDEN", "Partida de outro jogador.", requestId);
  if (decision.error) return fail(409, "MATCH_CLOSED", "A partida não aceita mais conexão.", requestId);
  const minute = Math.floor(Date.now() / 60_000);
  const key = { pk: `TURN#${match.id}`, sk: `ISSUE#${userId}#${minute}` };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const previous = await getKey(key.pk, key.sk);
    if ((previous?.requests || 0) >= TURN_ISSUES_PER_MINUTE) {
      return fail(429, "TURN_RATE_LIMIT", "Aguarde antes de pedir novas credenciais ICE.", requestId);
    }
    try {
      if (!previous) {
        await db.send(new PutCommand({
          TableName: table,
          Item: { ...key, requests: 1, ttl: (minute + 2) * 60 },
          ConditionExpression: "attribute_not_exists(pk)",
        }));
      } else {
        await db.send(new UpdateCommand({
          TableName: table,
          Key: key,
          UpdateExpression: "SET requests = :next",
          ConditionExpression: "requests = :old",
          ExpressionAttributeValues: { ":next": previous.requests + 1, ":old": previous.requests },
        }));
      }
      return response(200, iceServersFor(userId, Date.now()));
    } catch (error) {
      if (error.name !== "ConditionalCheckFailedException") throw error;
    }
  }
  return fail(429, "TURN_RATE_LIMIT", "Muitas solicitações simultâneas de credenciais ICE.", requestId);
}

async function consumeStoredTicket(ticket) {
  if (!ticket || typeof ticket !== "string" || ticket.length > 128) return { accepted: false, reason: "unauthenticated" };
  const found = await getKey(`TICKET#${ticket}`, "TICKET");
  const decision = consumeDecision(found, Date.now());
  if (!decision.userId) return { accepted: false, reason: decision.error };
  await db.send(new DeleteCommand({
    TableName: table,
    Key: { pk: `TICKET#${ticket}`, sk: "TICKET" },
    ConditionExpression: "expiresAt > :now",
    ExpressionAttributeValues: { ":now": new Date().toISOString() },
  }));
  return { accepted: true, userId: decision.userId, matchId: decision.matchId };
}

/** Itens comuns ao encerramento: libera vínculos ativos, grava histórico e publica o evento. */
function closingItems(match, result, resultStatus, finishedAt, operationId, detail) {
  const participants = participantIds(match);
  const holders = participants.filter((id) => !departedIds(match).includes(id));
  return [
    ...holders.map((participant) => ({
      Delete: { TableName: table, Key: { pk: `USER#${participant}`, sk: "ACTIVE" } },
    })),
    ...participants.map((participant) => ({
      Put: {
        TableName: table,
        Item: {
          pk: `USER#${participant}`, sk: `RESULT#${finishedAt}#${match.id}`,
          matchId: match.id, at: finishedAt, result, resultStatus,
        },
        ConditionExpression: "attribute_not_exists(pk)",
      },
    })),
    outboxPut(match.id, operationId, "match.finished", participants, finishedAt, detail),
  ];
}

async function closeMissingConfirmation(match, operationId) {
  if (match.state !== "running") return match;
  const ids = participantIds(match);
  const decision = incompleteConfirmation(match.submissions, ids, Date.now(), { presence: presenceMap(match) });
  if (!decision) return match;
  const finishedAt = decision.result.finishedAt;
  try {
    await db.send(new TransactWriteCommand({ TransactItems: [
      {
        Update: {
          TableName: table,
          Key: { pk: match.pk, sk: "META" },
          UpdateExpression: "SET #state = :finished, #result = :result, resultStatus = :status, finishedAt = :at, revision = revision + :one",
          ConditionExpression: "#state = :running AND resultStatus = :pending AND revision = :revision",
          ExpressionAttributeNames: { "#state": "state", "#result": "result" },
          ExpressionAttributeValues: {
            ":finished": "finished", ":running": "running", ":pending": "pending",
            ":result": decision.result, ":status": decision.resultStatus, ":at": finishedAt,
            ":one": 1, ":revision": match.revision,
          },
        },
      },
      ...closingItems(match, decision.result, decision.resultStatus, finishedAt, operationId, {
        winnerUserId: decision.result.winnerUserId,
        reason: decision.result.reason,
        missingConfirmation: true,
        unconfirmedUserId: decision.result.unconfirmedUserId,
        unconfirmedUserIds: decision.result.unconfirmedUserIds,
      }),
    ] }));
  } catch (err) {
    if (err.name !== "TransactionCanceledException" && err.name !== "ConditionalCheckFailedException") throw err;
    return (await getKey(match.pk, "META")) || match;
  }
  return {
    ...match,
    state: "finished",
    result: decision.result,
    resultStatus: decision.resultStatus,
    finishedAt,
    revision: match.revision + 1,
  };
}

function settleIfExpired(match) {
  return closeMissingConfirmation(match, `missing-${match.id}`);
}

async function listResults(event, userId) {
  const active = await getKey(`USER#${userId}`, "ACTIVE");
  if (active?.matchId) {
    const current = await getKey(`MATCH#${active.matchId}`, "META");
    if (current?.state === "running" && current.resultStatus === "pending") {
      await closeMissingConfirmation(current, `missing-${current.id}`);
    }
  }
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  let startKey;
  if (event.queryStringParameters?.cursor) {
    startKey = JSON.parse(Buffer.from(event.queryStringParameters.cursor, "base64").toString("utf8"));
  }
  const out = await db.send(
    new QueryCommand({
      TableName: table,
      KeyConditionExpression: "pk = :pk AND sk BETWEEN :from AND :to",
      ExpressionAttributeValues: { ":pk": `USER#${userId}`, ":from": `RESULT#${cutoff}`, ":to": "RESULT#~" },
      Limit: 20,
      ScanIndexForward: false,
      ExclusiveStartKey: startKey,
    })
  );
  return response(200, {
    items: (out.Items || []).map((item) => ({
      matchId: item.matchId,
      at: item.at,
      result: item.result,
      resultStatus: item.resultStatus || "confirmed",
    })),
    nextCursor: out.LastEvaluatedKey ? Buffer.from(JSON.stringify(out.LastEvaluatedKey)).toString("base64") : null,
  });
}

async function createMatch(userId, operationId, mark, body, requestId) {
  const active = await getKey(`USER#${userId}`, "ACTIVE");
  if (active) {
    const old = await getKey(`MATCH#${active.matchId}`, "META");
    if (body?.intent === "rematch" && rematchBlocked(old)) {
      return fail(409, "MATCH_ACTIVE", "A classificação da partida anterior ainda está em processamento.", requestId);
    }
    if (old && (old.state === "lobby" || old.state === "running")) {
      const lobbyExpired = old.state === "lobby" && old.lobbyExpiresAt <= nowIso();
      if (!lobbyExpired && !allParticipantsStale(old)) {
        const settled = await settleIfExpired(old);
        if (settled.state === "lobby" || settled.state === "running") {
          return response(200, publicMatch(settled, userId));
        }
      } else {
        const closed = old.state === "running"
          ? await closeMissingConfirmation(old, `${operationId}-missing`)
          : old;
        if (closed.state === "lobby" || closed.state === "running") {
          const cleanupAt = nowIso();
          await db.send(new TransactWriteCommand({ TransactItems: [
            {
              Update: {
                TableName: table,
                Key: { pk: old.pk, sk: "META" },
                UpdateExpression: "SET #state = :cancelled, resultStatus = :expired, revision = revision + :one",
                ConditionExpression: "#state = :current AND revision = :revision",
                ExpressionAttributeNames: { "#state": "state" },
                ExpressionAttributeValues: {
                  ":cancelled": "cancelled", ":expired": "expired", ":one": 1,
                  ":current": old.state, ":revision": old.revision,
                },
              },
            },
            ...participantIds(old).map((participant) => ({
              Delete: { TableName: table, Key: { pk: `USER#${participant}`, sk: "ACTIVE" } },
            })),
            outboxPut(old.id, `${operationId}-expired`, "match.cancelled", participantIds(old), cleanupAt, {
              reason: "presence-timeout",
            }),
          ] }));
        }
      }
    } else {
      await db.send(new TransactWriteCommand({ TransactItems: [{
        Delete: { TableName: table, Key: { pk: `USER#${userId}`, sk: "ACTIVE" } },
      }] }));
    }
  }

  const id = crypto.randomUUID();
  const code = generateCode();
  const createdAt = nowIso();
  const lobbyExpiresAt = new Date(Date.now() + lobbyMs).toISOString();
  const item = {
    pk: `MATCH#${id}`,
    sk: "META",
    id,
    state: "lobby",
    revision: 1,
    track: "multiplayer-race",
    rulesVersion: 1,
    inviteCode: code,
    hostUserId: userId,
    ready: { [userId]: false },
    presence: { [userId]: { lastSeenAt: createdAt, connected: false } },
    submissions: {},
    resultStatus: "none",
    lobbyExpiresAt,
    createdAt,
  };
  const payload = publicMatch(item, userId);
  await db.send(
    new TransactWriteCommand({
      TransactItems: [
        { Put: { TableName: table, Item: item, ConditionExpression: "attribute_not_exists(pk)" } },
        {
          Put: {
            TableName: table,
            Item: {
              pk: `INVITE#${hashCode(code)}`,
              sk: "META",
              matchId: id,
              expiresAt: lobbyExpiresAt,
              consumed: false,
              ttl: Math.floor(Date.parse(lobbyExpiresAt) / 1000) + 86400,
            },
            ConditionExpression: "attribute_not_exists(pk)",
          },
        },
        {
          Put: {
            TableName: table,
            Item: { pk: `USER#${userId}`, sk: "ACTIVE", matchId: id },
            ConditionExpression: "attribute_not_exists(pk)",
          },
        },
        outboxPut(id, operationId, "match.created", [userId], createdAt),
        operationPut(userId, operationId, mark, 201, payload),
      ],
    })
  );
  return response(201, payload);
}

async function joinMatch(userId, body, mark, requestId) {
  const code = normalizeCode(body.inviteCode);
  if (!code) return fail(422, "INVALID", "Convite inválido.", requestId);
  const invite = await getKey(`INVITE#${hashCode(code)}`, "META");
  if (!invite || invite.consumed || invite.expiresAt <= nowIso()) return fail(422, "INVITE_REJECTED", "Convite inválido.", requestId);
  const match = await getKey(`MATCH#${invite.matchId}`, "META");
  const guests = match ? guestIds(match) : [];
  if (
    !match
    || match.state !== "lobby"
    || match.hostUserId === userId
    || guests.includes(userId)
    || match.lobbyExpiresAt <= nowIso()
  ) {
    return fail(422, "INVITE_REJECTED", "Convite inválido.", requestId);
  }
  if (guests.length >= MAX_PARTICIPANTS - 1) return fail(409, "MATCH_FULL", "A sala já tem 4 jogadores.", requestId);
  const joinedAt = nowIso();
  const nextGuests = [...guests, userId];
  // O convite vale até a sala lotar ou a corrida começar.
  const full = nextGuests.length >= MAX_PARTICIPANTS - 1;
  const presence = { ...(match.presence || {}), [userId]: { lastSeenAt: joinedAt, connected: false } };
  const ready = { ...(match.ready || {}), [userId]: false };
  const payload = publicMatch({ ...match, guestUserIds: nextGuests, presence, ready, revision: match.revision + 1 }, userId);
  const inviteGuard = {
    TableName: table,
    Key: { pk: invite.pk, sk: "META" },
    ConditionExpression: "consumed = :no AND expiresAt > :now",
  };
  await db.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Update: {
            TableName: table,
            Key: { pk: match.pk, sk: "META" },
            UpdateExpression: "SET guestUserIds = :guests, presence = :presence, ready = :ready, revision = revision + :one",
            ConditionExpression: "#state = :lobby AND revision = :revision AND hostUserId <> :user AND lobbyExpiresAt > :now",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: {
              ":guests": nextGuests, ":presence": presence, ":ready": ready, ":user": userId,
              ":one": 1, ":lobby": "lobby", ":now": joinedAt, ":revision": match.revision,
            },
          },
        },
        full
          ? {
            Update: {
              ...inviteGuard,
              UpdateExpression: "SET consumed = :yes",
              ExpressionAttributeValues: { ":yes": true, ":no": false, ":now": joinedAt },
            },
          }
          : { ConditionCheck: { ...inviteGuard, ExpressionAttributeValues: { ":no": false, ":now": joinedAt } } },
        {
          Put: {
            TableName: table,
            Item: { pk: `USER#${userId}`, sk: "ACTIVE", matchId: match.id },
            ConditionExpression: "attribute_not_exists(pk)",
          },
        },
        outboxPut(match.id, body.operationId, "match.joined", [match.hostUserId, ...nextGuests], joinedAt),
        operationPut(userId, body.operationId, mark, 200, payload),
      ],
    })
  );
  return response(200, payload);
}

async function heartbeatMatch(userId, match, body, requestId) {
  const settled = await settleIfExpired(match);
  if (settled.state !== "lobby" && settled.state !== "running") {
    return response(200, publicMatch(settled, userId));
  }
  match = settled;
  if (match.state !== "lobby" && match.state !== "running") {
    return fail(409, "MATCH_CLOSED", "A partida já foi encerrada.", requestId);
  }
  const connected = body.connected === true;
  const presence = { lastSeenAt: nowIso(), connected };
  const names = { "#presence": "presence", "#user": userId, "#state": "state" };
  const values = { ":presence": presence, ":lobby": "lobby", ":running": "running" };
  const setExpressions = ["#presence.#user = :presence"];
  values[":one"] = 1;
  values[":revision"] = match.revision;
  if (match.state === "lobby" && !connected) {
    names["#ready"] = "ready";
    setExpressions.push("#ready.#user = :notReady");
    values[":notReady"] = false;
  }
  const update = `SET ${setExpressions.join(", ")} ADD revision :one`;
  await db.send(new UpdateCommand({
    TableName: table,
    Key: { pk: match.pk, sk: "META" },
    UpdateExpression: update,
    ConditionExpression: "(#state = :lobby OR #state = :running) AND revision = :revision",
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  }));
  const next = {
    ...match,
    revision: match.revision + 1,
    presence: { ...(match.presence || {}), [userId]: presence },
    ready: match.state === "lobby" && !connected
      ? { ...(match.ready || {}), [userId]: false }
      : match.ready,
  };
  return response(200, publicMatch(next, userId));
}

/**
 * Marca o jogador como pronto (conectado à malha WebRTC). A largada só acontece
 * quando o anfitrião pede `start`: convidados sem presença recente saem da sala e
 * todos os restantes (2 a 4) precisam estar prontos e conectados.
 */
async function markReady(userId, match, body, mark, requestId) {
  if (match.state !== "lobby" || match.lobbyExpiresAt <= nowIso()) {
    return fail(409, "MATCH_CLOSED", "A partida não está aguardando largada.", requestId);
  }
  const startRequested = body.start === true;
  if (startRequested && userId !== match.hostUserId) {
    return fail(403, "NOT_HOST", "Só o anfitrião inicia a corrida.", requestId);
  }
  const readyAt = nowIso();
  const presence = {
    ...(match.presence || {}),
    [userId]: { lastSeenAt: readyAt, connected: true },
  };
  const ready = { ...(match.ready || {}), [userId]: true };
  let guests = guestIds(match);
  let dropped = [];
  if (startRequested) {
    const view = { ...match, presence };
    const nowMs = Date.parse(readyAt);
    dropped = guests.filter((id) => !presenceFresh(view, id, nowMs));
    guests = guests.filter((id) => !dropped.includes(id));
    const racers = [match.hostUserId, ...guests];
    const allSet = racers.every((id) => ready[id] && presence[id]?.connected);
    if (racers.length < MIN_PARTICIPANTS || !allSet) {
      return fail(409, "MATCH_NOT_READY", "Nem todos os jogadores da sala estão prontos.", requestId);
    }
  }
  const next = {
    ...match,
    presence,
    ready,
    guestUserIds: guests,
    state: startRequested ? "running" : "lobby",
    startedAt: startRequested ? readyAt : match.startedAt,
    revision: match.revision + 1,
  };
  const payload = publicMatch(next, userId);
  const items = [
    {
      Update: {
        TableName: table,
        Key: { pk: match.pk, sk: "META" },
        UpdateExpression: "SET ready = :ready, presence = :presence, guestUserIds = :guests, #state = :state, startedAt = :startedAt, revision = revision + :one REMOVE guestUserId",
        ConditionExpression: "#state = :lobby AND revision = :revision AND lobbyExpiresAt > :now",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: {
          ":ready": ready,
          ":presence": presence,
          ":guests": guests,
          ":state": next.state,
          ":startedAt": next.startedAt || null,
          ":one": 1,
          ":lobby": "lobby",
          ":revision": match.revision,
          ":now": readyAt,
        },
      },
    },
    ...dropped.map((id) => releaseActive(id, match.id)),
    outboxPut(
      match.id,
      body.operationId,
      startRequested ? "match.started" : "match.ready",
      participantIds(next),
      readyAt,
      dropped.length ? { droppedUserIds: dropped } : {},
    ),
    operationPut(userId, body.operationId, mark, 200, payload),
  ];
  if (startRequested) {
    items.push({
      Update: {
        TableName: table,
        Key: { pk: `INVITE#${hashCode(match.inviteCode)}`, sk: "META" },
        UpdateExpression: "SET consumed = :yes",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":yes": true },
      },
    });
  }
  await db.send(new TransactWriteCommand({ TransactItems: items }));
  return response(200, payload);
}

/** Convidado saindo do lobby: só ele deixa a sala, que continua aberta para os demais. */
async function leaveLobbyAsGuest(userId, match, opId, mark) {
  const leftAt = nowIso();
  const guests = guestIds(match).filter((id) => id !== userId);
  const ready = { ...(match.ready || {}) };
  const presence = { ...(match.presence || {}) };
  delete ready[userId];
  delete presence[userId];
  const next = { ...match, guestUserId: null, guestUserIds: guests, ready, presence, revision: match.revision + 1 };
  const payload = publicMatch(next, userId);
  await db.send(new TransactWriteCommand({ TransactItems: [
    {
      Update: {
        TableName: table,
        Key: { pk: match.pk, sk: "META" },
        UpdateExpression: "SET guestUserIds = :guests, ready = :ready, presence = :presence, revision = revision + :one REMOVE guestUserId",
        ConditionExpression: "#state = :lobby AND revision = :revision",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: {
          ":guests": guests, ":ready": ready, ":presence": presence,
          ":one": 1, ":lobby": "lobby", ":revision": match.revision,
        },
      },
    },
    releaseActive(userId, match.id),
    {
      // Uma vaga abriu: o convite volta a valer (até a validade original).
      Update: {
        TableName: table,
        Key: { pk: `INVITE#${hashCode(match.inviteCode)}`, sk: "META" },
        UpdateExpression: "SET consumed = :no",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":no": false },
      },
    },
    outboxPut(match.id, opId, "match.left", [match.hostUserId, ...guests, userId], leftAt, { userId }),
    operationPut(userId, opId, mark, 200, payload),
  ] }));
  return response(200, payload);
}

/**
 * Saída durante corrida com 3 ou 4 jogadores: quem sai vira DNF registrado pelo
 * servidor e a corrida segue. Se era a última submissão pendente, a partida fecha.
 */
async function departRace(userId, match, opId, mark) {
  const leftAt = nowIso();
  const departed = [...new Set([...departedIds(match), userId])];
  const submissions = { ...(match.submissions || {}) };
  if (!submissions[userId]) {
    submissions[userId] = { result: { rawTimeMs: null, credits: 0, dnf: true }, departed: true, submittedAt: leftAt };
  }
  const view = { ...match, departedUserIds: departed };
  if (participantIds(match).every((id) => submissions[id])) {
    return finishWithSubmissions(userId, view, submissions, opId, mark, [releaseActive(userId, match.id)]);
  }
  const next = { ...view, submissions, resultStatus: "pending", revision: match.revision + 1 };
  const payload = publicMatch(next, userId);
  await db.send(new TransactWriteCommand({ TransactItems: [
    {
      Update: {
        TableName: table,
        Key: { pk: match.pk, sk: "META" },
        UpdateExpression: "SET departedUserIds = :departed, submissions = :submissions, resultStatus = :pending, revision = revision + :one",
        ConditionExpression: "#state = :running AND revision = :revision",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: {
          ":departed": departed, ":submissions": submissions, ":pending": "pending",
          ":one": 1, ":running": "running", ":revision": match.revision,
        },
      },
    },
    releaseActive(userId, match.id),
    outboxPut(match.id, opId, "match.left", participantIds(match), leftAt, { userId }),
    operationPut(userId, opId, mark, 200, payload),
  ] }));
  return response(200, payload);
}

async function leaveMatch(userId, match, opId, mark, requestId) {
  if (match.state !== "lobby" && match.state !== "running") {
    return fail(409, "MATCH_CLOSED", "A partida já foi encerrada.", requestId);
  }
  const participants = participantIds(match);
  if (match.state === "lobby" && userId !== match.hostUserId) return leaveLobbyAsGuest(userId, match, opId, mark);

  // A janela inicial cancela a corrida inteira, independentemente do número
  // de participantes. Depois dela, uma saída em 3/4 jogadores vira DNF.
  const beforeStart = match.state === "lobby";
  const cancelled = beforeStart || earlyAbandon(match);
  if (match.state === "running" && participants.length > 2 && !cancelled) {
    return departRace(userId, match, opId, mark);
  }
  const finishedAt = nowIso();
  const result = cancelled
    ? null
    : { winnerUserId: participants.find((id) => id !== userId) || null, reason: "abandon", finishedAt };
  const nextState = cancelled ? "cancelled" : "finished";
  const resultStatus = cancelled ? "cancelled" : "confirmed";
  const payload = publicMatch({
    ...match, state: nextState, result, resultStatus, revision: match.revision + 1,
  }, userId);
  const holders = participants.filter((id) => !departedIds(match).includes(id));
  const items = [
    {
      Update: {
        TableName: table,
        Key: { pk: match.pk, sk: "META" },
        UpdateExpression: "SET #state = :state, #result = :result, resultStatus = :resultStatus, finishedAt = :at, revision = revision + :one",
        ConditionExpression: "#state = :current AND revision = :revision",
        ExpressionAttributeNames: { "#state": "state", "#result": "result" },
        ExpressionAttributeValues: {
          ":state": nextState,
          ":result": result,
          ":resultStatus": resultStatus,
          ":at": finishedAt,
          ":one": 1,
          ":current": match.state,
          ":revision": match.revision,
        },
      },
    },
    ...holders.map((participant) => releaseActive(participant, match.id)),
    {
      Update: {
        TableName: table,
        Key: { pk: `INVITE#${hashCode(match.inviteCode)}`, sk: "META" },
        UpdateExpression: "SET consumed = :yes",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":yes": true },
      },
    },
    outboxPut(
      match.id,
      opId,
      cancelled ? "match.cancelled" : "match.finished",
      participants,
      finishedAt,
      { winnerUserId: result?.winnerUserId || null, reason: result?.reason || (beforeStart ? "cancelled" : "early-abandon") },
    ),
    operationPut(userId, opId, mark, 200, payload),
  ];
  if (!cancelled) {
    for (const participant of participants) {
      items.push({
        Put: {
          TableName: table,
          Item: {
            pk: `USER#${participant}`,
            sk: `RESULT#${finishedAt}#${match.id}`,
            matchId: match.id,
            at: finishedAt,
            result,
            resultStatus,
          },
          ConditionExpression: "attribute_not_exists(pk)",
        },
      });
    }
  }
  await db.send(new TransactWriteCommand({ TransactItems: items }));
  return response(200, payload);
}

async function recoverMatch(userId, match, opId, mark, requestId) {
  if (match.state !== "lobby" && match.state !== "running") {
    return response(200, publicMatch(match, userId));
  }
  const others = participantIds(match).filter((id) => id !== userId);
  if (others.some((id) => presenceFresh(match, id))) {
    return fail(409, "MATCH_ACTIVE", "Outro participante ainda possui presença válida.", requestId);
  }
  if (match.state === "lobby") {
    return leaveMatch(userId, match, opId, mark, requestId);
  }
  if (!others.length || !awardDisconnectAllowed(match, userId)) {
    return fail(409, "MATCH_ACTIVE", "Outro participante ainda possui presença válida.", requestId);
  }
  // Quem terminou antes de sumir já está no placar: a classificação sai pelo finish.
  if (others.some((id) => match.submissions?.[id] && !match.submissions[id].departed)) {
    return fail(409, "MATCH_ACTIVE", "Há resultados enviados aguardando a sua confirmação.", requestId);
  }

  const finishedAt = nowIso();
  const cancelled = earlyAbandon(match);
  const result = cancelled ? null : { winnerUserId: userId, reason: "abandon", finishedAt, rawTimeMs: null };
  const resultStatus = cancelled ? "cancelled" : "confirmed";
  const next = {
    ...match,
    state: cancelled ? "cancelled" : "finished",
    result,
    resultStatus,
    revision: match.revision + 1,
  };
  const payload = publicMatch(next, userId);
  const absentOthers = others.filter((id) => !departedIds(match).includes(id));
  const names = { "#state": "state", "#result": "result" };
  const cutoffConditions = absentOthers.map((id, index) => {
    names[`#other${index}`] = id;
    return `presence.#other${index}.lastSeenAt < :cutoff`;
  });
  const holders = participantIds(match).filter((id) => !departedIds(match).includes(id));
  await db.send(new TransactWriteCommand({ TransactItems: [
    {
      Update: {
        TableName: table,
        Key: { pk: match.pk, sk: "META" },
        UpdateExpression: "SET #state = :next, #result = :result, resultStatus = :status, finishedAt = :at, revision = revision + :one",
        ConditionExpression: ["#state = :running AND revision = :revision", ...cutoffConditions].join(" AND "),
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: {
          ":next": next.state, ":running": "running", ":result": result,
          ":status": resultStatus, ":at": finishedAt, ":one": 1,
          ":revision": match.revision,
          ":cutoff": new Date(Date.now() - PRESENCE_LEASE_MS).toISOString(),
        },
      },
    },
    ...(cancelled
      ? [
        ...holders.map((participant) => ({
          Delete: { TableName: table, Key: { pk: `USER#${participant}`, sk: "ACTIVE" } },
        })),
        outboxPut(match.id, opId, "match.cancelled", participantIds(match), finishedAt, { reason: "early-abandon" }),
      ]
      : closingItems(match, result, resultStatus, finishedAt, opId, { winnerUserId: userId, reason: "abandon" })),
    operationPut(userId, opId, mark, 200, payload),
  ] }));
  return response(200, payload);
}

async function awardDisconnect(userId, match, opId, mark, requestId) {
  return recoverMatch(userId, match, opId, mark, requestId);
}

/** Observações do jogador sobre cada rival; aceita o `observedOpponent` dos clientes 1v1. */
function readObservations(body, others) {
  const raw = body.observed && typeof body.observed === "object" && !Array.isArray(body.observed)
    ? body.observed
    : others.length === 1 && body.observedOpponent ? { [others[0]]: body.observedOpponent } : null;
  if (!raw || Object.keys(raw).some((id) => !others.includes(id))) return null;
  const observed = {};
  for (const id of others) {
    const value = normalizeParticipant(raw[id]);
    if (!value) return null;
    observed[id] = value;
  }
  return observed;
}

async function finishMatch(userId, match, body, mark, requestId) {
  if (body.disconnect === true) return awardDisconnect(userId, match, body.operationId, mark, requestId);
  if (match.state === "finished") return response(200, publicMatch(match, userId));
  const participants = participantIds(match);
  if (match.state !== "running" || participants.length < MIN_PARTICIPANTS || departedIds(match).includes(userId)) {
    return fail(409, "MATCH_CLOSED", "A partida não está em andamento.", requestId);
  }
  const ownResult = normalizeParticipant(body.result);
  const observed = readObservations(body, participants.filter((id) => id !== userId));
  if (!ownResult || !observed) {
    return fail(422, "INVALID_RESULT", "Resultado próprio ou confirmação dos adversários inválido.", requestId);
  }
  const serverElapsedMs = Date.now() - Date.parse(match.startedAt || "");
  if (!ownResult.dnf && (!Number.isFinite(serverElapsedMs) || ownResult.rawTimeMs > serverElapsedMs + 2_500)) {
    return fail(422, "IMPOSSIBLE_TIME", "Tempo incompatível com o início registrado da corrida.", requestId);
  }
  if (match.submissions?.[userId]) {
    return response(200, publicMatch(match, userId));
  }
  const submittedAt = nowIso();
  const submissions = {
    ...(match.submissions || {}),
    [userId]: { result: ownResult, observed, submittedAt },
  };
  const complete = participants.every((participant) => submissions[participant]);
  if (complete) return finishWithSubmissions(userId, match, submissions, body.operationId, mark);

  const next = { ...match, submissions, resultStatus: "pending", revision: match.revision + 1 };
  const payload = publicMatch(next, userId);
  await db.send(new TransactWriteCommand({ TransactItems: [
    {
      Update: {
        TableName: table,
        Key: { pk: match.pk, sk: "META" },
        UpdateExpression: "SET submissions = :submissions, resultStatus = :pending, revision = revision + :one",
        ConditionExpression: "#state = :running AND revision = :revision",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: {
          ":submissions": submissions, ":pending": "pending", ":one": 1,
          ":running": "running", ":revision": match.revision,
        },
      },
    },
    operationPut(userId, body.operationId, mark, 200, payload),
  ] }));
  return response(200, payload);
}

/** Todas as submissões chegaram: confirma por consenso ou marca a disputa. */
async function finishWithSubmissions(userId, match, submissions, opId, mark, extraItems = []) {
  const participants = participantIds(match);
  const { agreed, results } = resolveStandings(submissions, participants);
  const finishedAt = nowIso();
  const calculated = agreed ? buildRaceResult(results, participants, finishedAt) : null;
  const confirmed = Boolean(calculated?.result);
  const result = confirmed ? calculated.result : { winnerUserId: null, reason: "disputed", finishedAt };
  const resultStatus = confirmed ? "confirmed" : "disputed";
  const departed = departedIds(match);
  const next = {
    ...match, submissions, state: "finished", result, resultStatus, revision: match.revision + 1,
  };
  const payload = publicMatch(next, userId);
  await db.send(new TransactWriteCommand({ TransactItems: [
    {
      Update: {
        TableName: table,
        Key: { pk: match.pk, sk: "META" },
        UpdateExpression: "SET submissions = :submissions, departedUserIds = :departed, #state = :finished, #result = :result, resultStatus = :resultStatus, finishedAt = :at, revision = revision + :one",
        ConditionExpression: "#state = :running AND revision = :revision",
        ExpressionAttributeNames: { "#state": "state", "#result": "result" },
        ExpressionAttributeValues: {
          ":submissions": submissions, ":departed": departed, ":finished": "finished", ":running": "running",
          ":result": result, ":resultStatus": resultStatus, ":at": finishedAt,
          ":one": 1, ":revision": match.revision,
        },
      },
    },
    ...closingItems(match, result, resultStatus, finishedAt, opId, {
      winnerUserId: result.winnerUserId, reason: result.reason, resultStatus,
    }),
    operationPut(userId, opId, mark, 200, payload),
    ...extraItems,
  ] }));
  return response(200, payload);
}
