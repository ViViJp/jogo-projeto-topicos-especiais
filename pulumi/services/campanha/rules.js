const crypto = require("crypto");

const stages = ["esgoto", "industrial", "meio-urbano", "corporativo", "topo"];
const phasesByStage = {
  esgoto: ["fase1"],
  industrial: ["fase2-intro", "fase2"],
  "meio-urbano": ["fase3"],
  corporativo: ["fase4"],
  topo: ["fase5"],
};
const implants = ["pernas", "bracos", "olhos", "propulsores"];
const memories = ["quem-alex-era", "rua-voz", "amigos", "familia"];
const removals = ["propulsores", "olhos", "bracos", "pernas"];
const ascentImplants = {
  esgoto: 0,
  industrial: 1,
  "meio-urbano": 2,
  corporativo: 3,
  topo: 4,
};

function prefix(list, catalog, count) {
  return Array.isArray(list) && list.length === count && list.every((item, index) => item === catalog[index]);
}

function creditIds(prefix, count) {
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`${prefix}${String(index + 1).padStart(2, "0")}`, 10])
  );
}

// Valor 10 é o que os runtimes das fases 1–5 gravam ao coletar. Créditos da pista
// multiplayer não entram no save da campanha.
const campaignCredits = {
  ...creditIds("f1-risk-", 15),
  "f1-safe-01": 10,
  ...creditIds("f2-risk-", 12),
  ...creditIds("f3-risk-", 18),
  ...creditIds("f4-normal-", 4),
  ...creditIds("f4-risk-", 16),
  ...creditIds("f5-normal-", 6),
  ...creditIds("f5-risk-", 24),
};

function creditStage(id) {
  const phase = Number(id.slice(1, 2));
  return stages[phase - 1];
}

function validateCredits(state) {
  const credits = state?.credits;
  if (!credits || !Array.isArray(credits.consolidatedIds)) return "créditos ausentes";
  if (!Number.isInteger(credits.total) || credits.total < 0) return "total de créditos inválido";
  const ids = credits.consolidatedIds;
  if (ids.some((id) => typeof id !== "string" || !id)) return "identificador de crédito inválido";
  if (new Set(ids).size !== ids.length) return "crédito consolidado repetido";
  const reached = state.phase === "ascent" ? stages.indexOf(state.stageId) : stages.length - 1;
  let sum = 0;
  for (const id of ids) {
    const value = campaignCredits[id];
    if (value === undefined) return "crédito inexistente no mapa";
    if (stages.indexOf(creditStage(id)) > reached) return "crédito de fase ainda não alcançada";
    sum += value;
  }
  if (credits.total !== sum) return "total incoerente com os créditos";
  return "";
}

function validateDescent(state, expectedChain) {
  const descent = state.descent;
  if (!descent || typeof descent !== "object") return "descida ausente";
  if (!prefix(descent.removals, removals, descent.removals?.length || 0)) return "ordem de retirada inválida";
  if (!prefix(descent.memories, memories, descent.removals.length)) return "memórias fora da ordem das retiradas";
  if (descent.memories.length !== descent.removals.length) return "memória e retirada divergem";
  const pending = descent.pendingMemory;
  if (pending !== null && (!memories.includes(pending) || descent.memories.includes(pending))) {
    return "memória pendente inválida";
  }
  if ((expectedChain === "broken" || expectedChain === "complete") && pending !== null) {
    return "memória pendente depois do fim da cadeia";
  }
  if (descent.chainStatus !== expectedChain) return "estado da cadeia inválido";
  if (expectedChain === "inactive") {
    if (descent.removals.length || descent.memories.length || pending !== null || descent.step !== null) {
      return "descida durante a subida";
    }
    return "";
  }
  const remaining = implants.filter((implant) => !descent.removals.includes(implant));
  if (!sameList(state.implants, remaining)) return "implantes restantes incoerentes com as retiradas";
  return "";
}

function sameList(left, right) {
  return Array.isArray(left) && left.length === right.length && left.every((item, index) => item === right[index]);
}

