import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { fileURLToPath, pathToFileURL } from "node:url";

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function load(relativePath, dependencies = {}, globals = {}) {
  const filename = path.join(project, relativePath);
  const source = fs.readFileSync(filename, "utf8")
    .replaceAll("import.meta.url", JSON.stringify(pathToFileURL(filename).href));
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: filename,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    module,
    exports: module.exports,
    require: (name) => {
      if (name in dependencies) return dependencies[name];
      throw new Error(`Dependência inesperada: ${name}`);
    },
    URL,
    ...globals,
  }, { filename });
  return module.exports;
}

class FakeButton {
  constructor(action) {
    this.dataset = { action };
    this.listeners = new Map();
    const classes = new Set();
    this.classList = {
      add: (value) => classes.add(value),
      remove: (value) => classes.delete(value),
      contains: (value) => classes.has(value),
    };
  }

  addEventListener(name, callback) { this.listeners.set(name, callback); }
  setPointerCapture() {}
  emit(name, pointerId) {
    this.listeners.get(name)?.({ pointerId, preventDefault() {} });
  }
}

const buttons = Object.fromEntries(
  ["jump", "slide", "attack", "scan", "dash", "pause", "confirm"].map((action) => [action, new FakeButton(action)]),
);
const root = {
  dataset: {},
  querySelectorAll(selector) {
    return selector === ".pressed"
      ? Object.values(buttons).filter((button) => button.classList.contains("pressed"))
      : Object.values(buttons);
  },
  querySelector(selector) {
    return buttons[selector.match(/data-action="([^"]+)"/)?.[1]];
  },
};
const { mobileControls } = load("src/systems/MobileControls.ts", {}, {
  document: { getElementById: () => root },
  window: { addEventListener() {}, matchMedia: () => ({ matches: true }) },
});

mobileControls.show("gameplay");
buttons.jump.emit("pointerdown", 1);
buttons.slide.emit("pointerdown", 2);
assert.equal(mobileControls.consumeJustDown("jump"), true);
assert.equal(mobileControls.consumeJustDown("jump"), false);
assert.equal(mobileControls.isDown("jump"), true);
assert.equal(mobileControls.isDown("slide"), true);
mobileControls.clearTransient();
assert.equal(mobileControls.isDown("slide"), true, "slide continua segurado entre frames");
buttons.jump.emit("pointerdown", 3);
buttons.jump.emit("pointerup", 1);
assert.equal(mobileControls.isDown("jump"), true, "um segundo dedo mantém o botão ativo");
buttons.jump.emit("pointercancel", 3);
assert.equal(mobileControls.isDown("jump"), false);
buttons.slide.emit("lostpointercapture", 2);
assert.equal(mobileControls.isDown("slide"), false);

mobileControls.setGameplayAbilities({ arms: false, eyes: false, thrusters: false });
for (const action of ["attack", "scan", "dash"]) {
  assert.equal(buttons[action].dataset.available, "false");
  buttons[action].emit("pointerdown", 4);
  assert.equal(mobileControls.isDown(action), false);
}
mobileControls.setGameplayAbilities({ arms: true, eyes: true, thrusters: true });
for (const action of ["attack", "scan", "dash"]) {
  assert.equal(buttons[action].dataset.available, "true");
  buttons[action].emit("pointerdown", 5);
  assert.equal(mobileControls.consumeJustDown(action), true);
}
mobileControls.setGameplayAbilities({ arms: false, eyes: false, thrusters: false });
for (const action of ["attack", "scan", "dash"]) assert.equal(mobileControls.isDown(action), false);

buttons.slide.emit("pointerdown", 6);
mobileControls.show("navigation");
assert.equal(mobileControls.isDown("slide"), false, "troca de modo solta o slide");
assert.equal(root.dataset.mode, "navigation");
buttons.confirm.emit("pointerdown", 7);
mobileControls.hide();
assert.equal(mobileControls.consumeJustDown("confirm"), false, "transição de cena limpa o toque");
mobileControls.show("multiplayer");
buttons.jump.emit("pointerdown", 8);
mobileControls.setOrientationBlocked(true);
assert.equal(mobileControls.isDown("jump"), false);
assert.equal(mobileControls.consumeJustDown("jump"), false);
buttons.jump.emit("pointerdown", 9);
assert.equal(mobileControls.isDown("jump"), false, "toque em retrato é ignorado");
mobileControls.setOrientationBlocked(false);
assert.equal(mobileControls.isDown("jump"), false, "girar de volta não reativa toque antigo");

const inputPhaser = { Input: { Keyboard: { KeyCodes: { A: 1, B: 2 }, JustDown: () => true } } };
const { InputManager } = load("src/systems/InputManager.ts", {
  phaser: { default: inputPhaser },
  "../config/Controls": {
    KEY_BINDINGS: { attack: ["A"], slide: ["B"] },
    getGamepadBindings: () => ({}),
  },
  "./MobileControls": { mobileControls },
});
const input = new InputManager({ input: {
  keyboard: { addKey: () => ({ isDown: true }) },
  gamepad: { getAll: () => [] },
  on() {},
} });
assert.equal(input.isSlideDown(), true);
assert.equal(input.isAttackJustDown(), true);
mobileControls.setOrientationBlocked(true);
assert.equal(input.isSlideDown(), false, "teclado também é bloqueado em retrato");
assert.equal(input.isAttackJustDown(), false);
mobileControls.setOrientationBlocked(false);

