import Phaser from "phaser";
import { InputManager } from "../systems/InputManager";
import { mobileControls, isMobileViewport } from "../systems/MobileControls";
import { CloudSession } from "../network/CloudSession";
import { MatchHistoryItem, MatchService } from "../network/MatchService";
import { appendHistory, historyVerdict } from "../network/match-labels";

export class MatchHistoryScene extends Phaser.Scene {
  private input$!: InputManager;
  private status?: Phaser.GameObjects.Text;
  private hint?: Phaser.GameObjects.Text;
  private entries: MatchHistoryItem[] = [];
  private screen = 0;
  private readonly screenSize = 5;
  private seen: string[] = [];
  private nextCursor: string | null = null;
  private loading = false;
  private loadGeneration = 0;

  constructor() {
    super("MatchHistoryScene");
  }

  create(): void {
    if (!CloudSession.current()) {
      this.scene.start("MenuScene");
      return;
    }
    this.entries = [];
    this.screen = 0;
    this.seen = [];
    this.nextCursor = null;
    this.loading = false;
    const generation = ++this.loadGeneration;
    this.input$ = new InputManager(this);
    mobileControls.show("navigation");
    this.cameras.main.setBackgroundColor(0x05050a);
    this.add.text(this.scale.width / 2, 70, "HISTÓRICO MULTIPLAYER", {
      fontFamily: "Courier New, monospace", fontSize: "38px", color: "#7CFCEA",
    }).setOrigin(0.5);
    this.status = this.add.text(this.scale.width / 2, 140, "Consultando partidas...", {
      fontFamily: "Courier New, monospace", fontSize: "18px", color: "#FFD37C",
      align: "center", wordWrap: { width: 1000 },
    }).setOrigin(0.5, 0);
    this.hint = this.add.text(this.scale.width / 2, this.scale.height - (isMobileViewport() ? 105 : 40), "ESC / B: voltar", {
      fontFamily: "Courier New, monospace", fontSize: "16px", color: "#8892b0",
    }).setOrigin(0.5);
    if (isMobileViewport()) this.hint.setVisible(false);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      mobileControls.hide();
      this.loadGeneration += 1;
    });
    void this.loadPage(generation, null);
  }

  update(): void {
    if (this.input$.isCancelJustDown()) this.scene.start("MenuScene");
    else if (this.input$.isMenuUpJustDown() && this.screen > 0) {
      this.screen -= 1;
      this.render();
    } else if (this.input$.isConfirmJustDown() || this.input$.isMenuDownJustDown()) {
      if ((this.screen + 1) * this.screenSize < this.entries.length) {
        this.screen += 1;
        this.render();
      } else if (this.nextCursor) {
        void this.loadPage(this.loadGeneration, this.nextCursor);
      }
    }
    this.input$.postUpdate();
  }

  private async loadPage(generation: number, cursor: string | null): Promise<void> {
    if (this.loading || (cursor === null && this.entries.length > 0)) return;
    this.loading = true;
    const userId = CloudSession.current()?.profile.id;
    const response = await MatchService.history(cursor);
    this.loading = false;
    if (generation !== this.loadGeneration || !this.status) return;
    if (response.status !== "ok" || !response.value || !userId) {
      this.status.setText("Não foi possível consultar o histórico.").setColor("#ff8a8a");
      return;
    }
    const appended = appendHistory(this.seen, response.value.items);
    this.seen = appended.ids;
    this.nextCursor = response.value.nextCursor;
    if (appended.items.length) {
      const firstNewScreen = Math.floor(this.entries.length / this.screenSize);
      this.entries.push(...appended.items);
      this.screen = firstNewScreen;
    } else {
      this.nextCursor = null;
    }
    this.render();
  }

  private render(): void {
    const page = this.entries.slice(this.screen * this.screenSize, (this.screen + 1) * this.screenSize);
    const userId = CloudSession.current()?.profile.id || "";
    if (!page.length) {
      this.status?.setText("Nenhuma corrida concluída nos últimos 30 dias.").setColor("#8892b0");
    } else {
      this.status?.setText(page.map((item) => this.formatItem(item, userId)).join("\n\n")).setColor("#e8ecff");
    }
    const screens = Math.max(1, Math.ceil(this.entries.length / this.screenSize));
    const position = this.entries.length ? `Tela ${this.screen + 1} de ${screens}` : "Histórico";
    const next = this.nextCursor || (this.screen + 1) * this.screenSize < this.entries.length ? "  •  ENTER: próxima" : "";
    const previous = this.screen > 0 ? "  •  ↑ anterior" : "";
    this.hint?.setText(`${position}${previous}${next}  •  ESC / B: voltar`);
  }

  private formatItem(item: MatchHistoryItem, userId: string): string {
    const date = new Date(item.at).toLocaleString("pt-BR");
    return `${date}  •  ${historyVerdict(item, userId)}\nPartida ${item.matchId.slice(0, 12)}`;
  }
}
