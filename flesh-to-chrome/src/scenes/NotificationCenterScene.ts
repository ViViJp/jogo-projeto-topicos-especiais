import Phaser from "phaser";
import { InputManager } from "../systems/InputManager";
import { mobileControls, isMobileViewport } from "../systems/MobileControls";
import {
  GameNotification,
  NotificationPreferences,
  NotificationService,
} from "../network/NotificationService";
import { CloudSession } from "../network/CloudSession";
import { applyNotificationPage, migrationStep, openNotificationCenter } from "../network/notification-pages";

export class NotificationCenterScene extends Phaser.Scene {
  private input$!: InputManager;
  private items: GameNotification[] = [];
  private preferences?: NotificationPreferences;
  private selected = 0;
  private page = 0;
  private nextCursor: string | null = null;
  private migrationCursor: string | null = null;
  private migrationAttempts = 0;
  private loadingPage = false;
  private emptyHops = 0;
  private migrating = false;
  private searchPaused = false;
  private readonly pageSize = isMobileViewport() ? 5 : 8;
  private ready = false;
  private lines: Phaser.GameObjects.Text[] = [];
  private status?: Phaser.GameObjects.Text;
  private loadGeneration = 0;

  constructor() {
    super("NotificationCenterScene");
  }

  create(): void {
    if (!CloudSession.current()) {
      this.scene.start("MenuScene");
      return;
    }
    this.ready = false;
    this.items = [];
    this.preferences = undefined;
    this.selected = 0;
    const opened = openNotificationCenter();
    this.page = opened.page;
    this.nextCursor = opened.nextCursor;
    this.migrationCursor = opened.migrationCursor;
    this.migrationAttempts = opened.migrationAttempts;
    this.loadingPage = opened.loadingPage;
    this.emptyHops = opened.emptyHops;
    this.migrating = false;
    this.searchPaused = false;
    this.lines = [];
    const generation = ++this.loadGeneration;
    this.input$ = new InputManager(this);
    mobileControls.show("navigation");
    this.cameras.main.setBackgroundColor(0x05050a);
    this.add.text(this.scale.width / 2, 58, "CENTRAL DE NOTIFICAÇÕES", {
      fontFamily: "Courier New, monospace", fontSize: "36px", color: "#7CFCEA",
    }).setOrigin(0.5);
    this.status = this.add.text(this.scale.width / 2, 105, "Carregando...", {
      fontFamily: "Courier New, monospace", fontSize: "16px", color: "#FFD37C",
    }).setOrigin(0.5);
    const help = this.add.text(this.scale.width / 2, this.scale.height - (isMobileViewport() ? 100 : 35),
      "↑↓ selecionar  •  ENTER / A confirmar  •  ESC / B voltar", {
        fontFamily: "Courier New, monospace", fontSize: "14px", color: "#8892b0",
      }).setOrigin(0.5);
    if (isMobileViewport()) help.setVisible(false);
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      mobileControls.hide();
      this.loadGeneration += 1;
      this.ready = false;
      this.items = [];
    });
    void this.loadCenter(generation);
  }

  update(): void {
    if (this.input$.isCancelJustDown()) {
      this.scene.start("MenuScene");
    } else if (this.ready && (this.input$.isMenuUpJustDown() || this.input$.isMenuLeftJustDown())) {
      this.selected = (this.selected - 1 + this.optionCount()) % this.optionCount();
      this.render();
    } else if (this.ready && (this.input$.isMenuDownJustDown() || this.input$.isMenuRightJustDown())) {
      this.selected = (this.selected + 1) % this.optionCount();
      this.render();
    } else if (this.ready && this.input$.isConfirmJustDown()) {
      const option = this.options()[this.selected];
      if (option?.kind === "email") void this.toggleEndingEmail();
      else if (option?.kind === "more") void this.showMore();
      else if (option?.kind === "previous") this.showPrevious();
      else if (option?.kind === "note") void this.markSelectedRead(option.item);
    }
    this.input$.postUpdate();
  }

  private async loadCenter(generation: number): Promise<void> {
    const preferences = await NotificationService.preferences();
    if (generation !== this.loadGeneration) return;
    if (preferences.status !== "ok" || !preferences.value) {
      this.status?.setText("Não foi possível abrir a central.").setColor("#ff8a8a");
      return;
    }
    this.preferences = preferences.value;
    await this.loadNotes(generation);
  }

  /**
   * A central abre assim que há avisos prontos; a migração dos registros antigos
   * segue em segundo plano (o servidor guarda o progresso) sem prender a tela.
   */
  private async loadNotes(generation: number): Promise<void> {
    for (;;) {
      const notes = await NotificationService.list(null, this.migrationCursor);
      if (generation !== this.loadGeneration) return;
      if (notes.status !== "ok" || !notes.value) {
        if (this.ready) {
          this.status?.setText("Organização dos avisos antigos pausada. Reabra a central para continuar.").setColor("#FFD37C");
          this.render();
        } else {
          this.status?.setText("Não foi possível abrir a central.").setColor("#ff8a8a");
        }
        return;
      }
      this.absorb(notes.value.items);
      if (!notes.value.migrationPending) {
        this.migrating = false;
        this.migrationCursor = null;
        this.nextCursor = notes.value.nextCursor;
        this.ready = true;
        this.status?.setText("Da mais recente para a mais antiga").setColor("#8892b0");
        this.render();
        return;
      }
      const step = migrationStep(this.migrationAttempts, true, notes.value.migrationProgress !== false);
      this.migrationAttempts = step.stalls;
      this.migrating = true;
      this.nextCursor = null;
      this.migrationCursor = notes.value.migrationCursor || null;
      this.ready = true;
      if (step.action === "paused") {
        this.status?.setText("Ainda há avisos antigos sendo organizados. Reabra a central para continuar.").setColor("#FFD37C");
        this.render();
        return;
      }
      this.status?.setText("Organizando avisos antigos...").setColor("#FFD37C");
      this.render();
    }
  }

  private absorb(incoming: GameNotification[]): void {
    const known = new Set(this.items.map((item) => item.id));
    for (const item of incoming) {
      if (known.has(item.id)) continue;
      known.add(item.id);
      this.items.push(item);
    }
    this.items.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  private visibleItems(): GameNotification[] {
    return this.items.slice(this.page * this.pageSize, (this.page + 1) * this.pageSize);
  }

  private options(): Array<{ kind: "note"; item: GameNotification } | { kind: "more" } | { kind: "previous" } | { kind: "email" }> {
    const options: Array<{ kind: "note"; item: GameNotification } | { kind: "more" } | { kind: "previous" } | { kind: "email" }> = this.visibleItems()
      .map((item) => ({ kind: "note", item }));
    if (this.page > 0) options.push({ kind: "previous" });
    if ((this.page + 1) * this.pageSize < this.items.length || (this.nextCursor && !this.migrating)) {
      options.push({ kind: "more" });
    }
    options.push({ kind: "email" });
    return options;
  }

  private optionCount(): number {
    return this.options().length;
  }

  private render(): void {
    const lastPage = Math.max(0, Math.ceil(this.items.length / this.pageSize) - 1);
    if (this.page > lastPage) this.page = lastPage;
    if (this.selected >= this.optionCount()) this.selected = 0;
    this.lines.forEach((line) => line.destroy());
    this.lines = [];
    const enabled = Boolean(this.preferences?.categories.ending && this.preferences?.channels.email);
    this.options().forEach((option, index) => {
      const marker = index === this.selected ? "▶" : " ";
      const label = option.kind === "note"
        ? `${option.item.read ? " " : "●"} ${notificationLabel(option.item)}`
        : option.kind === "more"
          ? (this.searchPaused ? "Continuar procurando notificações" : "Mais notificações")
          : option.kind === "previous"
            ? "Página anterior"
            : `E-mail ao concluir finais: ${enabled ? "LIGADO" : "DESLIGADO"}`;
      const color = index === this.selected
        ? "#7CFCEA"
        : option.kind === "note" && option.item.read
          ? "#77809d"
          : option.kind === "note"
            ? "#e8ecff"
            : "#FFD37C";
      this.lines.push(this.add.text(150, 155 + index * 48, `${marker} ${label}`, {
        fontFamily: "Courier New, monospace", fontSize: "18px", color,
      }));
    });
  }

  private showPrevious(): void {
    if (this.page === 0) return;
    this.page -= 1;
    this.selected = 0;
    this.render();
  }

  private async showMore(): Promise<void> {
    if (this.loadingPage) return;
    const nextPage = this.page + 1;
    if (nextPage * this.pageSize < this.items.length) {
      this.page = nextPage;
      this.selected = 0;
      this.searchPaused = false;
      this.render();
      return;
    }
    if (!this.nextCursor) {
      this.status?.setText("Não há mais notificações.").setColor("#8892b0");
      return;
    }
    const generation = this.loadGeneration;
    this.loadingPage = true;
    const notes = await NotificationService.list(this.nextCursor);
    if (generation !== this.loadGeneration) return;
    this.loadingPage = false;
    if (!this.ready || notes.status !== "ok" || !notes.value) {
      this.status?.setText("Não foi possível carregar a próxima página.").setColor("#ff8a8a");
      return;
    }
    const step = applyNotificationPage({
      open: this.ready,
      items: this.items,
      page: this.page,
      pageSize: this.pageSize,
      cursor: this.nextCursor,
      hops: this.emptyHops,
    }, {
      items: notes.value.items,
      nextCursor: notes.value.nextCursor,
      generation,
      currentGeneration: this.loadGeneration,
    });
    if (step.action === "ignore") return;
    this.items = step.items;
    this.page = step.page;
    this.nextCursor = step.cursor;
    this.emptyHops = step.hops;
    if (step.action === "follow") {
      void this.showMore();
      return;
    }
    this.searchPaused = step.action === "paused";
    if (step.action === "paused") {
      // Só as tentativas automáticas acabaram: ainda há onde procurar.
      this.status
        ?.setText("Nada novo nesta busca. Escolha \"Continuar procurando\" para consultar mais.")
        .setColor("#FFD37C");
      this.selected = Math.max(0, this.options().findIndex((option) => option.kind === "more"));
    } else if (step.action === "exhausted") {
      this.status?.setText("Não há mais notificações.").setColor("#8892b0");
      this.selected = 0;
    } else {
      this.status?.setText("Da mais recente para a mais antiga").setColor("#8892b0");
      this.selected = 0;
    }
    this.render();
  }

  private async markSelectedRead(item: GameNotification): Promise<void> {
    if (!item || item.read) return;
    const result = await NotificationService.markRead(item.id);
    if (result.status === "ok") {
      item.read = true;
      this.render();
    }
  }

  private async toggleEndingEmail(): Promise<void> {
    if (!this.preferences) return;
    const enabled = Boolean(this.preferences.categories.ending && this.preferences.channels.email);
    const next: NotificationPreferences = {
      ...this.preferences,
      categories: { ...this.preferences.categories, ending: true },
      channels: { ...this.preferences.channels, email: !enabled },
    };
    const result = await NotificationService.updatePreferences(next);
    if (result.status === "ok" && result.value) {
      this.preferences = result.value;
      this.render();
    } else if (result.status === "conflict") {
      this.status?.setText("Preferências mudaram em outra sessão; reabra a central.").setColor("#FFD37C");
    }
  }
}

function notificationLabel(item: GameNotification): string {
  const labels: Record<string, string> = {
    welcome: "Bem-vindo a Flesh to Chrome",
    campaign: "Novo marco consolidado na campanha",
    ending: "Final concluído",
    match: "Partida encerrada — consultar resultado",
  };
  const date = new Date(item.createdAt).toLocaleDateString("pt-BR");
  return `${labels[item.category] || item.category}  •  ${date}`;
}