function validateState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return "state ausente";
  if (Object.prototype.hasOwnProperty.call(state, "progress")) return "state.progress não é uma representação canônica";
  for (const key of ["phase", "stageId", "credits", "implants", "bodyState", "descent", "gateChoice", "ending"]) {
    if (state[key] === undefined) return `state.${key} ausente`;
  }
  if (!["ascent", "descent", "epilogue", "ending"].includes(state.phase)) return "fase inválida";
  if (!stages.includes(state.stageId)) return "setor inválido";
  if (state.phaseId !== undefined && state.phaseId !== null) {
    const allowed = phasesByStage[state.stageId] || [];
    if (!allowed.includes(state.phaseId)) return "identificador de fase inválido";
  }
  if (typeof state.checkpointId === "string" && state.checkpointId) {
    const [prefix, rawX, rawY] = state.checkpointId.split(":");
    const knownPhase = (phasesByStage[state.stageId] || []).includes(prefix);
    if (knownPhase && state.phaseId && prefix !== state.phaseId) return "checkpoint de outra fase";
    if (knownPhase && state.resumePoint?.kind === "checkpoint") {
      if (Number(rawX) !== state.resumePoint.x || Number(rawY) !== state.resumePoint.y) {
        return "checkpoint incompatível com a posição";
      }
    }
  }
  if (state.checkpointId !== null && (typeof state.checkpointId !== "string" || !state.checkpointId)) {
    return "checkpoint inválido";
  }
  if (!state.resumePoint || typeof state.resumePoint !== "object" || typeof state.resumePoint.kind !== "string") {
    return "ponto de retomada inválido";
  }
  if (state.resumePoint.kind === "checkpoint") {
    if (!state.checkpointId || !Number.isFinite(state.resumePoint.x) || !Number.isFinite(state.resumePoint.y)) {
      return "checkpoint sem posição de retomada";
    }
  }
  if (state.preGateSnapshot !== null && state.preGateSnapshot !== undefined) {
    if (state.preGateSnapshot?.preGateSnapshot) return "snapshot pré-Portão recursivo";
    const snapshotProblem = validateState({ ...state.preGateSnapshot, preGateSnapshot: null });
    if (snapshotProblem) return `snapshot pré-Portão inválido: ${snapshotProblem}`;
    if (
      state.preGateSnapshot.phase !== "ascent" ||
      state.preGateSnapshot.stageId !== "topo" ||
      state.preGateSnapshot.gateChoice !== null ||
      state.preGateSnapshot.ending !== null
    ) {
      return "snapshot pré-Portão fora do Portão";
    }
  }
  const credits = validateCredits(state);
  if (credits) return credits;

  if (state.phase === "ascent") {
    const count = ascentImplants[state.stageId];
    if (!prefix(state.implants, implants, count)) return "ordem de implantes inválida";
    if (state.gateChoice !== null || state.ending !== null) return "ascensão com final já escolhido";
    if (state.bodyState !== (count === 0 ? "original-human" : "implanted")) return "corpo incoerente com os implantes";
    return validateDescent(state, "inactive");
  }

  if (state.phase === "descent") {
    if (state.gateChoice !== "descida" || state.ending !== null) return "descida sem a recusa do Portão";
    const chain = state.descent?.chainStatus;
    if (!["active", "broken", "complete"].includes(chain)) return "estado da cadeia inválido";
    const problem = validateDescent(state, chain);
    if (problem) return problem;
    const body = state.implants.length === 0 ? "bioprinted" : "implanted";
    if (state.bodyState !== body) return "corpo incoerente com a descida";
    return "";
  }

  if (state.phase === "epilogue") {
    if (state.ending !== null || state.gateChoice !== "descida" || state.descent?.pendingMemory !== null) {
      return "epílogo inválido";
    }
    const chain = state.descent?.chainStatus;
    if (chain !== "complete" && chain !== "broken") return "epílogo com cadeia incoerente";
    if (chain === "complete" && state.stageId !== "esgoto") return "epílogo inválido";
    const problem = validateDescent(state, chain);
    if (problem) return problem;
    const body = state.implants.length === 0 ? "bioprinted" : "implanted";
    if (state.bodyState !== body) return "corpo incoerente com o epílogo";
    return "";
  }

  if (state.ending === "chrome") {
    if (state.gateChoice !== "chrome" || state.bodyState !== "chrome" || !sameList(state.implants, implants)) {
      return "final Chrome incoerente";
    }
    return validateDescent(state, "inactive");
  }
  if (state.ending === "flesh") {
    if (state.gateChoice !== "descida" || state.descent?.chainStatus !== "complete") {
      return "final Flesh sem a descida concluída";
    }
    if (!prefix(state.descent?.removals, removals, 4) || state.descent?.memories?.length !== 4) {
      return "final Flesh sem as quatro retiradas";
    }
    if (state.bodyState !== "bioprinted" || state.implants.length !== 0) return "final Flesh incoerente";
    return validateDescent(state, "complete");
  }
  if (state.ending === "hollow") {
    if (state.gateChoice !== "descida" || state.descent?.chainStatus !== "broken") {
      return "final Hollow sem cadeia quebrada";
    }
    return validateDescent(state, "broken");
  }
  return "final inválido";
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce((acc, key) => {
        acc[key] = stable(value[key]);
        return acc;
      }, {});
  }
  return value;
}

