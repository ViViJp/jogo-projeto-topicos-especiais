import Phaser from "phaser";
import { CAMERA, GRAVITY_Y, SCREEN_HEIGHT, SCREEN_WIDTH } from "../config/GameConfig";
import { Player } from "../entities/Player";
import {
  TILED_MULTIPLAYER_BACKGROUND,
  TILED_MULTIPLAYER_CHECKPOINT_COUNT,
  TILED_MULTIPLAYER_CREDIT_COUNT,
  TILED_MULTIPLAYER_END_X,
  TILED_MULTIPLAYER_LENGTH,
  TILED_MULTIPLAYER_MAP_DATA,
  TILED_MULTIPLAYER_MAP_KEY,
  TILED_MULTIPLAYER_NAME,
  TILED_MULTIPLAYER_OFFSET_Y,
  TILED_MULTIPLAYER_SPAWN,
  TILED_MULTIPLAYER_TILESETS,
} from "../levels/TiledMultiplayer";
import {
  MAX_DISPLAY_NAME_LENGTH,
  MAX_RACE_DURATION_MS,
  MAX_RACE_PARTICIPANTS,
  MIN_RACE_PARTICIPANTS,
  MULTIPLAYER_PROTOCOL_VERSION,
  MultiplayerMessage,
  PlayerSnapshotMessage,
  RaceFinishMessage,
} from "../multiplayer/MultiplayerProtocol";
import { FINISH_WINDOW_MS, RaceRoster, Standing, adjustedTime } from "../multiplayer/RaceRoster";
import {
  BroadcastChannelSignaling,
  SignalingState,
  SignalingTransport,
  WebSocketSignaling,
} from "../multiplayer/SignalingTransport";
import { WebRtcMesh } from "../multiplayer/WebRtcMesh";
import { loadIceConfiguration } from "../multiplayer/IceConfiguration";
import { ParallaxBackdrop, preloadBackdrop } from "../objects/ParallaxBackdrop";
import { TILED_CHECKPOINT_TEXTURE_KEY } from "../objects/TiledLevelRuntime";
import {
  TILED_PHASE5_BARRICADE_TEXTURE_KEY,
  TILED_PHASE5_GATE_TEXTURE_KEY,
  TILED_PHASE5_ROTATING_BARRIER_TEXTURE_KEY,
  TiledPhase5Runtime,
} from "../objects/TiledPhase5Runtime";
import {
  GAMEPAD_BINDING_LABELS,
  GameplayControlAction,
  keyboardBindingLabel,
} from "../config/Controls";
import { InputManager } from "../systems/InputManager";
import { mobileControls, isMobileViewport } from "../systems/MobileControls";
import { AudioManager, BGM, SFX } from "../systems/AudioManager";
import {
  ALEX_ARMS_TEXTURE_KEY,
  ALEX_CHECKPOINT_ARMS_TEXTURE_KEY,
  ALEX_CHECKPOINT_DASH_TEXTURE_KEY,
  ALEX_CHECKPOINT_EYES_TEXTURE_KEY,
  ALEX_CHECKPOINT_LEGS_TEXTURE_KEY,
  ALEX_CHECKPOINT_SHEET_CONFIG,
  ALEX_CHECKPOINT_TEXTURE_KEY,
  ALEX_DASH_TEXTURE_KEY,
  ALEX_EYES_TEXTURE_KEY,
  ALEX_LEGS_TEXTURE_KEY,
  ALEX_SHEET_CONFIG,
  ALEX_SLIDE_ARMS_TEXTURE_KEY,
  ALEX_SLIDE_DASH_TEXTURE_KEY,
  ALEX_SLIDE_EYES_TEXTURE_KEY,
  ALEX_SLIDE_LEGS_TEXTURE_KEY,
  ALEX_SLIDE_SHEET_CONFIG,
  ALEX_SLIDE_TEXTURE_KEY,
  ALEX_TEXTURE_KEY,
  alexAttackAnimationKey,
  alexHurtAnimationKey,
  alexRunAnimationKey,
  alexSlideAnimationKey,
} from "../utils/AlexSprite";
import { generatePlaceholderTextures } from "../utils/PlaceholderTextures";
import { CloudSession } from "../network/CloudSession";
import { MatchResultSync } from "../network/MatchResultSync";
import { inviteForMatch, matchLocation, rematchGate, resultPanelCopy } from "../network/match-labels";
import {
  RematchFlow,
  beginRematch,
  markRematchMoving,
  noteGuestAccept,
  noteGuestJoined,
  onGuestPresent,
  onRematchAck,
  onRematchAccept,
  onRematchDecline,
  onRematchGo,
  onVerifyResult,
  receiveRematchOffer,
  settleCreatedRematch,
  tickRematch,
} from "../network/rematch-flow";
import {
  MatchService,
  RemoteMatch,
} from "../network/MatchService";

const SIGNALING_CHANNEL = "flesh-to-chrome-webrtc-v1";
const SNAPSHOT_INTERVAL_MS = 1000 / 15;
const RESULT_NETWORK_GRACE_MS = 1_000;
/** Quem parou de mandar peer-state (saiu ou entrou em corrida) deixa o lobby. */
const LOBBY_PEER_TTL_MS = 3_000;
/**
 * Uma cor por vaga, na ordem dos participantes do servidor (anfitrião primeiro):
 * cada jogador tem a mesma cor em todas as telas.
 */
const PLAYER_COLORS = ["#7CFCEA", "#ff67d4", "#ffb347", "#7cfc9a"] as const;
const START_COUNTDOWN_MS = 4_000;
const START_HANDSHAKE_TIMEOUT_MS = 8_000;
const START_MIN_LEAD_MS = 2_000;
const START_MAX_LEAD_MS = 15_000;
const START_RECOVERY_MS = 60_000;
const START_GUEST_WAIT_MS = 20_000;
const START_RETRY_MS = 500;
const FINISH_CONSISTENCY_TOLERANCE_MS = 2_500;
const MIN_PLAUSIBLE_RACE_TIME_MS = 15_000;
const QUIT_CONFIRM_WINDOW_MS = 1_500;
const REMATCH_GUARD_MS = 800;
const OPPONENT_MAX_LEAD_MS = 150;
const OPPONENT_MAX_LEAD_SPEED = 1_000;
const MATCH_HEARTBEAT_INTERVAL_MS = 10_000;
const MATCH_PRESENCE_LEASE_MS = 45_000;
/** Painel de resultado: título, placar de até 4 linhas e dicas. */
const RESULT_PANEL_HEIGHT = 440;
const RESULT_OFFSETS = [-160, 20, 185] as const;
const ALL_ABILITIES = { legs: true, arms: true, eyes: true, thrusters: true } as const;

type RacePhase = "lobby" | "countdown" | "racing" | "finished";

interface RemoteTarget {
  x: number;
  y: number;
  velocityX: number;
  receivedAt: number;
  state: PlayerSnapshotMessage["state"];
  credits: number;
}

/** Apresentação e validação de rede de um rival; o resultado fica no RaceRoster. */
interface Rival {
  peerId: string;
  color: string;
  sprite?: Phaser.GameObjects.Sprite;
  hudText?: Phaser.GameObjects.Text;
  visualState?: PlayerSnapshotMessage["state"];
  target?: RemoteTarget;
  lastSequence: number;
  lastSentAt: number;
  lastCredits: number;
  checkpointReached: boolean;
}

interface LobbyPeer {
  seenAt: number;
  connectedPeers: string[];
}

/** Corrida competitiva descrita na secao 21 do GDD. */
export class MultiplayerScene extends Phaser.Scene {
  private input$!: InputManager;
  private mesh?: WebRtcMesh;
  private player?: Player;
  private runtime?: TiledPhase5Runtime;
  /** Fundo do Topo (image layers do mapa); visível já no lobby. */
  private backdrop?: ParallaxBackdrop;

  private statusText?: Phaser.GameObjects.Text;
  private iceWarningText?: Phaser.GameObjects.Text;
  private roomText?: Phaser.GameObjects.Text;
  private peersText?: Phaser.GameObjects.Text;
  private timerText?: Phaser.GameObjects.Text;
  private creditsText?: Phaser.GameObjects.Text;
  private countdownText?: Phaser.GameObjects.Text;
  private notificationText?: Phaser.GameObjects.Text;
  private dashText?: Phaser.GameObjects.Text;
  private lobbyObjects: Array<{ setVisible(value: boolean): unknown }> = [];

  private localPeerId = "";
  private roomId = "";
  /** peerId -> último peer-state recebido no lobby. */
  private readonly lobbyPeers = new Map<string, LobbyPeer>();
  /** Nome exibido de cada jogador (peer-state); o local vem da conta. */
  private readonly playerNames = new Map<string, string>();
  private readonly clockOffsets = new Map<string, number>();
  private readonly rivals = new Map<string, Rival>();
  private roster?: RaceRoster;
  /** Anfitrião: corredores que já confirmaram a largada. */
  private readonly raceReadyPeers = new Set<string>();
  private readonly raceStartAckPeers = new Set<string>();
  /** Revanche: rivais que recusaram o convite. */
  private readonly rematchDeclines = new Set<string>();
  private startRequestInFlight = false;
  private backendRunningAt = 0;
  /** race-prepare recebido antes de este cliente poder confirmar (servidor ou malha atrasados). */
  private pendingPrepare?: { peerId: string; raceId: string; participants: string[] };
  /** Anfitrião: quem precisa confirmar a largada atual. */
  private readonly expectedReadyPeers = new Set<string>();
  private abandonedLobbyHandled = false;
  private lastSignalingState: SignalingState = "connecting";
  private preparedRaceId?: string;
  private recoverableRaceId?: string;
  private announcedRaceStartAt = 0;
  private lastRaceStartRetryAt = 0;
  private startHandshakeTimer?: Phaser.Time.TimerEvent;
  private nextStartAttemptAt = 0;
  private phase: RacePhase = "lobby";
  private raceStartAt = 0;
  private raceCancelled = false;
  private collectedCredits = new Set<string>();
  private checkpoint: { x: number; y: number } = { ...TILED_MULTIPLAYER_SPAWN };
  private raceSpawn: { x: number; y: number } = { ...TILED_MULTIPLAYER_SPAWN };
  private raceLength = TILED_MULTIPLAYER_LENGTH;
  private raceEndX = TILED_MULTIPLAYER_END_X;
  private checkpointReached = false;
  private checkpointsReached = 0;
  private quitConfirmUntil = 0;
  private portraitPhysicsPaused = false;
  private rematchAllowedAt = Number.POSITIVE_INFINITY;
  private rematchBusy = false;
  private rematchInvite: string | null = null;
  private rematchMatchId: string | null = null;
  private incomingRematch: string | null = null;
  private rematchFlow: RematchFlow | null = null;
  private rematchGeneration = 0;
  private rematchPollInFlight = false;
  private resultTitle?: Phaser.GameObjects.Text;
  private resultBody?: Phaser.GameObjects.Text;
  private resultDetails = "";
  private lastCountdownSecond = 0;
  private respawning = false;
  private returning = false;
  private meshStartId = 0;
  private readonly viewportLayouts: Array<() => void> = [];

  private lastHeartbeatAt = 0;
  private lastSnapshotAt = 0;
  private snapshotSequence = 0;
  private match?: RemoteMatch;
  private inviteCode = "";
  private backendReady = false;
  private matchPollInFlight = false;
  private lastMatchPollAt = 0;
  private leaveOperationId = "";
  private finishOperationId = "";
  private resultPersisted = false;
  private disconnectAward = false;
  private heartbeatInFlight = false;
  private lastBackendHeartbeatAt = 0;
  private recoverOperationId = "";

  constructor() {
    super("MultiplayerScene");
  }

