/**
 * Desfecho do jogador. Com 3 ou 4 participantes usa a posição do placar do
 * servidor; no 1v1 segue o vencedor (empate quando não há).
 */
function outcomeFor(result, userId) {
  const standings = Array.isArray(result?.standings) ? result.standings : null;
  const own = standings?.find((entry) => entry.userId === userId);
  if (own && standings.length > 2) {
    if (own.place == null) return "DERROTA";
    if (own.place === 1) return result.winnerUserId === userId ? "VITÓRIA" : "EMPATE";
    if (own.place === standings.length) return "DERROTA";
    return `${own.place}º LUGAR`;
  }
  const winner = result?.winnerUserId ?? null;
  if (winner === null) return "EMPATE";
  return winner === userId ? "VITÓRIA" : "DERROTA";
}

function resultPanelCopy(match, userId) {
  const status = match?.resultStatus;
  if (!match || status === "none" || status === "pending") {
    return {
      title: "RESULTADO PROVISÓRIO",
      tone: "pending",
      detail: "Aguardando a classificação do servidor.",
    };
  }
  if (status === "disputed") {
    return {
      title: "CLASSIFICAÇÃO EM ANÁLISE",
      tone: "disputed",
      detail: "Os resultados enviados não coincidem.",
    };
  }
  if (status === "expired" || match.result?.reason === "inconclusive") {
    return {
      title: "SEM CLASSIFICAÇÃO",
      tone: "inconclusive",
      detail: "A partida terminou sem classificação definitiva.",
    };
  }
  if (status === "cancelled") {
    return {
      title: "PARTIDA CANCELADA",
      tone: "cancelled",
      detail: "O servidor não confirmou a vitória local.",
    };
  }
  const outcome = outcomeFor(match.result, userId);
  const suffix = match.result?.reason === "abandon" ? " — ABANDONO" : "";
  return {
    title: `${outcome}${suffix}`,
    tone: "confirmed",
    detail: "Classificação confirmada pelo servidor.",
  };
}

function historyVerdict(item, userId) {
  const winner = item.result?.winnerUserId ?? null;
  if (item.result?.reason === "inconclusive" || item.resultStatus === "expired") return "SEM CLASSIFICAÇÃO";
  if (item.resultStatus === "disputed") return "CLASSIFICAÇÃO PENDENTE";
  if (item.result?.reason === "abandon") {
    return `${winner === userId ? "VITÓRIA" : outcomeFor(item.result, userId)} — ABANDONO`;
  }
  return outcomeFor(item.result, userId);
}

function rematchGate(match) {
  if (!match || match.state === "lobby" || match.state === "running" || match.resultStatus === "pending" || match.resultStatus === "none") {
    return { allowed: false, reason: "CLASSIFICAÇÃO AINDA EM PROCESSAMENTO" };
  }
  if (match.state === "finished" || match.state === "cancelled") return { allowed: true, reason: "" };
  return { allowed: false, reason: "CLASSIFICAÇÃO AINDA EM PROCESSAMENTO" };
}

function appendHistory(seen, items) {
  const ids = new Set(seen);
  const next = [];
  for (const item of items) {
    if (!item?.matchId || ids.has(item.matchId)) continue;
    ids.add(item.matchId);
    next.push(item);
  }
  return { ids: [...ids], items: next };
}

/**
 * Código de convite que a tela pode mostrar. O backend só devolve inviteCode ao
 * anfitrião enquanto a partida está no lobby; em revanche nunca se reaproveita
 * o código da URL ou da partida anterior (já consumido).
 */
function inviteForMatch(match, context) {
  const own = typeof match?.inviteCode === "string" ? match.inviteCode : "";
  if (context?.rematch) return own;
  return own || context?.urlCode || "";
}

/** Parâmetros da URL: `room` só existe quando há um código válido. */
function matchLocation(inviteCode, matchId) {
  return { room: inviteCode || null, match: matchId };
}

module.exports = { appendHistory, historyVerdict, inviteForMatch, matchLocation, outcomeFor, rematchGate, resultPanelCopy };
