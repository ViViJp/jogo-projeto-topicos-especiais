const MAX_RACE_DURATION_MS = 10 * 60 * 1000;
const MAX_CREDITS = 20;
const MIN_RACE_DURATION_MS = 15 * 1000;
const CONFIRMATION_WAIT_MS = 60 * 1000;

function adjustedTime(entry) {
  return Math.max(0, entry.rawTimeMs - Math.min(entry.credits * 500, 10_000));
}

function normalizeParticipant(value) {
  if (!value || typeof value !== "object" || typeof value.dnf !== "boolean") return null;
  const credits = Number(value.credits);
  if (!Number.isInteger(credits) || credits < 0 || credits > MAX_CREDITS) return null;
  if (value.dnf) return { rawTimeMs: null, credits, dnf: true };
  const rawTimeMs = Number(value.rawTimeMs);
  if (!Number.isInteger(rawTimeMs) || rawTimeMs < MIN_RACE_DURATION_MS || rawTimeMs > MAX_RACE_DURATION_MS) return null;
  return { rawTimeMs, credits, dnf: false };
}

/** Dois DNFs concordam sem olhar créditos: o crédito de quem não terminou não pontua. */
function sameParticipant(left, right) {
  if (!left || !right || left.dnf !== right.dnf) return false;
  if (left.dnf) return true;
  return left.credits === right.credits && left.rawTimeMs === right.rawTimeMs;
}

/**
 * O que `observerId` declarou sobre `targetId`. Submissões 1v1 antigas trazem
 * `observedOpponent`; a saída registrada pelo servidor não observa ninguém.
 */
function observation(submission, targetId, participantIds) {
  if (!submission || submission.departed) return null;
  if (submission.observed && typeof submission.observed === "object") return submission.observed[targetId] || null;
  if (participantIds.length === 2) return submission.observedOpponent || null;
  return null;
}

function submissionsAgree(submissions, participantIds) {
  if (!participantIds.every((id) => submissions?.[id])) return false;
  return resolveStandings(submissions, participantIds).agreed;
}

/**
 * Resultado de cada participante a partir das submissões. Quem submeteu fala por
 * si; observadores precisam concordar entre si e com essa submissão. Quem não
 * submeteu (saiu depois de terminar, por exemplo) recebe o resultado observado
 * por todos, e vira DNF se não houver consenso.
 */
function resolveStandings(submissions, participantIds) {
  const results = {};
  let agreed = true;
  for (const targetId of participantIds) {
    const observers = participantIds
      .filter((id) => id !== targetId)
      .map((id) => observation(submissions?.[id], targetId, participantIds))
      .filter(Boolean)
      .map(normalizeParticipant);
    if (observers.some((value) => !value)) agreed = false;
    // A saída registrada pelo servidor não fala pelo jogador: vale o que os outros viram.
    const ownSubmission = submissions?.[targetId] && !submissions[targetId].departed ? submissions[targetId] : null;
    const own = ownSubmission ? normalizeParticipant(ownSubmission.result) : null;
    if (ownSubmission) {
      if (!own) return { agreed: false, results };
      if (observers.some((value) => value && !sameParticipant(value, own))) agreed = false;
      results[targetId] = own;
      continue;
    }
    const valid = observers.filter(Boolean);
    const consensus = valid.length > 0 && valid.every((value) => sameParticipant(value, valid[0]));
    results[targetId] = consensus ? valid[0] : { rawTimeMs: null, credits: 0, dnf: true };
  }
  return { agreed, results };
}

function compareStanding(left, right) {
  if (left.dnf !== right.dnf) return left.dnf ? 1 : -1;
  if (left.dnf) return 0;
  return left.adjustedTimeMs - right.adjustedTimeMs
    || right.credits - left.credits
    || left.rawTimeMs - right.rawTimeMs;
}

function buildRaceResult(submission, participantIds, finishedAt = new Date().toISOString()) {
  if (!submission || typeof submission !== "object" || Array.isArray(submission)) return { error: "resultado ausente" };
  const submittedIds = Object.keys(submission).sort();
  const expectedIds = [...participantIds].sort();
  if (submittedIds.length !== expectedIds.length || submittedIds.some((id, index) => id !== expectedIds[index])) {
    return { error: "participantes divergentes" };
  }
  const standings = [];
  for (const userId of participantIds) {
    const normalized = normalizeParticipant(submission[userId]);
    if (!normalized) return { error: "resultado de participante inválido" };
    standings.push({
      userId,
      ...normalized,
      adjustedTimeMs: normalized.dnf ? null : adjustedTime(normalized),
      place: null,
    });
  }
  standings.sort((left, right) => compareStanding(left, right) || left.userId.localeCompare(right.userId));
  // Empate perfeito divide a posição; DNF fica sem posição.
  standings.forEach((entry) => {
    entry.place = entry.dnf ? null : 1 + standings.filter((other) => compareStanding(other, entry) < 0).length;
  });
  const leaders = standings.filter((entry) => entry.place === 1);
  return {
    result: {
      winnerUserId: leaders.length === 1 ? leaders[0].userId : null,
      reason: "completed",
      finishedAt,
      standings,
    },
  };
}

/**
 * Fecha uma confirmação incompleta. Espera enquanto algum participante sem
 * submissão estiver presente. Com todos os ausentes confirmados, classifica pelo
 * que foi submetido/observado (abandono). Sem prova de ausência depois do prazo,
 * fica sem classificação.
 */
function incompleteConfirmation(submissions, participantIds, nowMs, context = {}) {
  if (!Array.isArray(participantIds) || participantIds.length < 2) return null;
  const present = participantIds.filter((id) => submissions?.[id]);
  const missing = participantIds.filter((id) => !submissions?.[id]);
  if (!present.length || !missing.length) return null;
  const submittedTimes = present
    .map((id) => Date.parse(submissions[id].submittedAt || ""))
    .filter(Number.isFinite);
  if (!submittedTimes.length) return null;
  const presence = context.presence || {};
  if (missing.some((id) => presence[id] === "present")) return null;
  const allAbsent = missing.every((id) => presence[id] === "absent");
  if (!allAbsent && nowMs < Math.min(...submittedTimes) + CONFIRMATION_WAIT_MS) return null;

  const finishedAt = new Date(nowMs).toISOString();
  const { agreed, results } = resolveStandings(submissions, participantIds);
  const built = buildRaceResult(results, participantIds, finishedAt);
  const confirmation = { missingConfirmation: true, unconfirmedUserId: missing[0], unconfirmedUserIds: missing };
  const nobodyFinished = !built.result || built.result.standings.every((entry) => entry.dnf);
  if (!allAbsent || !agreed || nobodyFinished) {
    return {
      result: {
        winnerUserId: null,
        reason: "inconclusive",
        finishedAt,
        ...confirmation,
        standings: built.result?.standings.map((entry) => ({ ...entry, place: null })) || [],
      },
      resultStatus: "expired",
    };
  }
  return {
    result: { ...built.result, reason: "abandon", ...confirmation },
    resultStatus: "confirmed",
  };
}

function disconnectOutcome(elapsedMs) {
  return {
    elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : null,
    reason: "abandon",
    rawTimeMs: null,
    resultStatus: "confirmed",
  };
}

module.exports = {
  CONFIRMATION_WAIT_MS,
  adjustedTime,
  buildRaceResult,
  incompleteConfirmation,
  normalizeParticipant,
  resolveStandings,
  sameParticipant,
  submissionsAgree,
  disconnectOutcome,
};