  preload(): void {
    AudioManager.preloadBgm(this, BGM.phase5);
    const spritesheets = [
      { key: ALEX_TEXTURE_KEY, url: new URL("../assets/player/alex-flesh/alex-flesh.png", import.meta.url) },
      { key: ALEX_LEGS_TEXTURE_KEY, url: new URL("../assets/player/alex-legs/alex-legs.png", import.meta.url) },
      { key: ALEX_ARMS_TEXTURE_KEY, url: new URL("../assets/player/alex-arms/alex-arms.png", import.meta.url) },
      { key: ALEX_EYES_TEXTURE_KEY, url: new URL("../assets/player/alex-eyes/alex-eyes.png", import.meta.url) },
      { key: ALEX_DASH_TEXTURE_KEY, url: new URL("../assets/player/alex-dash/alex-dash.png", import.meta.url) },
    ];
    spritesheets.forEach(({ key, url }) => {
      if (!this.textures.exists(key)) this.load.spritesheet(key, url.href, ALEX_SHEET_CONFIG);
    });
    const slideSpritesheets = [
      { key: ALEX_SLIDE_TEXTURE_KEY, url: new URL("../assets/player/alex-slide/alex-slide-flesh.png", import.meta.url) },
      { key: ALEX_SLIDE_LEGS_TEXTURE_KEY, url: new URL("../assets/player/alex-slide/alex-slide-legs.png", import.meta.url) },
      { key: ALEX_SLIDE_ARMS_TEXTURE_KEY, url: new URL("../assets/player/alex-slide/alex-slide-arms.png", import.meta.url) },
      { key: ALEX_SLIDE_EYES_TEXTURE_KEY, url: new URL("../assets/player/alex-slide/alex-slide-eyes.png", import.meta.url) },
      { key: ALEX_SLIDE_DASH_TEXTURE_KEY, url: new URL("../assets/player/alex-slide/alex-slide-dash.png", import.meta.url) },
    ];
    slideSpritesheets.forEach(({ key, url }) => {
      if (!this.textures.exists(key)) this.load.spritesheet(key, url.href, ALEX_SLIDE_SHEET_CONFIG);
    });
    const checkpointSpritesheets = [
      { key: ALEX_CHECKPOINT_TEXTURE_KEY, url: new URL("../assets/player/alex-checkpoint/alex-checkpoint-flesh.png", import.meta.url) },
      { key: ALEX_CHECKPOINT_LEGS_TEXTURE_KEY, url: new URL("../assets/player/alex-checkpoint/alex-checkpoint-legs.png", import.meta.url) },
      { key: ALEX_CHECKPOINT_ARMS_TEXTURE_KEY, url: new URL("../assets/player/alex-checkpoint/alex-checkpoint-arms.png", import.meta.url) },
      { key: ALEX_CHECKPOINT_EYES_TEXTURE_KEY, url: new URL("../assets/player/alex-checkpoint/alex-checkpoint-eyes.png", import.meta.url) },
      { key: ALEX_CHECKPOINT_DASH_TEXTURE_KEY, url: new URL("../assets/player/alex-checkpoint/alex-checkpoint-dash.png", import.meta.url) },
    ];
    checkpointSpritesheets.forEach(({ key, url }) => {
      if (!this.textures.exists(key)) this.load.spritesheet(key, url.href, ALEX_CHECKPOINT_SHEET_CONFIG);
    });

    const mapAssets = [
      {
        key: TILED_MULTIPLAYER_TILESETS[0].key,
        url: new URL("../assets/tiles/topo/cyber-purp/tileset.png", import.meta.url),
      },
      {
        key: TILED_MULTIPLAYER_TILESETS[1].key,
        url: new URL("../assets/tiles/corporativo/foozle-scifi-lab/traps/laser_idle.png", import.meta.url),
      },
      {
        key: TILED_MULTIPLAYER_TILESETS[2].key,
        url: new URL("../assets/tiles/corporativo/foozle-scifi-lab/interactive/barrier_idle.png", import.meta.url),
      },
    ];
    mapAssets.forEach(({ key, url }) => {
      if (!this.textures.exists(key)) this.load.image(key, url.href);
    });
    if (!this.textures.exists(TILED_PHASE5_BARRICADE_TEXTURE_KEY)) {
      this.load.image(
        TILED_PHASE5_BARRICADE_TEXTURE_KEY,
        new URL("../assets/props/obstacles/phase5-barricade.png", import.meta.url).href,
      );
    }
    if (!this.textures.exists(TILED_PHASE5_GATE_TEXTURE_KEY)) {
      this.load.image(
        TILED_PHASE5_GATE_TEXTURE_KEY,
        new URL("../assets/narrative/gate/portao.png", import.meta.url).href,
      );
    }
    if (!this.textures.exists(TILED_PHASE5_ROTATING_BARRIER_TEXTURE_KEY)) {
      this.load.image(
        TILED_PHASE5_ROTATING_BARRIER_TEXTURE_KEY,
        new URL("../assets/props/hazards/rotating-energy-barrier.png", import.meta.url).href,
      );
    }
    if (!this.textures.exists(TILED_CHECKPOINT_TEXTURE_KEY)) {
      this.load.image(
        TILED_CHECKPOINT_TEXTURE_KEY,
        new URL("../assets/props/checkpoint/tv-checkpoint.png", import.meta.url).href,
      );
    }
    if (!this.textures.exists("enemy-bandido")) {
      this.load.spritesheet(
        "enemy-bandido",
        new URL("../assets/npcs/enemies/bandido/bandido.png", import.meta.url).href,
        { frameWidth: 48, frameHeight: 48 },
      );
    }
    if (!this.textures.exists("enemy-drone")) {
      this.load.spritesheet(
        "enemy-drone",
        new URL("../assets/npcs/enemies/drone/drone.png", import.meta.url).href,
        { frameWidth: 32, frameHeight: 32 },
      );
    }
    preloadBackdrop(this, TILED_MULTIPLAYER_MAP_DATA);
    if (!this.cache.tilemap.exists(TILED_MULTIPLAYER_MAP_KEY)) {
      this.cache.tilemap.add(TILED_MULTIPLAYER_MAP_KEY, {
        format: Phaser.Tilemaps.Formats.TILED_JSON,
        data: TILED_MULTIPLAYER_MAP_DATA,
      });
    }
  }

  init(data?: { rematchInvite?: string; rematchMatchId?: string }): void {
    this.rematchInvite = data?.rematchInvite || null;
    this.rematchMatchId = data?.rematchMatchId || null;
  }

