import Phaser from "phaser";
import { SCREEN_WIDTH, SCREEN_HEIGHT } from "./config/GameConfig";
import { BootScene } from "./scenes/BootScene";
import { MenuScene } from "./scenes/MenuScene";
import { GameScene } from "./scenes/GameScene";
import { ClinicScene } from "./scenes/ClinicScene";
import { EndingScene } from "./scenes/EndingScene";
import { MultiplayerScene } from "./scenes/MultiplayerScene";
import { PrologueScene } from "./scenes/PrologueScene";
import { GateScene } from "./scenes/GateScene";
import { DescentRetryScene } from "./scenes/DescentRetryScene";
import { ReForgeScene } from "./scenes/ReForgeScene";
import { EpilogueScene } from "./scenes/EpilogueScene";
import { GeorgeRefusalScene } from "./scenes/GeorgeRefusalScene";
import { ControlsScene } from "./scenes/ControlsScene";
import { FeedbackScene } from "./scenes/FeedbackScene";
import { LoadingScene } from "./scenes/LoadingScene";
import { MatchHistoryScene } from "./scenes/MatchHistoryScene";
import { NotificationCenterScene } from "./scenes/NotificationCenterScene";
import { mobileControls } from "./systems/MobileControls";
import { shouldSleepForOrientation } from "./systems/OrientationPolicy";

const config: Phaser.Types.Core.GameConfig = {
  type: Phaser.AUTO,
  parent: "game-root",
  width: SCREEN_WIDTH,
  // Os mapas usam o chão em y≈560 e elementos até y=720. Reduzir a altura
  // lógica no celular corta a parte inferior da fase e encobre Alex.
  height: SCREEN_HEIGHT,
  backgroundColor: "#05050a",
  scale: {
    // EXPAND preserva a proporção e a altura lógica de 720 px, mas amplia
    // a área visível no eixo excedente para ocupar todo o viewport. Assim
    // monitores mais largos não exibem barras laterais e nenhuma parte do
    // mapa ou do HUD precisa ser cortada para preencher a tela.
    mode: Phaser.Scale.EXPAND,
    autoCenter: Phaser.Scale.CENTER_BOTH,
  },
  input: {
    gamepad: true,
  },
  // Correção do "tremor de tela" reportado em playtest (v0.2.0): com
  // Phaser.Scale.EXPAND a tela do jogo quase nunca escala por um fator
  // inteiro (depende do tamanho da janela do jogador), e por padrão o
  // Phaser usa antialiasing + posições sub-pixel ao desenhar - isso faz
  // as bordas dos tiles (arte em pixel art, com padrões repetidos)
  // tremerem/"shimmerarem" visivelmente durante o scroll da câmera,
  // principalmente em resoluções/zooms não-inteiros (por isso o bug batia
  // em algumas máquinas e não em outras - reproduzido e confirmado via
  // teste headless). `pixelArt: true` desliga antialiasing e arredonda as
  // posições de desenho para pixels inteiros; a Fase 1 anterior (v0.1) só
  // usava retângulos sólidos sem padrão repetido, por isso o problema não
  // aparecia até a arte real (com tiles) entrar em cena.
  pixelArt: true,
  render: {
    antialias: false,
    roundPixels: true,
  },
  physics: {
    default: "arcade",
    arcade: {
      gravity: { x: 0, y: 0 }, // definido por fase em GameScene
      debug: false,
      // v0.4.2 - "raspão na parede" (ver o comentário longo em
      // `PHYSICS.jump.velocityY`, GameConfig.ts): em determinadas
      // combinações de arco de pulo + borda de bloco de chão, o corpo do
      // Arcade Physics engancha na quina do tile (comportamento conhecido
      // do motor com `tileBias` padrão de 4, mais perceptível em corpos
      // rápidos como Alex a 320px/s) - o eixo X trava contra a parede por
      // vários frames enquanto o eixo Y continua em queda livre, e ou o
      // personagem cai num vão ao lado sem nunca ter "colidido de verdade"
      // (o antigo bug 100% reproduzível citado em GameConfig.ts, resolvido
      // até agora só recalibrando a altura do pulo pra UMA sequência
      // específica de plataformas) ou fica visivelmente "grudado"/"travado"
      // por um instante antes de resolver - o "jogo não está fluido, está
      // travando" relatado em playtest, reproduzido também em outros pontos
      // do mapa novo da v0.4.0 (não só na sequência x=1300-1700 já
      // conhecida) via bot de teste Playwright. Levantar `tileBias` (valor
      // recomendado pela própria documentação do Phaser para corpos veloz
      // em tilemaps dessa natureza) resolve a causa raiz do engancho em vez
      // de continuar caçando/recalibrando velocidade de pulo por trecho.
      tileBias: 32,
    },
  },
  scene: [
    BootScene,
    LoadingScene,
    MenuScene,
    ControlsScene,
    PrologueScene,
    GameScene,
    ClinicScene,
    GateScene,
    GeorgeRefusalScene,
    DescentRetryScene,
    ReForgeScene,
    EpilogueScene,
    EndingScene,
    FeedbackScene,
    MultiplayerScene,
    MatchHistoryScene,
    NotificationCenterScene,
  ],
};

let game: Phaser.Game | undefined;
let sleptForOrientation = false;

function syncVisibleHeight(): void {
  // Em alguns navegadores Android, 100dvh ainda inclui a barra de endereço.
  // O VisualViewport mede apenas a área realmente disponível para o canvas.
  const height = window.visualViewport?.height ?? window.innerHeight;
  document.documentElement.style.setProperty("--game-visible-height", `${Math.floor(height)}px`);
}

function syncOrientation(): void {
  syncVisibleHeight();
  const portrait = window.matchMedia("(pointer: coarse) and (orientation: portrait)").matches;
  mobileControls.setOrientationBlocked(portrait);
  if (!game && !portrait) game = new Phaser.Game(config);
  if (!game) return;
  // No multiplayer o loop deve continuar enviando heartbeats e avançando o
  // relógio da corrida. A cena congela apenas a física local.
  const multiplayer = game.scene.isActive("MultiplayerScene") || game.scene.isPaused("MultiplayerScene");
  document.documentElement.dataset.orientationContext = multiplayer ? "multiplayer" : "campaign";
  if (shouldSleepForOrientation(portrait, multiplayer) && !sleptForOrientation) {
    game.loop.sleep();
    sleptForOrientation = true;
  } else if ((!portrait || multiplayer) && sleptForOrientation) {
    game.loop.wake(true);
    sleptForOrientation = false;
  }
}

window.addEventListener("resize", syncOrientation);
window.addEventListener("orientationchange", syncOrientation);
window.visualViewport?.addEventListener("resize", syncOrientation);
syncOrientation();