const phaseOrder = { ascent: 0, descent: 1, epilogue: 2, ending: 3 };

function listGrows(previous, next) {
  return (
    Array.isArray(previous) &&
    Array.isArray(next) &&
    next.length >= previous.length &&
    previous.every((item, index) => next[index] === item)
  );
}

function validateTransition(previous, next) {
  if (!previous || !next) return "transição ausente";
  if (phaseOrder[next.phase] < phaseOrder[previous.phase]) return "fase regrediu";
  if (next.phase === "epilogue" && previous.phase !== "descent" && previous.phase !== "epilogue") {
    return "epílogo sem descida";
  }
  if (next.ending === "chrome") {
    if (previous.phase !== "ascent" && previous.phase !== "ending") return "Chrome sem a subida";
    if (previous.phase === "ascent") {
      const atGate = previous.stageId === "topo" && previous.implants.length === implants.length;
      if (!atGate || next.stageId !== "topo") return "Chrome sem chegar ao Portão";
    }
  }
  if (next.ending && next.ending !== "chrome" && previous.phase === "ascent") {
    return "final da descida sem a descida";
  }

  const from = stages.indexOf(previous.stageId);
  const to = stages.indexOf(next.stageId);
  if (previous.phase === "ascent" && next.phase === "ascent" && (to < from || to > from + 1)) {
    return "setor da subida inválido";
  }
  if (previous.phase === "ascent" && next.phase === "descent" && (previous.stageId !== "topo" || next.stageId !== "topo")) {
    return "descida fora do topo";
  }
  const descending = previous.phase === "descent"
    && (next.phase === "descent" || next.phase === "epilogue" || next.phase === "ending");
  if (descending && (to > from || from - to > 1)) return "setor da descida inválido";
  if (previous.phase === "ascent" && next.phase !== "descent") {
    if (!listGrows(previous.implants, next.implants)) return "implante removido na subida";
    if (next.implants.length > previous.implants.length + 1) return "implantes pulados";
  }

  const previousRemovals = previous.descent?.removals || [];
  const nextRemovals = next.descent?.removals || [];
  if (!listGrows(previousRemovals, nextRemovals)) return "retirada desfeita";
  if (nextRemovals.length > previousRemovals.length + 1) return "retiradas puladas";
  if (next.stageId === previous.stageId && previous.checkpointId && next.checkpointId === null) {
    return "checkpoint apagado";
  }
  if (previous.gateChoice && next.gateChoice !== previous.gateChoice) return "escolha do Portão alterada";
  if (previous.ending && next.ending !== previous.ending) return "final alterado";
  const previousIds = previous.credits?.consolidatedIds || [];
  const nextIds = next.credits?.consolidatedIds || [];
  if (!listGrows(previousIds, nextIds)) return "crédito consolidado removido";
  if ((next.credits?.total ?? 0) < (previous.credits?.total ?? 0)) return "total de créditos diminuiu";
  return "";
}

function restoreGateState(state) {
  const snapshot = state?.preGateSnapshot;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  const preserved = { ...snapshot, preGateSnapshot: null };
  return { ...preserved, preGateSnapshot: preserved };
}

function fingerprint(payload) {
  return crypto.createHash("sha256").update(JSON.stringify(stable(payload))).digest("hex");
}

module.exports = { validateState, validateTransition, fingerprint, restoreGateState, implants, memories };