  create(): void {
    if (!CloudSession.current()) {
      this.scene.start("MenuScene");
      return;
    }
    generatePlaceholderTextures(this);
    AudioManager.playBgm(this, BGM.phase5, 0.3);
    this.cameras.main.setBackgroundColor(TILED_MULTIPLAYER_BACKGROUND);
    this.cameras.main.setScroll(0, 0);
    this.backdrop = new ParallaxBackdrop(this, TILED_MULTIPLAYER_MAP_DATA, TILED_MULTIPLAYER_OFFSET_Y);
    this.lobbyObjects = [];
    this.player = undefined;
    this.runtime = undefined;
    this.statusText = undefined;
    this.iceWarningText = undefined;
    this.peersText = undefined;
    this.timerText = undefined;
    this.creditsText = undefined;
    this.countdownText = undefined;
    this.notificationText = undefined;
    this.dashText = undefined;
    this.viewportLayouts.length = 0;
    this.scale.off(Phaser.Scale.Events.RESIZE, this.handleViewportResize);
    this.scale.on(Phaser.Scale.Events.RESIZE, this.handleViewportResize);
    this.input$ = new InputManager(this);
    this.resetSessionState();
    document.documentElement.dataset.orientationContext = "multiplayer";
    if (this.rematchInvite || this.rematchMatchId) {
      // Revanche: o convite e a partida da URL são da rodada anterior.
      this.inviteCode = "";
      removeRoomFromUrl();
    }
    this.createLobby();
    void this.prepareAuthenticatedMatch();

    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      document.documentElement.dataset.orientationContext = "campaign";
      if (this.portraitPhysicsPaused) this.physics.world.resume();
      mobileControls.hide();
      this.events.off(
        Phaser.Scenes.Events.POST_UPDATE,
        this.updatePresentation,
        this,
      );
      this.events.off("player-dash-start", this.handleDashStart, this);
      this.events.off("player-dash-ready", this.handleDashReady, this);
      this.meshStartId += 1;
      this.scale.off(Phaser.Scale.Events.RESIZE, this.handleViewportResize);
      this.viewportLayouts.length = 0;
      this.clearStartHandshakeTimer();
      this.runtime?.destroy();
      this.backdrop?.destroy();
      this.backdrop = undefined;
      this.mesh?.stop();
      this.mesh = undefined;
    });
    this.events.on(
      Phaser.Scenes.Events.POST_UPDATE,
      this.updatePresentation,
      this,
    );
    this.events.on("player-dash-start", this.handleDashStart, this);
    this.events.on("player-dash-ready", this.handleDashReady, this);
  }

  update(time: number, delta: number): void {
    // Em corrida só ESC/START/SAIR abandonam (o B do controle é o slide).
    // Retrato bloqueia a ação, mas não suspende presença nem relógio: se o
    // prazo terminar, vale o DNF normal; abandono exige confirmação explícita.
    const inRace = this.phase === "countdown" || this.phase === "racing";
    mobileControls.show(inRace ? "multiplayer" : "dialog");
    const portrait = mobileControls.isOrientationBlocked();
    if (portrait !== this.portraitPhysicsPaused) {
      this.portraitPhysicsPaused = portrait;
      if (portrait) {
        this.player?.sprite.setVelocity(0, 0);
        this.physics.world.pause();
        this.quitConfirmUntil = 0;
      } else {
        this.physics.world.resume();
      }
    }
    if (inRace ? this.input$.isPauseJustDown() : this.input$.isCancelJustDown()) {
      if (!inRace || time < this.quitConfirmUntil) {
        this.backToMenu();
        this.input$.postUpdate();
        return;
      }
      this.quitConfirmUntil = time + QUIT_CONFIRM_WINDOW_MS;
      this.flashRaceMessage(isMobileViewport() ? "TOQUE SAIR DE NOVO PARA DESISTIR" : "ESC / START DE NOVO PARA DESISTIR");
    }

    if (this.phase === "finished" && time >= this.rematchAllowedAt && this.input$.isConfirmJustDown()) {
      void this.offerRematch();
      return;
    }
    if (this.phase === "finished" && this.rematchFlow?.offer && !this.rematchFlow.moving) {
      this.followRematch(Date.now());
    }

    // No lobby a sala é acompanhada sempre: entrada/saída de jogadores e largada.
    if ((this.phase === "lobby" || this.phase === "countdown") && this.match && time - this.lastMatchPollAt >= 1000) {
      this.lastMatchPollAt = time;
      void this.refreshBackendReady();
    }

    if (this.match && time - this.lastBackendHeartbeatAt >= MATCH_HEARTBEAT_INTERVAL_MS) {
      this.lastBackendHeartbeatAt = time;
      void this.sendBackendHeartbeat(this.connectedPeerIds().length > 0);
    }

    if (this.phase === "lobby" && this.mesh && time - this.lastHeartbeatAt >= 1000) {
      this.sendReady();
      this.lastHeartbeatAt = time;
    }

    if (this.phase === "countdown" || this.phase === "racing") this.retryRaceStart(time);

    // Só o anfitrião larga; com a sala cheia e a malha completa a largada é automática.
    if (this.phase === "lobby" && this.input$.isConfirmJustDown()) void this.requestStart();

    if (this.phase === "countdown") this.updateCountdown();

    if (this.phase === "racing") {
      this.checkFinishDeadline();
      if (this.phase === "racing" && !portrait && !this.localSettled() && !this.respawning) {
        this.player?.update(delta);
        if (this.player && this.runtime) this.runtime.update(this.player);
      }
      if (this.phase === "racing") {
        this.updateRaceHud();
      }
    }

    if ((this.phase === "countdown" || this.phase === "racing") && time - this.lastSnapshotAt >= SNAPSHOT_INTERVAL_MS) {
      this.sendSnapshot();
      this.lastSnapshotAt = time;
    }
    this.input$.postUpdate();
  }

  /** Apresentação local sincronizada após a etapa de física da corrida. */
  private updatePresentation(_time: number, delta: number): void {
    if (this.phase === "racing") this.updateCamera();
    this.rivals.forEach((rival) => this.updateRival(rival, delta));
    this.backdrop?.update(this.cameras.main.scrollX, delta);
  }

  private resetSessionState(): void {
    this.portraitPhysicsPaused = false;
    this.localPeerId = createPeerId();
    this.roomId = "";
    this.lobbyPeers.clear();
    this.playerNames.clear();
    this.clockOffsets.clear();
    this.rivals.clear();
    this.roster = undefined;
    this.raceReadyPeers.clear();
    this.raceStartAckPeers.clear();
    this.rematchDeclines.clear();
    this.startRequestInFlight = false;
    this.backendRunningAt = 0;
    this.pendingPrepare = undefined;
    this.expectedReadyPeers.clear();
    this.abandonedLobbyHandled = false;
    this.preparedRaceId = undefined;
    this.recoverableRaceId = undefined;
    this.announcedRaceStartAt = 0;
    this.lastRaceStartRetryAt = 0;
    this.clearStartHandshakeTimer();
    this.nextStartAttemptAt = 0;
    this.phase = "lobby";
    this.raceStartAt = 0;
    this.raceCancelled = false;
    this.collectedCredits.clear();
    this.checkpoint = { ...TILED_MULTIPLAYER_SPAWN };
    this.raceSpawn = { ...TILED_MULTIPLAYER_SPAWN };
    this.raceLength = TILED_MULTIPLAYER_LENGTH;
    this.raceEndX = TILED_MULTIPLAYER_END_X;
    this.checkpointReached = false;
    this.checkpointsReached = 0;
    this.quitConfirmUntil = 0;
    this.rematchAllowedAt = Number.POSITIVE_INFINITY;
    this.rematchBusy = false;
    this.incomingRematch = null;
    this.rematchFlow = null;
    this.rematchGeneration += 1;
    this.rematchPollInFlight = false;
    this.resultTitle = undefined;
    this.resultBody = undefined;
    this.resultDetails = "";
    this.respawning = false;
    this.returning = false;
    this.snapshotSequence = 0;
    this.match = undefined;
    this.inviteCode = inviteFromUrl();
    this.backendReady = false;
    this.matchPollInFlight = false;
    this.lastMatchPollAt = 0;
    this.leaveOperationId = MatchService.operationId();
    this.finishOperationId = MatchService.operationId();
    this.resultPersisted = false;
    this.disconnectAward = false;
    this.heartbeatInFlight = false;
    this.lastBackendHeartbeatAt = 0;
    this.recoverOperationId = MatchService.operationId();
  }

  private createLobby(): void {
    const centerX = this.scale.width / 2;
    const bottomY = this.scale.height - 40;
    // Painel translúcido atrás dos textos: o fundo do Topo (torres e lua)
    // atrapalhava a leitura das linhas pequenas. Some junto com o lobby.
    const lobbyPanel = this.add
      .rectangle(centerX, 286, Math.min(880, this.scale.width - 64), 524, 0x0b1322, 0.78)
      .setStrokeStyle(1, 0x2a3a5c)
      .setDepth(-10);
    this.registerViewportLayout(() => {
      lobbyPanel
        .setPosition(this.scale.width / 2, 286)
        .setDisplaySize(Math.min(880, this.scale.width - 64), 524);
    });
    this.addLobbyObject(lobbyPanel);

    const footerPanel = this.add
      .rectangle(centerX, bottomY, 300, 28, 0x0b1322, 0.78)
      .setDepth(-10);
    this.registerViewportLayout(() => footerPanel.setPosition(this.scale.width / 2, this.scale.height - 40));
    this.addLobbyObject(footerPanel);

    const title = this.add
      .text(centerX, 82, "CORRIDA MULTIPLAYER", textStyle("#7CFCEA", "42px"))
      .setOrigin(0.5);
    this.registerViewportLayout(() => title.setX(this.scale.width / 2));
    this.addLobbyObject(title);

    const roomText = this.roomText = this.add
        .text(
          centerX,
          145,
          `RESERVANDO SALA...\nVOCÊ  ${this.localPeerId}`,
          { ...textStyle("#8892b0", "18px"), align: "center" }
        )
        .setOrigin(0.5);
    this.registerViewportLayout(() => this.roomText?.setX(this.scale.width / 2));
    this.addLobbyObject(roomText);

    this.statusText = this.add
      .text(centerX, 245, "Conectando ao servidor...", textStyle("#FFD37C", "22px"))
      .setOrigin(0.5);
    this.peersText = this.add
      .text(centerX, 318, `JOGADORES 1/${MAX_RACE_PARTICIPANTS}`, {
        ...textStyle("#e8ecff", "19px"),
        align: "center",
      })
      .setOrigin(0.5);
    this.registerViewportLayout(() => {
      this.statusText?.setX(this.scale.width / 2);
      this.peersText?.setX(this.scale.width / 2);
    });
    this.addLobbyObject(this.statusText);
    this.addLobbyObject(this.peersText);

    this.iceWarningText = this.add.text(centerX, 560, "", {
      ...textStyle("#FFB86C", "18px"),
      align: "center",
      wordWrap: { width: Math.min(820, this.scale.width - 96) },
    }).setOrigin(0.5).setVisible(false);
    this.registerViewportLayout(() => this.iceWarningText?.setX(this.scale.width / 2));
    this.addLobbyObject(this.iceWarningText);

    const copyButton = this.add
      .text(centerX, 430, "[ COPIAR CONVITE DA SALA ]", {
        ...textStyle("#7CFCEA", "20px"),
        backgroundColor: "#102824",
        padding: { x: 16, y: 10 },
      })
      .setOrigin(0.5)
      .setInteractive({ useHandCursor: true })
      .on("pointerdown", () => void this.copyInviteLink());
    this.registerViewportLayout(() => copyButton.setX(this.scale.width / 2));
    copyButton.on("pointerover", () => copyButton.setColor("#FFD37C"));
    copyButton.on("pointerout", () => copyButton.setColor("#7CFCEA"));
    this.addLobbyObject(copyButton);

    const raceInfo = this.add
        .text(
          centerX,
          505,
          `${MIN_RACE_PARTICIPANTS} a ${MAX_RACE_PARTICIPANTS} jogadores • 20 créditos • ` +
            TILED_MULTIPLAYER_CHECKPOINT_COUNT + " checkpoints • limite final de 20 s\n" +
            "Tempo ajustado = tempo bruto - 0,5 s por crédito",
          { ...textStyle("#8892b0", "16px"), align: "center" }
        )
        .setOrigin(0.5);
    this.registerViewportLayout(() => raceInfo.setX(this.scale.width / 2));
    this.addLobbyObject(raceInfo);

    const backHint = this.add
      .text(centerX, bottomY, isMobileViewport() ? "TOQUE EM VOLTAR OU OK" : "ESC / B / SELECT para voltar", textStyle("#565f80", "14px"))
      .setOrigin(0.5);
    this.registerViewportLayout(() => backHint.setPosition(this.scale.width / 2, this.scale.height - 40));
    this.addLobbyObject(backHint);
  }

  private addLobbyObject<T extends { setVisible(value: boolean): unknown }>(object: T): T {
    this.lobbyObjects.push(object);
    return object;
  }

  private readonly handleViewportResize = (): void => {
    this.viewportLayouts.forEach((layout) => layout());
  };

  private registerViewportLayout(layout: () => void): void {
    this.viewportLayouts.push(layout);
    layout();
  }

  private async prepareAuthenticatedMatch(): Promise<void> {
    const session = CloudSession.current();
    if (!session) {
      this.statusText?.setText("Entre com Google para acessar o multiplayer.").setColor("#ff8a8a");
      return;
    }

    const rematchMatchId = this.rematchMatchId;
    const rematchInvite = this.rematchInvite;
    const rematching = Boolean(rematchMatchId || rematchInvite);
    this.rematchMatchId = null;
    this.rematchInvite = null;
    let result;
    if (rematchMatchId) {
      result = await MatchService.read(rematchMatchId);
    } else if (rematchInvite) {
      result = await MatchService.join(rematchInvite, MatchService.operationId());
    } else {
      const requestedMatchId = matchFromUrl();
      result = requestedMatchId ? await MatchService.read(requestedMatchId) : undefined;
      if (!result || result.status !== "ok") {
        result = this.inviteCode
          ? await MatchService.join(this.inviteCode, MatchService.operationId())
          : await MatchService.create(MatchService.operationId());
      }
    }
    if (!result || result.status !== "ok" || !result.value) {
      const message = result.status === "invalid"
        ? "Convite inválido, expirado ou já utilizado."
        : result.status === "conflict"
          ? "Esta conta já possui uma partida ativa."
          : result.status === "unauthenticated"
            ? "Sua sessão expirou. Entre novamente pelo menu."
            : "O serviço de partidas está indisponível.";
      this.statusText?.setText(message).setColor("#ff8a8a");
      this.peersText?.setText("ESC / B para voltar");
      return;
    }

    this.match = result.value;
    const profileId = CloudSession.current()?.profile.id;
    if (profileId) this.localPeerId = profileId;
    if (this.match.state === "finished" || this.match.state === "cancelled") {
      this.statusText?.setText("Esta partida já foi encerrada.").setColor("#FFD37C");
      this.peersText?.setText("Consulte o histórico no menu.");
      return;
    }
    this.roomId = this.match.id;
    this.inviteCode = inviteForMatch(this.match, { rematch: rematching, urlCode: this.inviteCode });
    setMatchInUrl(this.inviteCode, this.match.id);
    this.playerNames.set(this.localPeerId, this.localName());
    this.roomText?.setText(`SALA  ${this.inviteCode || this.match.id.slice(0, 12)}\nVOCÊ  ${this.localName()}`);
    await this.sendBackendHeartbeat(false);
    if (!this.match || this.returning) return;
    await this.startMesh();
    this.refreshLobby();
    this.time.delayedCall(MATCH_PRESENCE_LEASE_MS + 1_000, () => {
      if (
        this.phase === "lobby" &&
        this.connectedPeerIds().length === 0 &&
        this.match &&
        (this.match.state === "running" || MatchService.participants(this.match).length > 1)
      ) {
        void this.recoverAbandonedMatch();
      }
    });
  }

  /** Pronto no servidor = DataChannel aberto com alguém da sala. */
  private async confirmBackendReady(): Promise<void> {
    if (!this.match || this.connectedPeerIds().length === 0) return;
    if (this.match.state !== "lobby") {
      this.syncBackendRunning();
      return;
    }
    const heartbeat = await MatchService.heartbeat(this.match.id, true);
    if (heartbeat.status === "conflict") {
      await this.refreshBackendReady();
      return;
    }
    if (heartbeat.status !== "ok" || !heartbeat.value) return;
    this.match = heartbeat.value;
    // Uma operação por tentativa: a queda da malha zera a prontidão no servidor.
    const result = await MatchService.ready(this.match.id, MatchService.operationId());
    if (result.status === "conflict") {
      await this.refreshBackendReady();
      return;
    }
    if (result.status !== "ok" || !result.value) {
      this.statusText?.setText("Não foi possível confirmar sua prontidão.").setColor("#ff8a8a");
      return;
    }
    this.match = result.value;
    this.syncBackendRunning();
    this.refreshLobby();
  }

  /** Acompanha a sala no servidor: quem entrou, quem saiu, prontidão e largada. */
  private async refreshBackendReady(): Promise<void> {
    if (!this.match || this.matchPollInFlight) return;
    this.matchPollInFlight = true;
    try {
      const result = await MatchService.read(this.match.id);
      if (result.status !== "ok" || !result.value) return;
      if (result.value.state === "cancelled" || (result.value.state === "finished" && this.phase === "lobby")) {
        this.showRemoteResult(result.value);
        return;
      }
      if (this.phase !== "lobby") return;
      this.match = result.value;
      if (this.match.state === "running") {
        this.syncBackendRunning();
      } else if (this.match.state === "lobby") {
        const userId = CloudSession.current()?.profile.id;
        if (userId && !this.match.ready[userId] && this.connectedPeerIds().length) await this.confirmBackendReady();
        this.refreshLobby();
      } else if (!this.backendReady) {
        this.statusText?.setText("O anfitrião encerrou a sala.").setColor("#FFD37C");
        this.peersText?.setText("ESC / B para voltar");
      }
    } finally {
      this.matchPollInFlight = false;
    }
  }

  /** O servidor largou: daqui em diante só vale a composição registrada nele. */
  private syncBackendRunning(): void {
    if (!this.match || this.match.state !== "running" || this.backendReady || this.phase !== "lobby") return;
    this.backendReady = true;
    this.backendRunningAt = Date.now();
    if (!MatchService.participants(this.match).includes(this.localPeerId)) {
      this.statusText?.setText("A corrida começou sem você. ESC para voltar.").setColor("#FFD37C");
      return;
    }
    this.statusText?.setText("Largada confirmada pelo servidor. Sincronizando...").setColor("#7CFCEA");
    this.sendReady();
  }

  private isHost(): boolean {
    return Boolean(this.match && this.match.hostUserId === this.localPeerId);
  }

  private connectedPeerIds(): string[] {
    return this.mesh?.connectedPeerIds() ?? [];
  }

  /** Participantes que contam para a largada: os ausentes no servidor saem da sala ao largar. */
  private lobbyParticipants(): string[] {
    if (!this.match) return [this.localPeerId];
    const absent = new Set(this.match.absentUserIds ?? []);
    return MatchService.participants(this.match).filter((id) => id === this.localPeerId || !absent.has(id));
  }

  private freshLobbyPeer(peerId: string): LobbyPeer | undefined {
    const peer = this.lobbyPeers.get(peerId);
    if (!peer) return undefined;
    if (Date.now() - peer.seenAt > LOBBY_PEER_TTL_MS) {
      this.lobbyPeers.delete(peerId);
      return undefined;
    }
    return peer;
  }

  /**
   * Por que a largada ainda não pode sair, ou undefined se pode. Exige malha
   * WebRTC completa: este cliente e cada participante conectados a todos os outros.
   */
  private startBlocker(): string | undefined {
    const participants = this.lobbyParticipants();
    if (participants.length < MIN_RACE_PARTICIPANTS) return `Aguardando jogadores (mínimo ${MIN_RACE_PARTICIPANTS}).`;
    const connected = new Set(this.connectedPeerIds());
    for (const peerId of participants.filter((id) => id !== this.localPeerId)) {
      const name = this.displayName(peerId);
      if (!connected.has(peerId)) return `Conectando a ${name}...`;
      const peer = this.freshLobbyPeer(peerId);
      const missing = participants.filter((id) => id !== peerId && !peer?.connectedPeers.includes(id));
      if (!peer || missing.length) return `${name} ainda está se conectando aos demais...`;
      if (!this.match?.ready[peerId]) return `${name} ainda não confirmou presença.`;
    }
    return undefined;
  }

  /** Anfitrião: pede a largada ao servidor, que confere sala, presença e prontidão. */
  private async requestStart(auto = false): Promise<void> {
    if (this.phase !== "lobby" || !this.match || this.startRequestInFlight || this.backendReady) return;
    if (!this.isHost()) {
      if (!auto) this.statusText?.setText("Só o anfitrião inicia a corrida.").setColor("#FFD37C");
      return;
    }
    const blocker = this.startBlocker();
    if (blocker) {
      if (!auto) this.statusText?.setText(blocker).setColor("#FFD37C");
      return;
    }
    this.startRequestInFlight = true;
    try {
      const result = await MatchService.start(this.match.id, MatchService.operationId());
      if (result.status === "ok" && result.value) {
        this.match = result.value;
        this.syncBackendRunning();
      } else if (result.code === "MATCH_NOT_READY") {
        this.statusText?.setText("O servidor ainda não vê todos prontos. Tente de novo.").setColor("#FFD37C");
      } else {
        this.statusText?.setText("Não foi possível iniciar a corrida.").setColor("#ff8a8a");
      }
    } finally {
      this.startRequestInFlight = false;
    }
  }

  private async sendBackendHeartbeat(connected: boolean): Promise<void> {
    if (!this.match || this.heartbeatInFlight) return;
    const classificationOpen = this.phase === "finished"
      && (this.match.resultStatus === "pending" || this.match.resultStatus === "none");
    if ((this.match.state === "finished" || this.match.state === "cancelled") && !classificationOpen) return;
    this.heartbeatInFlight = true;
    try {
      const result = await MatchService.heartbeat(this.match.id, connected);
      if (result.status === "ok" && result.value) this.showRemoteResult(result.value);
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private async startMesh(): Promise<void> {
    const startId = ++this.meshStartId;
    if (!("RTCPeerConnection" in window) || !("WebSocket" in window)) {
      this.statusText?.setText("Este navegador não tem suporte ao multiplayer.").setColor("#ff8a8a");
      return;
    }

    try {
      const signaling = await resolveSignaling(this.match?.id);
      // TURN da partida primeiro: com 4 jogadores, um par sem rota direta trava a largada.
      const ice = await loadIceConfiguration(signaling.serverUrl, this.match?.id);
      if (startId !== this.meshStartId) return;
      const forceRelay = new URL(window.location.href).searchParams.get("forceRelay") === "1";
      if (ice.warning) {
        this.iceWarningText?.setText(ice.warning).setVisible(true);
        console.warn("ICE/TURN: fallback ativo", { reason: ice.diagnostic, relayAvailable: ice.relayAvailable });
      } else {
        this.iceWarningText?.setVisible(false);
      }
      if (forceRelay && !ice.relayAvailable) {
        this.statusText?.setText("Teste relay: TURN indisponível. Verifique a configuração ICE.").setColor("#ff8a8a");
        this.iceWarningText?.setText(ice.warning ?? "Teste relay exige servidor TURN ativo.").setVisible(true);
        return;
      }
      const rtcConfiguration: RTCConfiguration | undefined = forceRelay
        ? { ...ice.configuration, iceTransportPolicy: "relay" }
        : ice.configuration;

      this.mesh = new WebRtcMesh({
        localPeerId: this.localPeerId,
        roomId: this.roomId,
        signaling: signaling.transport,
        rtcConfiguration,
      });
      this.mesh.addEventListener("peerconnected", (event) => {
        const { peerId, recovered } = (event as CustomEvent<{ peerId: string; recovered: boolean }>).detail;
        this.handlePeerConnected(peerId, recovered);
      });
      this.mesh.addEventListener("peerreconnecting", (event) => {
        const { peerId } = (event as CustomEvent<{ peerId: string }>).detail;
        this.handlePeerReconnecting(peerId);
      });
      this.mesh.addEventListener("peerdisconnected", (event) => {
        const { peerId } = (event as CustomEvent<{ peerId: string }>).detail;
        this.handlePeerDisconnected(peerId);
      });
      this.mesh.addEventListener("relayerror", (event) => {
        const { peerId, url, code, reason } = (event as CustomEvent<{
          peerId: string; url: string; code: number; reason: string;
        }>).detail;
        console.warn("Falha de conectividade TURN", { peerId, url, code, reason });
        if (this.phase === "lobby") {
          this.iceWarningText?.setText(`Relay TURN sem resposta (ICE ${code}). Tentando conexão direta.`).setVisible(true);
        }
      });
      this.mesh.addEventListener("peerconnectionstate", (event) => {
        const { state } = (event as CustomEvent<{ state: RTCPeerConnectionState }>).detail;
        if (state === "failed" && this.phase === "lobby") {
          this.iceWarningText?.setText("Falha na conexão ICE. Verifique rede, acesso e servidor TURN.").setVisible(true);
        }
      });
      this.mesh.addEventListener("signalingstate", (event) => {
        const { state } = (event as CustomEvent<{ state: SignalingState }>).detail;
        this.updateSignalingStatus(state);
      });
      this.mesh.addEventListener("message", (event) => {
        const detail = (event as CustomEvent<{ peerId: string; message: MultiplayerMessage }>).detail;
        this.handleNetworkMessage(detail.peerId, detail.message);
      });
      this.mesh.addEventListener("mesherror", (event) => {
        console.error("Falha no mesh WebRTC", (event as CustomEvent<unknown>).detail);
        if (this.phase === "lobby") {
          this.statusText?.setText("Falha ao conectar com um jogador.").setColor("#ff8a8a");
          void this.sendBackendHeartbeat(false);
        }
      });
      this.mesh.addEventListener("protocolerror", (event) => {
        const detail = (event as CustomEvent<{ peerId: string; reason: string }>).detail;
        console.warn(`Pacote multiplayer rejeitado de ${detail.peerId}: ${detail.reason}`);
      });
      this.mesh.start();
    } catch (error) {
      console.error("Falha ao abrir a sinalizacao WebRTC", error);
      this.mesh = undefined;
      this.statusText?.setText("Não foi possível conectar ao servidor.").setColor("#ff8a8a");
    }
  }

  private handlePeerConnected(peerId: string, recovered: boolean): void {
    if (recovered && this.phase !== "lobby") {
      if (!this.rivals.has(peerId)) return;
      this.flashRaceMessage(`${this.displayName(peerId)} RECONECTOU`);
      this.resendRaceState();
      return;
    }
    if (this.phase !== "lobby") return;
    this.sendReady();
    void this.confirmBackendReady();
  }

  private handlePeerReconnecting(peerId: string): void {
    if (this.phase === "lobby") {
      if (this.lobbyPeers.has(peerId)) {
        this.statusText?.setText(`Recuperando conexão com ${this.displayName(peerId)}...`).setColor("#FFD37C");
      }
    } else if (this.phase !== "finished" && this.rivals.has(peerId)) {
      this.flashRaceMessage(`${this.displayName(peerId)} INSTÁVEL — RECONECTANDO (10 S)`);
    }
  }

  private handlePeerDisconnected(peerId: string): void {
    if (this.phase === "lobby") {
      this.lobbyPeers.delete(peerId);
      if (this.preparedRaceId && this.rivals.has(peerId)) {
        this.failStartHandshake(`${this.displayName(peerId)} desconectou antes da largada.`);
      }
      if (this.connectedPeerIds().length === 0) void this.sendBackendHeartbeat(false);
      this.refreshLobby();
      return;
    }
    const roster = this.roster;
    if (!roster || !this.rivals.has(peerId) || this.phase === "finished" || roster.get(peerId)?.left) return;
    roster.markLeft(peerId);
    const finishedBeforeLeaving = Boolean(roster.get(peerId)?.result);
    if (!finishedBeforeLeaving) this.rivals.get(peerId)?.sprite?.setVisible(false);
    const anyRivalFinished = roster.rivalIds.some((id) => roster.get(id)?.result);
    if (roster.connectedRivalIds().length === 0 && !anyRivalFinished) {
      // Na contagem regressiva ninguém vence: a corrida é cancelada.
      if (this.phase === "countdown") {
        this.cancelRaceOnCountdown();
        return;
      }
      this.showDisconnectVictory();
      this.time.delayedCall(MATCH_PRESENCE_LEASE_MS + 1_000, () => void this.recoverAbandonedMatch());
      return;
    }
    this.flashRaceMessage(
      `${this.displayName(peerId)} ${finishedBeforeLeaving ? "SAIU — RESULTADO MANTIDO" : "SAIU DA CORRIDA"}`,
    );
    this.checkAllSettled();
  }

  private handleNetworkMessage(peerId: string, message: MultiplayerMessage): void {
    switch (message.type) {
      case "peer-state":
        if (!this.isRemoteTimestampCurrent(peerId, message.sentAt)) return;
        this.updateRemoteClock(peerId, message.sentAt);
        this.playerNames.set(peerId, sanitizeName(message.name) || shortId(peerId));
        if (this.phase !== "lobby") return;
        if (message.ready) {
          this.lobbyPeers.set(peerId, { seenAt: Date.now(), connectedPeers: message.connectedPeers });
        } else {
          this.lobbyPeers.delete(peerId);
        }
        this.refreshLobby();
        break;
      case "race-prepare":
        if (this.isRemoteTimestampCurrent(peerId, message.sentAt)) {
          this.updateRemoteClock(peerId, message.sentAt);
          this.handleRacePrepare(peerId, message.raceId, message.participants);
        }
        break;
      case "race-ready":
        if (this.isRemoteTimestampCurrent(peerId, message.sentAt)) {
          this.updateRemoteClock(peerId, message.sentAt);
          this.handleRaceReady(peerId, message.raceId);
        }
        break;
      case "race-start":
        this.handleRaceStart(peerId, message.raceId, message.startAt);
        break;
      case "race-start-ack":
        this.handleRaceStartAck(peerId, message.raceId, message.startAt);
        break;
      case "player-snapshot": {
        const rival = this.rivals.get(peerId);
        if (rival && this.isSnapshotConsistent(rival, message)) {
          this.updateRemoteClock(peerId, message.sentAt);
          this.applyRemoteSnapshot(rival, message);
        }
        break;
      }
      case "race-finish": {
        const rival = this.rivals.get(peerId);
        if (rival && this.isRaceMessageCurrent(message.raceId)) this.handleRemoteFinish(rival, message);
        break;
      }
      case "race-dnf":
        if (!this.rivals.has(peerId) || !this.isRaceMessageCurrent(message.raceId)) return;
        this.roster?.markDnf(peerId);
        this.checkAllSettled();
        break;
      case "rematch-offer":
        this.receiveRematchOffer(message.matchId, message.inviteCode);
        break;
      case "rematch-ack":
        this.receiveRematchReceipt(message.matchId, message.inviteCode);
        break;
      case "rematch-accept":
        this.receiveRematchAccept(message.matchId, message.inviteCode);
        break;
      case "rematch-go":
        this.receiveRematchGo(message.matchId, message.inviteCode);
        break;
      case "rematch-decline":
        this.receiveRematchDecline(peerId, message.matchId, message.inviteCode);
        break;
    }
  }

  /** Presença P2P no lobby (nome e malha) e, depois da largada no servidor, o handshake. */
  private sendReady(): void {
    this.mesh?.broadcast({
      type: "peer-state",
      protocolVersion: MULTIPLAYER_PROTOCOL_VERSION,
      ready: true,
      sentAt: Date.now(),
      name: this.localName(),
      connectedPeers: this.connectedPeerIds().slice(0, MAX_RACE_PARTICIPANTS - 1),
    });
    this.refreshLobby();
    const pending = this.pendingPrepare;
    if (pending) {
      this.pendingPrepare = undefined;
      this.handleRacePrepare(pending.peerId, pending.raceId, pending.participants);
    }
    if (this.backendReady) {
      this.tryScheduleRace();
    } else if (this.isHost() && this.lobbyParticipants().length >= MAX_RACE_PARTICIPANTS && !this.startBlocker()) {
      void this.requestStart(true);
    }
  }

  private refreshLobby(): void {
    if (this.phase !== "lobby") return;
    const participants = this.lobbyParticipants();
    const connected = new Set(this.connectedPeerIds());
    const lines = participants.map((id) => {
      const host = this.match?.hostUserId === id ? "★ " : "  ";
      const you = id === this.localPeerId ? " (você)" : "";
      const state = id === this.localPeerId
        ? (this.match?.ready[id] ? "pronto" : "aguardando conexão")
        : !connected.has(id) ? "conectando..." : this.match?.ready[id] ? "pronto" : "confirmando";
      return `${host}${this.displayName(id)}${you} — ${state}`;
    });
    this.peersText?.setText([`JOGADORES ${participants.length}/${MAX_RACE_PARTICIPANTS}`, ...lines].join("\n"));
    if (this.preparedRaceId || this.backendReady || this.startRequestInFlight || !this.match) return;
    if (participants.length < MIN_RACE_PARTICIPANTS) {
      if (connected.size === 0) this.updateSignalingStatus(this.lastSignalingState);
      else this.statusText?.setText(`Aguardando jogadores (mínimo ${MIN_RACE_PARTICIPANTS})...`).setColor("#FFD37C");
      return;
    }
    const blocker = this.startBlocker();
    if (this.isHost()) {
      this.statusText?.setText(blocker ?? "Você é o anfitrião: ENTER / A para largar").setColor(blocker ? "#FFD37C" : "#7CFCEA");
    } else {
      this.statusText?.setText(blocker ?? `Aguardando ${this.displayName(this.match.hostUserId)} iniciar...`)
        .setColor(blocker ? "#FFD37C" : "#7CFCEA");
    }
  }

  private setupRivals(peerIds: string[]): void {
    this.rivals.clear();
    const order = this.match ? MatchService.participants(this.match) : [this.localPeerId, ...peerIds];
    peerIds.forEach((peerId) => {
      this.rivals.set(peerId, {
        peerId,
        color: colorForSlot(order.indexOf(peerId)),
        lastSequence: -1,
        lastSentAt: 0,
        lastCredits: 0,
        checkpointReached: false,
      });
    });
    this.roster = new RaceRoster(this.localPeerId, peerIds, FINISH_WINDOW_MS);
  }

  /** Anfitrião, depois da largada no servidor: abre o handshake P2P com a composição do servidor. */
  private tryScheduleRace(): void {
    if (!this.backendReady) return;
    if (
      this.phase !== "lobby" ||
      this.preparedRaceId ||
      Date.now() < this.nextStartAttemptAt ||
      !this.match ||
      !this.isHost()
    ) {
      return;
    }
    const participants = MatchService.participants(this.match);
    const others = participants.filter((id) => id !== this.localPeerId);
    const connected = new Set(this.connectedPeerIds());
    const reachable = others.filter((id) => connected.has(id));
    const waitedMs = Date.now() - this.backendRunningAt;
    // Quem caiu entre a largada no servidor e o handshake tem alguns segundos para voltar.
    if (reachable.length < others.length && waitedMs < START_HANDSHAKE_TIMEOUT_MS) {
      this.statusText?.setText("Aguardando a conexão de todos os corredores...").setColor("#FFD37C");
      return;
    }
    if (reachable.length === 0) {
      this.handleLobbyAbandoned();
      return;
    }
    const raceId = randomToken(12);
    this.preparedRaceId = raceId;
    this.raceReadyPeers.clear();
    this.raceStartAckPeers.clear();
    this.expectedReadyPeers.clear();
    reachable.forEach((id) => this.expectedReadyPeers.add(id));
    this.setupRivals(others);
    this.statusText?.setText("Aguardando confirmação dos jogadores...").setColor("#FFD37C");
    this.mesh?.broadcast({
      type: "race-prepare",
      protocolVersion: MULTIPLAYER_PROTOCOL_VERSION,
      raceId,
      sentAt: Date.now(),
      participants,
    });
    this.armStartHandshakeTimeout(raceId);
  }

  /** Todos os rivais sumiram depois da largada no servidor: ninguém vence. */
  private handleLobbyAbandoned(): void {
    if (this.abandonedLobbyHandled || !this.match) return;
    this.abandonedLobbyHandled = true;
    this.statusText?.setText("Os rivais saíram antes da largada. ESC para voltar.").setColor("#FFD37C");
    void MatchService.leave(this.match.id, this.leaveOperationId);
  }

  /**
   * Convidado: só confirma a largada do anfitrião registrado no servidor, com a
   * mesma composição do servidor e com DataChannel aberto para todos os outros.
   */
  private handleRacePrepare(peerId: string, raceId: string, participants: string[]): void {
    if (this.phase !== "lobby" || this.preparedRaceId === raceId) return;
    if (!this.backendReady || !this.match) {
      this.pendingPrepare = { peerId, raceId, participants };
      void this.refreshBackendReady();
      return;
    }
    const serverParticipants = MatchService.participants(this.match);
    if (peerId !== this.match.hostUserId || !sameParticipants(participants, serverParticipants)) {
      console.warn("race-prepare rejeitado: anfitrião ou composição diferentes do servidor", { peerId, participants });
      return;
    }
    if (!participants.includes(this.localPeerId)) return;
    const others = participants.filter((id) => id !== this.localPeerId);
    const connected = new Set(this.connectedPeerIds());
    // Mesma tolerância do anfitrião: quem não voltou à malha a tempo larga como ausente.
    const waitedMs = Date.now() - this.backendRunningAt;
    if (others.some((id) => !connected.has(id)) && waitedMs < START_HANDSHAKE_TIMEOUT_MS) {
      // Ainda falta DataChannel com alguém: confirma quando a malha fechar (ou o anfitrião tenta de novo).
      this.pendingPrepare = { peerId, raceId, participants };
      this.statusText?.setText("Conectando a todos os corredores antes da largada...").setColor("#FFD37C");
      return;
    }
    // Uma nova tentativa do anfitrião substitui a anterior, que ele já abandonou.
    this.clearStartHandshakeTimer();
    this.preparedRaceId = raceId;
    this.recoverableRaceId = undefined;
    this.announcedRaceStartAt = 0;
    this.setupRivals(others);
    this.statusText?.setText("Pronto. Aguardando confirmação da largada...").setColor("#7CFCEA");
    this.mesh?.broadcast({
      type: "race-ready",
      protocolVersion: MULTIPLAYER_PROTOCOL_VERSION,
      raceId,
      sentAt: Date.now(),
    });
    this.armStartHandshakeTimeout(raceId, START_GUEST_WAIT_MS);
  }

  private handleRaceReady(peerId: string, raceId: string): void {
    if ((this.phase === "countdown" || this.phase === "racing") &&
      raceId === this.preparedRaceId && this.isHost() && this.rivals.has(peerId)) {
      this.broadcastRaceStart(raceId, this.raceStartAt);
      return;
    }
    if (
      this.phase !== "lobby" ||
      raceId !== this.preparedRaceId ||
      !this.isHost() ||
      !this.rivals.has(peerId)
    ) {
      return;
    }
    this.raceReadyPeers.add(peerId);
    if ([...this.expectedReadyPeers].some((id) => !this.raceReadyPeers.has(id))) return;
    this.clearStartHandshakeTimer();
    const startAt = Date.now() + START_COUNTDOWN_MS;
    this.broadcastRaceStart(raceId, startAt);
    this.scheduleRace(raceId, startAt);
  }

  private handleRaceStart(peerId: string, raceId: string, remoteStartAt: number): void {
    if (
      !this.match ||
      peerId !== this.match.hostUserId ||
      peerId === this.localPeerId
    ) {
      return;
    }
    // Duplicatas são esperadas: o ACK pode se perder mesmo depois de o
    // convidado ter recebido a largada. Reconfirmar sem reiniciar o relógio.
    if (this.phase === "countdown" || this.phase === "racing") {
      if (raceId === this.preparedRaceId && remoteStartAt === this.announcedRaceStartAt) {
        this.ackRaceStart(raceId, remoteStartAt);
      }
      return;
    }
    if (this.phase !== "lobby" || (raceId !== this.preparedRaceId && raceId !== this.recoverableRaceId)) return;
    const localStartAt = remoteStartAt + (this.clockOffsets.get(peerId) ?? 0);
    const leadTime = localStartAt - Date.now();
    if (leadTime < -START_RECOVERY_MS || leadTime > START_MAX_LEAD_MS) {
      this.failStartHandshake("Largada rejeitada por horário inconsistente.");
      return;
    }
    if (raceId === this.recoverableRaceId) {
      const others = MatchService.participants(this.match).filter((id) => id !== this.localPeerId);
      this.setupRivals(others);
    }
    this.clearStartHandshakeTimer();
    this.announcedRaceStartAt = remoteStartAt;
    this.recoverableRaceId = undefined;
    this.scheduleRace(raceId, localStartAt);
    this.ackRaceStart(raceId, remoteStartAt);
    if (leadTime < START_MIN_LEAD_MS) this.flashRaceMessage("LARGADA RECUPERADA — TEMPO CONTINUA");
  }

  private ackRaceStart(raceId: string, startAt: number): void {
    this.mesh?.broadcast({
      type: "race-start-ack",
      protocolVersion: MULTIPLAYER_PROTOCOL_VERSION,
      raceId,
      startAt,
    });
  }

  private handleRaceStartAck(peerId: string, raceId: string, startAt: number): void {
    if (!this.isHost() || (this.phase !== "countdown" && this.phase !== "racing") ||
      raceId !== this.preparedRaceId || startAt !== this.raceStartAt || !this.expectedReadyPeers.has(peerId)) return;
    this.raceStartAckPeers.add(peerId);
  }

  private broadcastRaceStart(raceId: string, startAt: number): void {
    this.mesh?.broadcast({
      type: "race-start",
      protocolVersion: MULTIPLAYER_PROTOCOL_VERSION,
      raceId,
      startAt,
    });
  }

  private retryRaceStart(time: number): void {
    if (!this.isHost() || !this.preparedRaceId ||
      [...this.expectedReadyPeers].every((id) => this.raceStartAckPeers.has(id)) ||
      time - this.lastRaceStartRetryAt < START_RETRY_MS) return;
    this.lastRaceStartRetryAt = time;
    this.broadcastRaceStart(this.preparedRaceId, this.raceStartAt);
  }

  private armStartHandshakeTimeout(raceId: string, timeoutMs = START_HANDSHAKE_TIMEOUT_MS): void {
    this.clearStartHandshakeTimer();
    this.startHandshakeTimer = this.time.delayedCall(timeoutMs, () => {
      if (this.phase === "lobby" && this.preparedRaceId === raceId) {
        this.failStartHandshake("Nem todos confirmaram a largada. Tentando novamente...");
      }
    });
  }

  private clearStartHandshakeTimer(): void {
    this.startHandshakeTimer?.remove(false);
    this.startHandshakeTimer = undefined;
  }

  private failStartHandshake(message: string): void {
    this.clearStartHandshakeTimer();
    if (!this.isHost() && this.preparedRaceId) this.recoverableRaceId = this.preparedRaceId;
    this.preparedRaceId = undefined;
    this.raceReadyPeers.clear();
    this.raceStartAckPeers.clear();
    this.expectedReadyPeers.clear();
    this.rivals.clear();
    this.roster = undefined;
    this.nextStartAttemptAt = Date.now() + 2_000;
    this.statusText?.setText(message).setColor("#FFD37C");
  }

  private scheduleRace(raceId: string, startAt: number): void {
    if (this.phase !== "lobby") return;
    this.preparedRaceId = raceId;
    this.phase = "countdown";
    this.raceStartAt = startAt;
    this.createRaceWorld();
    this.updateCountdown();
  }

  private createRaceWorld(): void {
    mobileControls.setGameplayAbilities(ALL_ABILITIES);
    this.lobbyObjects.forEach((object) => object.setVisible(false));
    this.physics.world.gravity.y = GRAVITY_Y;
    this.runtime = new TiledPhase5Runtime(
      this,
      new Set(),
      {
        onCreditCollected: (id) => this.handleCreditCollected(id),
        onCheckpoint: (_id, x, y) => this.handleCheckpoint(x, y),
        onEndGate: () => this.handleLocalFinish(),
      },
      {
        mapKey: TILED_MULTIPLAYER_MAP_KEY,
        tilesets: TILED_MULTIPLAYER_TILESETS,
        offsetY: TILED_MULTIPLAYER_OFFSET_Y,
        creditValue: 1,
        contextLabel: TILED_MULTIPLAYER_NAME,
        timeSource: () => Math.max(0, Date.now() - this.raceStartAt),
        endLabel: "LINHA DE CHEGADA",
      },
    );
    this.raceSpawn = { ...this.runtime.spawn };
    this.checkpoint = { ...this.runtime.spawn };
    this.raceLength = this.runtime.lengthPx;
    this.raceEndX = this.runtime.endGateX;
    this.physics.world.setBounds(0, 0, this.raceLength + SCREEN_WIDTH, SCREEN_HEIGHT);
    this.cameras.main.setBounds(0, 0, this.raceLength + SCREEN_WIDTH, SCREEN_HEIGHT);

    this.player = new Player(
      this,
      this.raceSpawn.x,
      this.raceSpawn.y,
      ALL_ABILITIES,
      this.input$,
      {
        onDeath: () => this.handlePlayerDeath(),
        onScanPulse: (active) => this.handleScanPulse(active),
      }
    );
    this.player.sprite.setDepth(20);
    this.runtime.registerPhysics(this.player);

    const body = this.player.sprite.body as Phaser.Physics.Arcade.Body;
    body.setAllowGravity(false);
    this.player.sprite.setVelocity(0, 0);

    const connected = new Set(this.connectedPeerIds());
    [...this.rivals.values()].forEach((rival, index) => {
      rival.sprite = this.add
        .sprite(this.raceSpawn.x - 40 * (index + 1), this.raceSpawn.y, ALEX_DASH_TEXTURE_KEY)
        .setOrigin(0.5, 1)
        .setTint(Phaser.Display.Color.HexStringToColor(rival.color).color)
        .setAlpha(0.68)
        .setDepth(19); // atrás de Alex: os rivais não cobrem o jogador na largada
      rival.sprite.anims.play(alexRunAnimationKey(ALEX_DASH_TEXTURE_KEY), true);
      // Corredor registrado no servidor que não voltou à malha a tempo: largada sem ele.
      if (!connected.has(rival.peerId)) {
        this.roster?.markLeft(rival.peerId);
        rival.sprite.setVisible(false);
      }
    });

    this.createRaceHud();
  }

  private createRaceHud(): void {
    const centerX = this.scale.width / 2;
    const centerY = this.scale.height / 2;
    const hudPanel = this.add
      .rectangle(0, 0, this.scale.width, 82, 0x05050a, 0.88)
      .setOrigin(0, 0)
      .setScrollFactor(0)
      .setDepth(1000);
    this.registerViewportLayout(() => hudPanel.setDisplaySize(this.scale.width, 82));
    this.timerText = this.add
      .text(centerX, 18, "00:00.000", textStyle("#FFD37C", "28px"))
      .setOrigin(0.5, 0)
      .setScrollFactor(0)
      .setDepth(1001);
    this.creditsText = this.add
      .text(24, 18, `CRÉDITOS 0/${TILED_MULTIPLAYER_CREDIT_COUNT}`, textStyle("#7CFCEA", "18px"))
      .setScrollFactor(0)
      .setDepth(1001);
    this.dashText = this.add
      .text(24, 46, "DASH PRONTO", textStyle("#8cf7ff", "16px"))
      .setScrollFactor(0)
      .setDepth(1001);
    // Uma linha por rival, na cor dele (a mesma do sprite e de todas as telas).
    [...this.rivals.values()].forEach((rival, index) => {
      rival.hudText = this.add
        .text(this.scale.width - 24, (isMobileViewport() ? 170 : 8) + index * 22, "", {
          ...textStyle(rival.color, "15px"),
          ...(isMobileViewport() ? { backgroundColor: "#05050acc", padding: { x: 5, y: 3 } } : {}),
        })
        .setOrigin(1, 0)
        .setScrollFactor(0)
        .setDepth(1001);
    });
    this.countdownText = this.add
      .text(centerX, centerY, "", textStyle("#FFD37C", "72px"))
      .setOrigin(0.5)
      .setScrollFactor(0)
      .setDepth(1200);
    this.notificationText = this.add
      .text(centerX, 105, "", {
        ...textStyle("#7CFCEA", "20px"),
        backgroundColor: "#05050acc",
        padding: { x: 12, y: 8 },
      })
      .setOrigin(0.5)
      .setScrollFactor(0)
      .setDepth(1100)
      .setVisible(false);
    const controlsHint = this.add
      .text(
        centerX,
        this.scale.height - (isMobileViewport() ? 100 : 18),
        this.controlsHint(),
        textStyle("#8892b0", "13px")
      )
      .setOrigin(0.5, 1)
      .setScrollFactor(0)
      .setDepth(1001);
    this.registerViewportLayout(() => {
      this.timerText?.setX(this.scale.width / 2);
      this.rivals.forEach((rival) => rival.hudText?.setX(this.scale.width - 24));
      this.countdownText?.setPosition(this.scale.width / 2, this.scale.height / 2);
      this.notificationText?.setX(this.scale.width / 2);
      controlsHint.setPosition(this.scale.width / 2, this.scale.height - (isMobileViewport() ? 100 : 18));
    });
  }

  private controlsHint(): string {
    if (isMobileViewport()) return "CONTROLES NA TELA";
    const gamepad = (this.input.gamepad?.total ?? 0) > 0;
    const label = (action: GameplayControlAction): string =>
      gamepad ? GAMEPAD_BINDING_LABELS[action] : keyboardBindingLabel(action);
    return [
      `PULO ${label("jump")}`,
      `SLIDE ${label("slide")}`,
      `ATAQUE ${label("attack")}`,
      `SCAN ${label("scan")}`,
      `DASH ${label("dash")}`,
    ].join("  •  ");
  }

  private updateCountdown(): void {
    const remaining = this.raceStartAt - Date.now();
    if (remaining > 0) {
      const second = Math.max(1, Math.ceil(remaining / 1000));
      if (second !== this.lastCountdownSecond) {
        this.lastCountdownSecond = second;
        AudioManager.playSfx(this, SFX.uiSelect, { volume: 0.6 });
      }
      this.countdownText?.setText(String(second));
      return;
    }

    this.phase = "racing";
    this.lastCountdownSecond = 0;
    AudioManager.playSfx(this, SFX.uiConfirm, { volume: 0.6 });
    this.countdownText?.setText("CORRA!");
    this.time.delayedCall(650, () => this.countdownText?.setVisible(false));
    if (this.player) {
      (this.player.sprite.body as Phaser.Physics.Arcade.Body).setAllowGravity(true);
      this.player.respawn(this.raceSpawn.x, this.raceSpawn.y);
    }
  }

  /** Para Alex e todos os loops pertencentes à corrida, inclusive drones. */
  private freezePlayer(): void {
    this.player?.sprite.setVelocity(0, 0);
    if (this.player?.sprite.body) this.player.sprite.body.enable = false;
    this.handleScanPulse(false);
    AudioManager.stopAllLoopsForScene(this);
  }

  private handleDashStart(): void {
    this.dashText?.setText("DASH RECARREGANDO").setColor("#7896a8");
  }

  private handleDashReady(): void {
    this.dashText?.setText("DASH PRONTO").setColor("#8cf7ff");
  }

  private handleCreditCollected(id: string): void {
    if (this.collectedCredits.has(id)) return;
    this.collectedCredits.add(id);
    AudioManager.playSfx(this, SFX.credit, { volume: 0.42 });
    this.creditsText?.setText(`CRÉDITOS ${this.collectedCredits.size}/${TILED_MULTIPLAYER_CREDIT_COUNT}`);
  }

  private handleCheckpoint(x: number, y: number): void {
    this.checkpoint = { x, y };
    this.checkpointReached = true;
    this.checkpointsReached += 1;
    // Toque curto: o sfx-checkpoint da campanha é um loop longo da animação da TV.
    AudioManager.playSfx(this, SFX.uiConfirm, { volume: 0.5 });
    this.flashRaceMessage(`CHECKPOINT ${this.checkpointsReached}/${TILED_MULTIPLAYER_CHECKPOINT_COUNT}`);
  }

  private localSettled(): boolean {
    return this.roster?.isSettled(this.localPeerId) ?? false;
  }

  private handlePlayerDeath(): void {
    if (this.phase !== "racing" || this.respawning || this.localSettled()) return;
    this.respawning = true;
    this.handleScanPulse(false);
    this.cameras.main.shake(160, 0.01);
    this.flashRaceMessage("FALHA — CRONÔMETRO CONTINUA");
    this.time.delayedCall(700, () => {
      if (this.phase !== "racing" || this.localSettled() || !this.player) return;
      this.runtime?.resetMutableObstacles();
      this.player.respawn(this.checkpoint.x, this.checkpoint.y);
      this.handleDashReady(); // o respawn zera a recarga sem emitir o evento
      this.respawning = false;
    });
  }

  private handleScanPulse(active: boolean): void {
    // O pulso circular do Player já comunica o scan. Um retângulo ciano
    // sobre o viewport inteiro tingia cenário e HUD no multiplayer.
    this.runtime?.setScanActive(active);
  }

  private handleLocalFinish(): void {
    const roster = this.roster;
    if (this.phase !== "racing" || !roster || this.localSettled()) return;
    const rawTimeMs = Math.max(0, Date.now() - this.raceStartAt);
    roster.recordFinish(this.localPeerId, { rawTimeMs, credits: this.collectedCredits.size });
    AudioManager.playSfx(this, SFX.phaseClear, { volume: 0.62 });
    this.freezePlayer();
    this.mesh?.broadcast({
      type: "race-finish",
      protocolVersion: MULTIPLAYER_PROTOCOL_VERSION,
      raceId: this.preparedRaceId!,
      rawTimeMs,
      credits: this.collectedCredits.size,
      deadlineAt: roster.deadlineAt(this.raceStartAt)!,
    });
    this.flashRaceMessage(
      roster.effectiveResult(this.localPeerId) ? "VOCÊ TERMINOU — AGUARDANDO RIVAIS" : "FORA DO LIMITE DE 20 S — DNF",
    );
    this.checkAllSettled();
  }

  private handleRemoteFinish(rival: Rival, message: RaceFinishMessage): void {
    const roster = this.roster;
    if ((this.phase !== "racing" && this.phase !== "countdown") || !roster) return;
    const record = roster.get(rival.peerId);
    if (!record || record.result || record.dnf) return;
    const convertedDeadline = message.deadlineAt + (this.clockOffsets.get(rival.peerId) ?? 0);
    // O prazo do remetente parte do menor tempo que ele conhecia: nunca depois do
    // próprio tempo + 20 s, nem antes do menor tempo plausível de corrida.
    const latestDeadline = this.raceStartAt + message.rawTimeMs + FINISH_WINDOW_MS;
    const earliestDeadline = this.raceStartAt + MIN_PLAUSIBLE_RACE_TIME_MS + FINISH_WINDOW_MS;
    const elapsedNow = Math.max(0, Date.now() - this.raceStartAt);
    if (
      message.credits > TILED_MULTIPLAYER_CREDIT_COUNT ||
      message.credits < rival.lastCredits ||
      message.rawTimeMs < MIN_PLAUSIBLE_RACE_TIME_MS ||
      message.rawTimeMs > MAX_RACE_DURATION_MS ||
      message.rawTimeMs > elapsedNow + FINISH_CONSISTENCY_TOLERANCE_MS ||
      convertedDeadline > latestDeadline + FINISH_CONSISTENCY_TOLERANCE_MS ||
      convertedDeadline < earliestDeadline - FINISH_CONSISTENCY_TOLERANCE_MS ||
      (rival.target !== undefined && rival.target.x < this.raceEndX - SCREEN_WIDTH * 2)
    ) {
      console.warn("race-finish rejeitado por valores inconsistentes", message);
      return;
    }
    const firstToFinish = roster.firstFinishRawMs() === undefined;
    roster.recordFinish(rival.peerId, {
      rawTimeMs: Math.max(0, message.rawTimeMs),
      credits: Phaser.Math.Clamp(Math.floor(message.credits), 0, TILED_MULTIPLAYER_CREDIT_COUNT),
    });
    if (!this.localSettled()) {
      const name = this.displayName(rival.peerId);
      this.flashRaceMessage(firstToFinish ? `${name} TERMINOU — VOCÊ TEM 20 S` : `${name} TERMINOU`);
    }
    this.checkAllSettled();
  }

  /** Placar só aparece quando todos chegaram, saíram ou receberam DNF. */
  private checkAllSettled(): void {
    const roster = this.roster;
    if ((this.phase !== "racing" && this.phase !== "countdown") || !roster || !this.localSettled()) return;
    if (roster.allSettled()) {
      this.showResults();
    } else if (!roster.effectiveResult(this.localPeerId)) {
      this.flashRaceMessage("DNF — AGUARDANDO RIVAIS");
    }
  }

  /** O prazo é derivado do menor tempo conhecido e muda se um tempo menor chegar fora de ordem. */
  private checkFinishDeadline(): void {
    const roster = this.roster;
    const deadline = roster?.deadlineAt(this.raceStartAt);
    if (!roster || deadline === undefined || Date.now() < deadline || this.phase !== "racing") return;
    if (!this.localSettled()) {
      roster.markDnf(this.localPeerId);
      this.freezePlayer();
      this.broadcastDnf();
    }
    if (Date.now() >= deadline + RESULT_NETWORK_GRACE_MS) roster.expireUnsettled();
    this.checkAllSettled();
  }

  private showResults(): void {
    if (this.phase === "finished" || !this.roster) return;
    this.phase = "finished";
    this.freezePlayer();
    const verdict = this.disconnectAward ? "VITÓRIA — ABANDONO" : this.roster.verdictFor(this.localPeerId);
    this.resultDetails = this.disconnectAward
      ? "TODOS OS RIVAIS DESCONECTARAM\nA vitória entra no histórico quando o servidor confirmar a ausência."
      : this.formatStandings(this.roster.standings());
    this.showResultOverlay("RESULTADO PROVISÓRIO", `${verdict}\n${this.resultDetails}`);
    void this.persistResult();
  }

  private persistResult(): void {
    if (this.resultPersisted || this.raceCancelled || !this.roster || !this.match) return;
    if (MatchService.participants(this.match).length < MIN_RACE_PARTICIPANTS) return;
    const session = CloudSession.current();
    if (!session) return;
    const watchedMatchId = this.match.id;
    MatchResultSync.watch(this.finishOperationId, (match) => {
      if (this.returning || this.match?.id !== watchedMatchId) return;
      if (!match) {
        this.resultPersisted = true;
        this.paintResult("RESULTADO REJEITADO", MatchResultSync.pendingNotice() || "O servidor recusou este resultado.");
        return;
      }
      this.resultPersisted = true;
      this.showRemoteResult(match);
    });
    if (this.disconnectAward) {
      MatchResultSync.enqueue({
        kind: "disconnect",
        matchId: this.match.id,
        operationId: this.finishOperationId,
      });
      this.flashRaceMessage("RESULTADO AINDA NÃO CONFIRMADO");
      return;
    }
    // Todos declaram o mesmo placar derivado dos tempos: o servidor confirma por consenso.
    const { result, observed } = this.roster.submission();
    MatchResultSync.enqueue({
      kind: "finish",
      matchId: this.match.id,
      operationId: this.finishOperationId,
      result,
      observed,
    });
  }

  private announceFinalResult(): void {
    if (this.match?.state !== "finished") return;
    if (this.match.result?.reason === "abandon") {
      this.flashRaceMessage("RIVAIS NÃO CONFIRMARAM — CLASSIFICAÇÃO POR ABANDONO");
    } else if (this.match.result?.reason === "inconclusive") {
      this.flashRaceMessage("SEM CLASSIFICAÇÃO — RESULTADO INCONCLUSIVO");
    }
  }

  /** Colunas de largura fixa: a fonte é monoespaçada e as linhas ficam alinhadas. */
  private formatStandings(standings: Standing[]): string {
    const header = `${"".padEnd(3)}${"".padEnd(14)}  ${"BRUTO".padEnd(9)}  ${"CR".padEnd(5)}  AJUSTADO`;
    const lines = standings.map((entry) => {
      const position = (entry.place ? `${entry.place}º` : "-").padEnd(3);
      const you = entry.id === this.localPeerId ? "*" : " ";
      const label = `${you}${this.displayName(entry.id).slice(0, 13)}`.padEnd(14);
      if (!entry.result) return `${position}${label}  ${entry.left ? "SAIU" : "DNF"}`;
      const credits = `${String(entry.result.credits).padStart(2)} cr`;
      return `${position}${label}  ${formatTime(entry.result.rawTimeMs)}  ${credits}  ${formatTime(adjustedTime(entry.result))}`;
    });
    return [header, ...lines].join("\n");
  }

  /** Placar confirmado pelo servidor: substitui o provisório para todos verem o mesmo. */
  private serverStandings(match: RemoteMatch): Standing[] | undefined {
    const standings = match.result?.standings;
    if (!standings?.length) return undefined;
    const departed = new Set(match.departedUserIds ?? []);
    return standings.map((entry) => ({
      id: entry.userId,
      place: entry.place ?? undefined,
      result: entry.dnf || entry.rawTimeMs === null ? undefined : { rawTimeMs: entry.rawTimeMs, credits: entry.credits },
      dnf: entry.dnf && !departed.has(entry.userId),
      left: entry.dnf && departed.has(entry.userId),
    }));
  }

  private showDisconnectVictory(): void {
    if (this.phase === "finished") return;
    this.disconnectAward = true;
    this.roster?.expireUnsettled();
    this.showResults();
  }

  /** Todos os rivais caíram antes do "CORRA!": ninguém vence uma corrida que não começou. */
  private cancelRaceOnCountdown(): void {
    if (this.phase === "finished") return;
    this.phase = "finished";
    this.raceCancelled = true;
    this.freezePlayer();
    this.showResultOverlay(
      "CORRIDA CANCELADA",
      "Os rivais desconectaram durante a contagem regressiva.\nNinguém vence e nada entra no histórico.",
    );
    if (this.match) void MatchService.leave(this.match.id, this.leaveOperationId);
  }

  private async recoverAbandonedMatch(): Promise<void> {
    if (!this.match || this.match.state === "finished" || this.match.state === "cancelled") return;
    const result = await MatchService.recover(this.match.id, this.recoverOperationId);
    if (result.status === "ok" && result.value) {
      this.match = result.value;
      this.resultPersisted = this.match.state === "finished";
    } else if (result.status === "conflict" && result.code === "MATCH_CONFLICT" && !this.returning) {
      this.time.delayedCall(1_000, () => void this.recoverAbandonedMatch());
    }
  }

  private showResultOverlay(verdict: string, details: string): void {
    this.countdownText?.setVisible(false);
    this.rematchAllowedAt = this.time.now + REMATCH_GUARD_MS;
    const color = verdict.startsWith("VITÓRIA") ? "#7CFC9A" : verdict.startsWith("DERROTA") ? "#ff8a8a" : "#FFD37C";
    const centerX = this.scale.width / 2;
    const centerY = this.scale.height / 2;
    const resultPanel = this.add
      .rectangle(centerX, centerY, Math.min(880, this.scale.width - 64), RESULT_PANEL_HEIGHT, 0x05050a, 0.96)
      .setStrokeStyle(3, Phaser.Display.Color.HexStringToColor(color).color)
      .setScrollFactor(0)
      .setDepth(2000);
    const lines: Array<[number, string, string, string]> = [
      [centerY + RESULT_OFFSETS[0], verdict, color, "48px"],
      [centerY + RESULT_OFFSETS[1], details, "#e8ecff", "18px"],
      [centerY + RESULT_OFFSETS[2], isMobileViewport()
        ? "TOQUE EM OK: REVANCHE    VOLTAR: MENU"
        : "ENTER / A: revanche    ESC / B: voltar ao menu", "#8892b0", "16px"],
    ];
    const resultTexts = lines.map(([y, content, textColor, size]) => (
      this.add.text(centerX, y, content, textStyle(textColor, size))
        .setOrigin(0.5)
        .setScrollFactor(0)
        .setDepth(2001)
    ));
    this.resultTitle = resultTexts[0];
    this.resultBody = resultTexts[1];
    this.registerViewportLayout(() => {
      const currentCenterY = this.scale.height / 2;
      resultPanel
        .setPosition(this.scale.width / 2, currentCenterY)
        .setDisplaySize(Math.min(880, this.scale.width - 64), RESULT_PANEL_HEIGHT);
      resultTexts.forEach((text, index) => {
        text.setPosition(this.scale.width / 2, currentCenterY + RESULT_OFFSETS[index]);
      });
    });
  }

  private paintResult(title: string, details: string): void {
    const color = title.startsWith("VITÓRIA") ? "#7CFC9A" : title.startsWith("DERROTA") ? "#ff8a8a" : "#FFD37C";
    this.resultTitle?.setText(title).setColor(color);
    this.resultBody?.setText(details);
  }

  private showRemoteResult(match: RemoteMatch): void {
    const previous = this.match?.resultStatus;
    this.match = match;
    if (match.state === "cancelled") this.raceCancelled = true;
    if (match.state === "cancelled" && this.phase !== "finished") {
      this.clearStartHandshakeTimer();
      this.phase = "finished";
      this.freezePlayer();
      this.showResultOverlay("CORRIDA CANCELADA", "A partida foi cancelada no servidor.\nNinguém vence e nada entra no histórico.");
      return;
    }
    if (match.state === "finished" && this.phase === "lobby") {
      this.clearStartHandshakeTimer();
      this.phase = "finished";
      this.freezePlayer();
      this.showResultOverlay("CORRIDA ENCERRADA", "A sessão terminou antes de recuperar a largada.\nConfira o histórico no menu.");
      return;
    }
    if (this.phase !== "finished") return;
    const userId = CloudSession.current()?.profile.id || "";
    const copy = resultPanelCopy(match, userId);
    const confirmed = match.resultStatus === "confirmed" ? this.serverStandings(match) : undefined;
    if (confirmed) this.resultDetails = this.formatStandings(confirmed);
    this.paintResult(copy.title, `${copy.detail}\n\n${this.resultDetails}`);
    if (match.resultStatus === previous) return;
    if (match.resultStatus === "pending") {
      this.flashRaceMessage("RESULTADO ENVIADO — AGUARDANDO CONFIRMAÇÃO DOS RIVAIS");
    } else if (match.resultStatus === "disputed") {
      this.flashRaceMessage("RESULTADOS DIVERGENTES — CLASSIFICAÇÃO EM ANÁLISE");
    } else {
      this.announceFinalResult();
    }
  }

  private async offerRematch(): Promise<void> {
    if (this.rematchBusy || this.phase !== "finished" || !this.match || this.returning) return;
    const gate = rematchGate(this.match);
    if (!gate.allowed) {
      this.flashRaceMessage(gate.reason);
      return;
    }
    const userId = CloudSession.current()?.profile.id;
    if (userId && userId !== this.match.hostUserId) {
      if (!this.incomingRematch) {
        this.flashRaceMessage("AGUARDANDO O ANFITRIÃO ABRIR A REVANCHE");
        return;
      }
      void this.acceptRematch(this.incomingRematch);
      return;
    }
    if (!this.mesh || this.connectedPeerIds().length === 0) {
      this.flashRaceMessage("REVANCHE INDISPONÍVEL — RIVAIS DESCONECTADOS");
      return;
    }
    if (this.rematchFlow?.offer && this.rematchFlow.role === "host") {
      this.rematchBusy = true;
      this.rematchFlow = beginRematch(this.rematchFlow, null, Date.now());
      if (this.rematchFlow.action === "resend" || this.rematchFlow.action === "send") this.sendRematchOffer();
      return;
    }
    this.rematchBusy = true;
    if (!this.resultPersisted) this.persistResult();
    const previousMatchId = this.match.id;
    const generation = this.rematchGeneration;
    const created = await MatchService.create(MatchService.operationId(), "rematch");
    if (!this.rematchStillHere(generation)) {
      const matchId = created.status === "ok" ? created.value?.id : undefined;
      if (matchId && matchId !== previousMatchId) void MatchService.leave(matchId, MatchService.operationId());
      return;
    }
    const settled = settleCreatedRematch(null, created.status === "ok" ? {
      id: created.value?.id,
      inviteCode: created.value?.inviteCode,
      previousMatchId,
    } : null, true, Date.now());
    if (settled.action !== "send" || !settled.offer) {
      this.rematchBusy = false;
      this.flashRaceMessage(created.status === "conflict"
        ? "CLASSIFICAÇÃO AINDA EM PROCESSAMENTO"
        : "NÃO FOI POSSÍVEL ABRIR A REVANCHE");
      return;
    }
    this.rematchFlow = settled;
    this.sendRematchOffer();
  }

  private rematchStillHere(generation: number): boolean {
    return generation === this.rematchGeneration && !this.returning && this.sys.isActive();
  }

  private deliverRematch(type: "rematch-offer" | "rematch-ack" | "rematch-accept" | "rematch-go" | "rematch-decline"): void {
    const offer = this.rematchFlow?.offer;
    if (!offer) return;
    const delivered = this.mesh?.deliver({
      type,
      protocolVersion: MULTIPLAYER_PROTOCOL_VERSION,
      inviteCode: offer.inviteCode,
      matchId: offer.matchId,
      sentAt: Date.now(),
    });
    if (type === "rematch-offer" && delivered !== "sent") this.flashRaceMessage("REENVIANDO CONVITE DA REVANCHE");
  }

  private sendRematchOffer(): void {
    this.deliverRematch("rematch-offer");
  }

  private followRematch(now: number): void {
    const step = tickRematch(this.rematchFlow, now, this.connectedPeerIds().length > 0);
    this.rematchFlow = step;
    if (step.action === "resend" || step.action === "send") this.sendRematchOffer();
    if (step.action === "confirm") void this.confirmGuestJoined();
    if (step.action === "verify") void this.verifyRematchBeforeTimeout();
    if (step.action === "go" || step.action === "restart") this.finishRematchHandoff();
    if (step.action === "disconnected") {
      this.rematchBusy = false;
      this.flashRaceMessage("REVANCHE INDISPONÍVEL — RIVAIS DESCONECTADOS");
    }
  }

  /** Antes de cancelar por tempo, confere no backend se algum convidado já entrou. */
  private async verifyRematchBeforeTimeout(): Promise<void> {
    const offer = this.rematchFlow?.offer;
    if (!offer || this.rematchFlow?.role !== "host" || this.rematchFlow.moving || this.rematchPollInFlight) return;
    const generation = this.rematchGeneration;
    this.rematchPollInFlight = true;
    const read = await MatchService.read(offer.matchId);
    this.rematchPollInFlight = false;
    if (!this.rematchStillHere(generation) || this.rematchFlow?.offer?.matchId !== offer.matchId) return;
    const step = onVerifyResult(
      this.rematchFlow,
      { status: read.status, match: read.status === "ok" ? read.value ?? null : null },
      Date.now(),
    );
    this.rematchFlow = step;
    if (step.action === "go") {
      this.finishRematchHandoff();
    } else if (step.action === "timeout") {
      this.releaseRematch("timeout");
      this.flashRaceMessage("NENHUM RIVAL ENTROU NA REVANCHE");
    } else if (step.action === "unknown") {
      this.rematchBusy = false;
      this.flashRaceMessage("NÃO FOI POSSÍVEL CONFIRMAR A REVANCHE — ENTER PARA TENTAR DE NOVO");
    }
  }

  private async confirmGuestJoined(): Promise<void> {
    const offer = this.rematchFlow?.offer;
    if (!offer || this.rematchFlow?.role !== "host" || this.rematchFlow.moving || this.rematchPollInFlight) return;
    const generation = this.rematchGeneration;
    this.rematchPollInFlight = true;
    const read = await MatchService.read(offer.matchId);
    this.rematchPollInFlight = false;
    if (!this.rematchStillHere(generation) || this.rematchFlow?.offer?.matchId !== offer.matchId) return;
    const step = onGuestPresent(this.rematchFlow, read.status === "ok" ? read.value ?? null : null, Date.now());
    this.rematchFlow = step;
    if (step.action === "go") this.finishRematchHandoff();
  }

  private finishRematchHandoff(): void {
    if (this.returning) return;
    const step = markRematchMoving(this.rematchFlow);
    this.rematchFlow = step;
    if (step.action !== "restart" || !step.offer) return;
    if (step.role === "host") this.deliverRematch("rematch-go");
    MatchResultSync.noteSceneClosed();
    this.scene.restart({ rematchMatchId: step.offer.matchId });
  }

  private receiveRematchOffer(matchId: string, inviteCode: string): void {
    if (this.phase !== "finished" || !inviteCode || !matchId) return;
    const step = receiveRematchOffer(this.rematchFlow, { matchId, inviteCode }, Date.now());
    this.rematchFlow = step;
    if (step.action !== "seen" && step.action !== "resend-seen") return;
    this.incomingRematch = inviteCode;
    this.deliverRematch("rematch-ack");
    if (step.action === "seen") this.flashRaceMessage("REVANCHE DISPONÍVEL — ENTER / A PARA ACEITAR");
  }

  private receiveRematchReceipt(matchId: string, inviteCode: string): void {
    const already = Boolean(this.rematchFlow?.seen);
    const step = onRematchAck(this.rematchFlow, { matchId, inviteCode }, Date.now());
    this.rematchFlow = step;
    if (!already && step.seen) this.flashRaceMessage("AGUARDANDO OS RIVAIS ACEITAREM A REVANCHE");
  }

  private receiveRematchAccept(matchId: string, inviteCode: string): void {
    const step = onRematchAccept(this.rematchFlow, { matchId, inviteCode }, Date.now());
    this.rematchFlow = step;
    if (step.action === "confirm") void this.confirmGuestJoined();
  }

  private receiveRematchGo(matchId: string, inviteCode: string): void {
    const step = onRematchGo(this.rematchFlow, { matchId, inviteCode });
    this.rematchFlow = step;
    if (step.action === "restart") this.finishRematchHandoff();
  }

  /** Uma recusa só cancela a revanche quando todos os rivais conectados recusaram. */
  private receiveRematchDecline(peerId: string, matchId: string, inviteCode: string): void {
    if (this.rematchFlow?.role !== "host" || this.rematchFlow.offer?.matchId !== matchId) return;
    this.rematchDeclines.add(peerId);
    const pending = this.connectedPeerIds().filter((id) => !this.rematchDeclines.has(id));
    if (pending.length > 0) {
      this.flashRaceMessage(`${this.displayName(peerId)} RECUSOU A REVANCHE`);
      return;
    }
    const step = onRematchDecline(this.rematchFlow, { matchId, inviteCode });
    this.rematchFlow = step;
    if (step.action !== "declined") return;
    this.releaseRematch("declined");
    this.flashRaceMessage("OS RIVAIS RECUSARAM A REVANCHE");
  }

  private async acceptRematch(inviteCode: string): Promise<void> {
    if (this.phase !== "finished" || this.rematchBusy || this.returning || !inviteCode) return;
    const step = noteGuestAccept(this.rematchFlow, Date.now());
    if (step.action !== "join") return;
    this.rematchFlow = step;
    this.rematchBusy = true;
    if (!this.resultPersisted) this.persistResult();
    const generation = this.rematchGeneration;
    const joined = await MatchService.join(inviteCode, MatchService.operationId());
    if (!this.rematchStillHere(generation)) {
      const matchId = joined.status === "ok" ? joined.value?.id : this.rematchFlow?.offer?.matchId;
      if (matchId) void MatchService.leave(matchId, MatchService.operationId());
      return;
    }
    const after = noteGuestJoined(this.rematchFlow, joined.status === "ok" ? joined.value ?? null : null, Date.now());
    this.rematchFlow = after;
    if (after.action !== "accept") {
      this.rematchBusy = false;
      this.flashRaceMessage("NÃO FOI POSSÍVEL ENTRAR NA REVANCHE");
      return;
    }
    this.deliverRematch("rematch-accept");
    this.flashRaceMessage("REVANCHE ACEITA — AGUARDANDO O ANFITRIÃO");
  }

  private releaseRematch(reason: "leave" | "timeout" | "declined"): void {
    const flow = this.rematchFlow;
    this.rematchBusy = false;
    this.rematchPollInFlight = false;
    if (!flow?.offer || flow.moving) {
      this.rematchFlow = null;
      return;
    }
    if (reason === "leave" && flow.role === "guest" && !flow.joined && !flow.joining) {
      this.deliverRematch("rematch-decline");
    }
    if (flow.role === "host" || flow.joined || flow.joining) {
      void MatchService.leave(flow.offer.matchId, MatchService.operationId());
    }
    this.rematchFlow = null;
  }

  private sendSnapshot(): void {
    if (!this.player || !this.preparedRaceId) return;
    const body = this.player.sprite.body!;
    this.mesh?.broadcast({
      type: "player-snapshot",
      protocolVersion: MULTIPLAYER_PROTOCOL_VERSION,
      raceId: this.preparedRaceId,
      sequence: this.snapshotSequence,
      sentAt: Date.now(),
      x: this.player.sprite.x,
      y: this.player.sprite.y,
      velocityX: body.velocity.x,
      velocityY: body.velocity.y,
      state: this.player.getState(),
      credits: this.collectedCredits.size,
      checkpointReached: this.checkpointReached,
      finished: this.roster?.get(this.localPeerId)?.result !== undefined,
    });
    this.snapshotSequence += 1;
  }

  private applyRemoteSnapshot(rival: Rival, snapshot: PlayerSnapshotMessage): void {
    rival.lastSequence = snapshot.sequence;
    rival.lastSentAt = snapshot.sentAt;
    rival.lastCredits = snapshot.credits;
    rival.checkpointReached ||= snapshot.checkpointReached;
    rival.target = {
      x: Phaser.Math.Clamp(snapshot.x, 0, this.raceLength),
      y: Phaser.Math.Clamp(snapshot.y, -500, SCREEN_HEIGHT + 500),
      velocityX: Phaser.Math.Clamp(snapshot.velocityX, -OPPONENT_MAX_LEAD_SPEED, OPPONENT_MAX_LEAD_SPEED),
      receivedAt: Date.now(),
      state: snapshot.state,
      credits: Phaser.Math.Clamp(Math.floor(snapshot.credits), 0, TILED_MULTIPLAYER_CREDIT_COUNT),
    };
  }

  private isSnapshotConsistent(rival: Rival, snapshot: PlayerSnapshotMessage): boolean {
    if (!this.isRaceMessageCurrent(snapshot.raceId)) return false;
    if (this.phase !== "countdown" && this.phase !== "racing") return false;
    if (snapshot.sequence <= rival.lastSequence || snapshot.sentAt < rival.lastSentAt) return false;
    if (!this.isRemoteTimestampCurrent(rival.peerId, snapshot.sentAt)) return false;
    if (snapshot.x < -64 || snapshot.x > this.raceLength + SCREEN_WIDTH) return false;
    if (snapshot.y < -500 || snapshot.y > SCREEN_HEIGHT + 500) return false;
    if (snapshot.credits > TILED_MULTIPLAYER_CREDIT_COUNT || snapshot.credits < rival.lastCredits) return false;
    if (rival.checkpointReached && !snapshot.checkpointReached) return false;
    if (snapshot.finished && !this.roster?.get(rival.peerId)?.result) return false;
    return true;
  }

  private isRaceMessageCurrent(raceId: string): boolean {
    return this.preparedRaceId !== undefined && raceId === this.preparedRaceId;
  }

  private broadcastDnf(): void {
    if (!this.preparedRaceId) return;
    this.mesh?.broadcast({
      type: "race-dnf",
      protocolVersion: MULTIPLAYER_PROTOCOL_VERSION,
      raceId: this.preparedRaceId,
    });
  }

  private resendRaceState(): void {
    if (!this.preparedRaceId) return;
    if (this.phase === "countdown" || this.phase === "racing") {
      // Só o anfitrião emite a largada; os convidados ignoram race-start de outros.
      if (this.isHost()) {
        this.broadcastRaceStart(this.preparedRaceId, this.raceStartAt);
      }
      this.sendSnapshot();
    }
    const own = this.roster?.get(this.localPeerId);
    const deadline = this.roster?.deadlineAt(this.raceStartAt);
    if (own?.result && deadline !== undefined) {
      this.mesh?.broadcast({
        type: "race-finish",
        protocolVersion: MULTIPLAYER_PROTOCOL_VERSION,
        raceId: this.preparedRaceId,
        rawTimeMs: own.result.rawTimeMs,
        credits: own.result.credits,
        deadlineAt: deadline,
      });
    } else if (own?.dnf) {
      this.broadcastDnf();
    }
  }

  private updateRemoteClock(peerId: string, remoteSentAt: number): void {
    const candidate = Date.now() - remoteSentAt;
    const current = this.clockOffsets.get(peerId);
    // O menor valor observado reduz a parcela de latencia de rede da estimativa.
    this.clockOffsets.set(peerId, current === undefined ? candidate : Math.min(current, candidate));
  }

  private isRemoteTimestampCurrent(peerId: string, remoteTimestamp: number): boolean {
    const offset = this.clockOffsets.get(peerId);
    if (offset === undefined) return true;
    return Math.abs(remoteTimestamp + offset - Date.now()) <= 5_000;
  }

  private updateRival(rival: Rival, delta: number): void {
    const sprite = rival.sprite;
    const target = rival.target;
    const record = this.roster?.get(rival.peerId);
    if (!sprite || !target || (record?.left && !record.result)) return;
    const interpolation = Math.min(1, delta / 80);
    // Projeta o snapshot pela velocidade recebida para compensar o atraso de rede.
    const leadSeconds = Math.min(OPPONENT_MAX_LEAD_MS, Date.now() - target.receivedAt) / 1000;
    const targetX = Phaser.Math.Clamp(target.x + target.velocityX * leadSeconds, 0, this.raceLength);
    sprite.x = Phaser.Math.Linear(sprite.x, targetX, interpolation);
    sprite.y = Phaser.Math.Linear(sprite.y, target.y, interpolation);
    sprite.setAlpha(target.state === "dead" ? 0.25 : 0.68);
    const state = target.state;
    const oneShot = state === "sliding" || state === "dead";
    if (state !== rival.visualState) {
      const key =
        state === "sliding" ? alexSlideAnimationKey(ALEX_DASH_TEXTURE_KEY)
        : state === "attacking" ? alexAttackAnimationKey(ALEX_DASH_TEXTURE_KEY)
        : state === "dead" ? alexHurtAnimationKey(ALEX_DASH_TEXTURE_KEY)
        : alexRunAnimationKey(ALEX_DASH_TEXTURE_KEY);
      sprite.anims.play(key, true);
    } else if (!oneShot && !sprite.anims.isPlaying) {
      // O golpe terminou e o estado ainda não mudou: volta à corrida.
      sprite.anims.play(alexRunAnimationKey(ALEX_DASH_TEXTURE_KEY), true);
    }
    rival.visualState = state;
  }

  private updateCamera(): void {
    if (!this.player) return;
    const viewportWidth = this.cameras.main.width;
    this.cameras.main.scrollX = Math.floor(
      Phaser.Math.Clamp(
        this.player.sprite.x - viewportWidth * CAMERA.playerScreenRatioX,
        0,
        Math.max(0, this.raceLength - viewportWidth),
      ),
    );
  }

  private updateRaceHud(): void {
    const roster = this.roster;
    const elapsed = roster?.get(this.localPeerId)?.result?.rawTimeMs ?? Math.max(0, Date.now() - this.raceStartAt);
    const deadline = roster?.deadlineAt(this.raceStartAt);
    const deadlineSuffix = deadline !== undefined && !roster?.allSettled()
      ? `  |  LIMITE ${Math.max(0, Math.ceil((deadline - Date.now()) / 1000))}s`
      : "";
    this.timerText?.setText(`${formatTime(elapsed)}${deadlineSuffix}`);
    this.rivals.forEach((rival) => rival.hudText?.setText(this.rivalHudLine(rival)));
  }

  private rivalHudLine(rival: Rival): string {
    const name = this.displayName(rival.peerId).slice(0, 12);
    const record = this.roster?.get(rival.peerId);
    if (record?.result) {
      const valid = this.roster?.effectiveResult(rival.peerId);
      return `${name} ${valid ? "CHEGOU" : "FORA DO LIMITE"} | ${record.result.credits} cr${record.left ? " · SAIU" : ""}`;
    }
    if (record?.left) return `${name} SAIU`;
    if (record?.dnf) return `${name} DNF`;
    const progress = rival.target
      ? Phaser.Math.Clamp(Math.floor((rival.target.x / this.raceEndX) * 100), 0, 100)
      : 0;
    return `${name} ${progress}% | ${rival.target?.credits ?? 0} cr`;
  }

  /** Nome exibido: o da conta para o jogador local, o anunciado no peer-state para os rivais. */
  private displayName(peerId: string): string {
    if (peerId === this.localPeerId) return this.localName();
    return this.playerNames.get(peerId) || shortId(peerId);
  }

  private localName(): string {
    return sanitizeName(CloudSession.current()?.profile.name) || "Jogador";
  }

  private flashRaceMessage(message: string): void {
    if (!this.notificationText) return;
    this.notificationText.setText(message).setVisible(true).setAlpha(1);
    this.tweens.killTweensOf(this.notificationText);
    this.tweens.add({
      targets: this.notificationText,
      alpha: 0,
      delay: 1100,
      duration: 350,
      onComplete: () => this.notificationText?.setVisible(false),
    });
  }

  private updateSignalingStatus(state: SignalingState): void {
    this.lastSignalingState = state;
    if (this.phase !== "lobby" || this.connectedPeerIds().length > 0) return;
    switch (state) {
      case "connecting":
        this.statusText?.setText("Conectando ao servidor...").setColor("#FFD37C");
        break;
      case "open":
        this.statusText?.setText("Servidor conectado. Aguardando jogadores...").setColor("#7CFCEA");
        break;
      case "closed":
        this.statusText?.setText("Servidor desconectado. Reconectando...").setColor("#FFD37C");
        break;
      case "error":
        this.statusText?.setText("Servidor indisponível. Tente novamente em instantes.").setColor("#ff8a8a");
        break;
    }
  }

  private async copyInviteLink(): Promise<void> {
    if (!this.inviteCode) {
      this.statusText?.setText("Esta sala não tem convite disponível para copiar.").setColor("#FFD37C");
      return;
    }
    if (isLoopbackHost(window.location.hostname)) {
      this.statusText?.setText("Abra o jogo pelo IP da rede local antes de copiar.").setColor("#FFD37C");
      return;
    }
    if (await copyText(window.location.href)) {
      this.statusText?.setText("Convite copiado. Envie para até 3 jogadores.").setColor("#7CFCEA");
    } else {
      this.statusText?.setText(`Copie a URL do navegador. Sala: ${this.roomId}`).setColor("#FFD37C");
    }
  }

  private backToMenu(): void {
    if (this.returning) return;
    this.returning = true;
    this.rematchGeneration += 1;
    this.releaseRematch("leave");
    this.meshStartId += 1;
    this.mesh?.stop();
    this.mesh = undefined;
    if (this.phase === "finished" && !this.resultPersisted) this.persistResult();
    MatchResultSync.noteSceneClosed();
    if (this.phase !== "finished" && this.match && this.match.state !== "finished" && this.match.state !== "cancelled") {
      void MatchService.leave(this.match.id, this.leaveOperationId);
    }
    removeRoomFromUrl();
    this.scene.start("MenuScene");
  }
}

/** Mesma composição do servidor, com o anfitrião primeiro. */
export function sameParticipants(announced: string[], server: string[]): boolean {
  if (announced.length !== server.length || announced[0] !== server[0]) return false;
  const expected = new Set(server);
  return announced.every((id) => expected.has(id));
}

function colorForSlot(index: number): string {
  return PLAYER_COLORS[Math.max(0, index) % PLAYER_COLORS.length];
}

/** Nome vindo da conta ou de outro cliente: sem controle, curto e sem espaços nas pontas. */
function sanitizeName(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, MAX_DISPLAY_NAME_LENGTH).trim();
}