const { shouldSleepForOrientation } = load("src/systems/OrientationPolicy.ts");
assert.equal(shouldSleepForOrientation(true, false), true);
assert.equal(shouldSleepForOrientation(true, true), false);
assert.equal(shouldSleepForOrientation(false, true), false);

let portrait = true;
const multiplayerMobileControls = {
  show(mode) { this.mode = mode; },
  isOrientationBlocked: () => portrait,
};
const phaser = { Scene: class {} };
const fallback = new Proxy({}, { get: () => undefined });
const multiplayerDependencies = new Proxy({
  phaser: { default: phaser },
  "../systems/MobileControls": { mobileControls: multiplayerMobileControls, isMobileViewport: () => true },
}, { get: (target, name) => target[name] ?? fallback, has: () => true });
const { MultiplayerScene } = load("src/scenes/MultiplayerScene.ts", multiplayerDependencies);

for (const phase of ["lobby", "countdown", "racing"]) {
  const calls = { heartbeat: 0, poll: 0, countdown: 0, deadline: 0, player: 0, runtime: 0, pause: 0, resume: 0, snapshots: 0 };
  const scene = Object.create(MultiplayerScene.prototype);
  scene.phase = phase;
  scene.localPeerId = "local";
  scene.match = { id: "match", hostUserId: "host" };
  scene.mesh = phase === "lobby" ? {} : undefined;
  scene.lastMatchPollAt = 0;
  scene.lastBackendHeartbeatAt = 0;
  scene.lastHeartbeatAt = 0;
  scene.lastSnapshotAt = 0;
  scene.quitConfirmUntil = 12345;
  scene.input$ = {
    isPauseJustDown: () => false,
    isCancelJustDown: () => false,
    isConfirmJustDown: () => false,
    postUpdate() {},
  };
  scene.physics = { world: {
    pause() { calls.pause++; },
    resume() { calls.resume++; },
  } };
  scene.player = {
    sprite: { setVelocity() {} },
    update() { calls.player++; },
  };
  scene.runtime = { update() { calls.runtime++; } };
  scene.connectedPeerIds = () => [];
  scene.sendBackendHeartbeat = () => { calls.heartbeat++; };
  scene.refreshBackendReady = () => { calls.poll++; };
  scene.sendReady = () => {};
  scene.updateCountdown = () => { calls.countdown++; };
  scene.checkFinishDeadline = () => { calls.deadline++; };
  scene.localSettled = () => false;
  scene.updateRaceHud = () => {};
  scene.sendSnapshot = () => { calls.snapshots++; };

  portrait = true;
  scene.update(10_001, 16);
  assert.equal(calls.heartbeat, 1, `${phase}: heartbeat em retrato`);
  assert.equal(calls.pause, 1, `${phase}: física local congelada`);
  assert.equal(scene.quitConfirmUntil, 0, `${phase}: confirmação antiga de saída cancelada`);
  assert.equal(calls.player, 0, `${phase}: jogador não se move`);
  assert.equal(calls.poll, phase === "racing" ? 0 : 1, "cancelamentos são consultados durante a contagem");
  assert.equal(calls.countdown, phase === "countdown" ? 1 : 0, "contagem real segue ativa");
  assert.equal(calls.deadline, phase === "racing" ? 1 : 0, "prazo de chegada segue ativo");
  assert.equal(calls.snapshots, phase === "lobby" ? 0 : 1);
  assert.equal(multiplayerMobileControls.mode, phase === "lobby" ? "dialog" : "multiplayer");

  scene.update(20_002, 16);
  assert.equal(calls.heartbeat, 2, `${phase}: presença renovada continuamente`);
  assert.equal(calls.pause, 1, `${phase}: física não é pausada de novo`);
  portrait = false;
  scene.update(20_003, 16);
  assert.equal(calls.resume, 1, `${phase}: física retomada em paisagem`);
  assert.equal(calls.player, phase === "racing" ? 1 : 0);
}

const { LoadingScene } = load("src/scenes/LoadingScene.ts", new Proxy({ phaser: { default: phaser } }, { get: (target, name) => target[name] ?? fallback, has: () => true }));
const loading = Object.create(LoadingScene.prototype);
const transitions = [];
loading.failed = true;
loading.retryInProgress = false;
loading.data$ = { nextScene: "GameScene" };
loading.scene = {
  stop: (name) => transitions.push(`stop:${name}`),
  restart: () => transitions.push("restart"),
  start: (name) => transitions.push(`start:${name}`),
};
loading.retry();
loading.retry();
loading.returnToMenu();
assert.deepEqual(transitions, ["stop:GameScene", "restart"], "retry não pode duplicar nem competir com menu");
loading.retryInProgress = false;
loading.targetScene = {};
loading.returnToMenu();
loading.returnToMenu();
assert.deepEqual(transitions, ["stop:GameScene", "restart", "stop:GameScene", "start:MenuScene"]);

console.log("Controles mobile, orientação multiplayer e retry do loading: OK");
