const assert = require("assert");
const { validateState, restoreGateState } = require("../../../pulumi/services/campanha/rules");
const { toApiState, fromApiState, sameProgress } = require("./campaign-state");

function save(extra) {
  return {
    version: 1,
    currentPhaseId: "fase1",
    checkpoint: { x: 12, y: 4, consolidatedCreditIds: ["f1-risk-01", "mp-credit-1", "f1-risk-01"] },
    wallet: 30,
    abilities: { legs: false, arms: false, eyes: false, thrusters: false },
    descentState: {
      active: false,
      brokenChain: false,
      epiloguePending: false,
      currentStep: 0,
      recoveredFragmentIds: [],
      retryUsedPhaseIds: [],
      pendingRemoval: null,
    },
    preGateSave: null,
    endingReached: null,
    ...extra,
  };
}

for (const sample of [
  save(),
  save({ currentPhaseId: "fase3", abilities: { legs: true, arms: true, eyes: false, thrusters: false } }),
  save({ endingReached: "chrome" }),
  save({ endingReached: "flesh" }),
  save({ endingReached: "hollow" }),
]) {
  const state = toApiState(sample);
  assert.equal(validateState(state), "", JSON.stringify(state));
  assert.equal(state.credits.consolidatedIds.includes("mp-credit-1"), false);
  assert.equal(fromApiState(state).checkpoint.x, 12);
  assert.equal(Object.prototype.hasOwnProperty.call(state, "progress"), false);
  assert.equal(validateState(toApiState(fromApiState(state))), "");
}

const preGate = save({ currentPhaseId: "fase5", abilities: { legs: true, arms: true, eyes: true, thrusters: true } });
const withSnapshot = toApiState(save({ currentPhaseId: "fase5", preGateSave: preGate }));
assert.equal(withSnapshot.preGateSnapshot.phase, "ascent");
assert.equal(validateState(withSnapshot.preGateSnapshot), "");

const descent = save({
  currentPhaseId: "fase4",
  abilities: { legs: true, arms: true, eyes: true, thrusters: false },
  descentState: {
    active: true,
    brokenChain: false,
    epiloguePending: false,
    currentStep: 1,
    recoveredFragmentIds: ["glitch-topo-identidade", "glitch-corporativo-voz"],
    retryUsedPhaseIds: ["fase5"],
    pendingRemoval: "eyes",
  },
});
const descentState = toApiState(descent);
assert.equal(validateState(descentState), "");
const restoredDescent = fromApiState(descentState);
assert.equal(restoredDescent.descentState.currentStep, 1);
assert.deepEqual(restoredDescent.descentState.recoveredFragmentIds,
  ["glitch-topo-identidade"], "a nuvem só restaura memórias consolidadas");
assert.equal(restoredDescent.descentState.pendingRemoval, null);
assert.equal(descentState.descent.pendingMemory, null, "memória pendente não deve ser sincronizada");
assert.deepEqual(restoredDescent.descentState.retryUsedPhaseIds, ["fase5"]);

const tampered = {
  ...toApiState(save()),
  progress: save({
    wallet: 999,
    checkpoint: { x: 999, y: 999, consolidatedCreditIds: ["mp-credit-1"] },
    abilities: { legs: true, arms: true, eyes: true, thrusters: true },
  }),
};
const restoredTampered = fromApiState(tampered);
assert.equal(restoredTampered.wallet, 10);
assert.deepEqual(restoredTampered.checkpoint.consolidatedCreditIds, ["f1-risk-01"]);
assert.equal(restoredTampered.abilities.legs, false);

assert.equal(sameProgress(save(), save()), true);
assert.equal(sameProgress(save(), save({ wallet: 1 })), true);
assert.equal(sameProgress(save(), save({ checkpoint: { x: 13, y: 4, consolidatedCreditIds: ["f1-risk-01"] } })), false);

const abilitiesFor = {
  fase1: { legs: false, arms: false, eyes: false, thrusters: false },
  "fase2-intro": { legs: true, arms: false, eyes: false, thrusters: false },
  fase2: { legs: true, arms: false, eyes: false, thrusters: false },
  fase3: { legs: true, arms: true, eyes: false, thrusters: false },
  fase4: { legs: true, arms: true, eyes: true, thrusters: false },
  fase5: { legs: true, arms: true, eyes: true, thrusters: true },
};
for (const phaseId of Object.keys(abilitiesFor)) {
  for (const checkpoint of [
    { x: 0, y: 0, consolidatedCreditIds: ["f1-risk-01"] },
    { x: 40, y: 8, consolidatedCreditIds: ["f1-risk-01"] },
  ]) {
    const original = save({ currentPhaseId: phaseId, abilities: abilitiesFor[phaseId], checkpoint });
    const remote = toApiState(original);
    assert.equal(validateState(remote), "", `${phaseId} ${checkpoint.x}`);
    const restored = fromApiState(remote);
    assert.equal(restored.currentPhaseId, phaseId, `${phaseId} deve sobreviver à sincronização`);
    assert.equal(restored.checkpoint.x, checkpoint.x);
    assert.equal(restored.checkpoint.y, checkpoint.y);
    assert.equal(validateState(toApiState(restored)), "");
  }
}

const legacyIndustrial = toApiState(save({
  currentPhaseId: "fase2",
  abilities: abilitiesFor.fase2,
  checkpoint: { x: 40, y: 8, consolidatedCreditIds: ["f1-risk-01"] },
}));
delete legacyIndustrial.phaseId;
const legacyRestored = fromApiState(legacyIndustrial);
assert.equal(legacyRestored.currentPhaseId, "fase2", "checkpoint antigo ainda identifica a fase 2");
assert.equal(legacyRestored.checkpoint.x, 40);
assert.equal(legacyRestored.checkpoint.y, 8);

const mismatched = toApiState(save({
  currentPhaseId: "fase2",
  abilities: abilitiesFor.fase2,
  checkpoint: { x: 40, y: 8, consolidatedCreditIds: ["f1-risk-01"] },
}));
mismatched.phaseId = "fase2-intro";
assert.equal(validateState(mismatched), "checkpoint de outra fase");
const keptOnPhase2 = fromApiState(mismatched);
assert.equal(keptOnPhase2.currentPhaseId, "fase2");
assert.equal(keptOnPhase2.checkpoint.x, 40, "a coordenada não vai para o mapa de fase2-intro");
assert.equal(keptOnPhase2.checkpoint.y, 8);

const atGate = save({
  currentPhaseId: "fase5",
  abilities: abilitiesFor.fase5,
  endingReached: "chrome",
  preGateSave: save({ currentPhaseId: "fase5", abilities: abilitiesFor.fase5 }),
});
let remoteGate = toApiState(atGate);
assert.equal(validateState(remoteGate), "");
let restoredGate = restoreGateState(remoteGate);
assert.ok(restoredGate, "a primeira restauração devolve o Portão");
assert.equal(validateState(restoredGate), "");
assert.equal(restoredGate.preGateSnapshot.phase, "ascent");
assert.equal(restoredGate.preGateSnapshot.preGateSnapshot, null);
const interrupted = fromApiState(restoredGate);
assert.equal(interrupted.currentPhaseId, "fase5");
assert.ok(interrupted.preGateSave, "a resposta já traz o snapshot, sem outra sincronização");
restoredGate = restoreGateState(restoredGate);
assert.equal(fromApiState(restoredGate).currentPhaseId, "fase5");
assert.ok(fromApiState(restoredGate).preGateSave, "a segunda restauração continua possível");
assert.equal(restoreGateState(toApiState(save())), null);

console.log("campaign-state ok");