function shortId(peerId: string): string {
  return peerId.slice(0, 8);
}

function formatTime(milliseconds: number): string {
  const safeMilliseconds = Math.max(0, Math.floor(milliseconds));
  const minutes = Math.floor(safeMilliseconds / 60_000);
  const seconds = Math.floor((safeMilliseconds % 60_000) / 1000);
  const millis = safeMilliseconds % 1000;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

interface ResolvedSignaling {
  transport: SignalingTransport;
  serverUrl?: string;
}

async function resolveSignaling(matchId?: string): Promise<ResolvedSignaling> {
  const configuredServer = new URL(window.location.href).searchParams.get("signal") || await CloudSession.signaling();
  if (configuredServer === "local") {
    if (!("BroadcastChannel" in window)) throw new Error("BroadcastChannel indisponivel.");
    return { transport: new BroadcastChannelSignaling(SIGNALING_CHANNEL) };
  }

  if (!configuredServer) throw new Error("Sinalização não configurada para este ambiente.");
  const serverUrl = configuredServer;
  const parsedUrl = new URL(serverUrl);
  if (parsedUrl.protocol !== "ws:" && parsedUrl.protocol !== "wss:") {
    throw new Error("A URL de sinalizacao precisa usar ws:// ou wss://.");
  }
  const localPage = window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1";
  const localSignal = parsedUrl.hostname === "localhost" || parsedUrl.hostname === "127.0.0.1";
  if (parsedUrl.protocol !== "wss:" && !(localPage && localSignal)) {
    throw new Error("Ambientes publicados exigem sinalização WSS.");
  }
  const ticketProvider = matchId && CloudSession.current()
    ? async () => {
      const issued = await MatchService.connectionTicket(matchId);
      if (issued.status !== "ok" || !issued.value) throw new Error("Ticket de conexão recusado.");
      return issued.value;
    }
    : undefined;
  return {
    transport: new WebSocketSignaling(parsedUrl.toString(), ticketProvider),
    serverUrl: parsedUrl.toString(),
  };
}

function inviteFromUrl(): string {
  const url = new URL(window.location.href);
  return url.searchParams.get("room")?.toUpperCase().replace(/[^A-Z2-9-]/g, "").slice(0, 11) || "";
}

function matchFromUrl(): string {
  const url = new URL(window.location.href);
  return url.searchParams.get("match")?.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 64) || "";
}

function setMatchInUrl(inviteCode: string, matchId: string): void {
  const url = new URL(window.location.href);
  const target = matchLocation(inviteCode, matchId);
  if (target.room) url.searchParams.set("room", target.room);
  else url.searchParams.delete("room");
  url.searchParams.set("match", target.match);
  window.history.replaceState(null, "", url);
}

/** Ao abandonar a corrida, F5 deve permanecer no menu em vez de reabrir o convite. */
function removeRoomFromUrl(): void {
  const url = new URL(window.location.href);
  url.searchParams.delete("room");
  url.searchParams.delete("match");
  window.history.replaceState(null, "", url);
}

function createPeerId(): string {
  return `alex-${randomToken(6)}`;
}

function randomToken(length: number): string {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, length)
    .toUpperCase();
}

function textStyle(color: string, fontSize: string): Phaser.Types.GameObjects.Text.TextStyle {
  return { fontFamily: "Courier New, monospace", fontSize, color };
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

async function copyText(value: string): Promise<boolean> {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // HTTP na rede local pode bloquear a Clipboard API moderna.
  }
  const textArea = document.createElement("textarea");
  textArea.value = value;
  textArea.style.position = "fixed";
  textArea.style.opacity = "0";
  document.body.appendChild(textArea);
  textArea.select();
  const copied = document.execCommand("copy");
  textArea.remove();
  return copied;
}
