import type { GameAction } from "../config/Controls";
import type { AbilityState } from "./AbilityState";

type MobileMode = "hidden" | "gameplay" | "multiplayer" | "paused" | "navigation" | "dialog";

/** Botões HTML ficam fora do canvas para preservar o tamanho físico no celular. */
export class MobileControls {
  private readonly root = typeof document === "undefined" ? null : document.getElementById("mobile-controls");
  private readonly held = new Map<GameAction, Set<number>>();
  private readonly justPressed = new Set<GameAction>();
  private mode: MobileMode = "hidden";
  private orientationBlocked = false;

  constructor() {
    this.root?.querySelectorAll<HTMLButtonElement>("button[data-action]").forEach((button) => {
      const action = button.dataset.action as GameAction;
      button.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        if (this.orientationBlocked || this.mode === "hidden" || button.dataset.available === "false") return;
        button.setPointerCapture(event.pointerId);
        const pointers = this.held.get(action) ?? new Set<number>();
        if (pointers.size === 0) this.justPressed.add(action);
        pointers.add(event.pointerId);
        this.held.set(action, pointers);
        button.classList.add("pressed");
      });
      const release = (event: PointerEvent) => {
        event.preventDefault();
        const pointers = this.held.get(action);
        pointers?.delete(event.pointerId);
        if (!pointers?.size) {
          this.held.delete(action);
          button.classList.remove("pressed");
        }
      };
      button.addEventListener("pointerup", release);
      button.addEventListener("pointercancel", release);
      button.addEventListener("lostpointercapture", release);
    });
    this.setGameplayAbilities({ arms: false, eyes: false, thrusters: false });
    if (typeof window !== "undefined") window.addEventListener("blur", () => this.clear());
  }

  setGameplayAbilities(abilities: Pick<AbilityState, "arms" | "eyes" | "thrusters">): void {
    const available: Partial<Record<GameAction, boolean>> = {
      attack: abilities.arms,
      scan: abilities.eyes,
      dash: abilities.thrusters,
    };
    for (const action of ["attack", "scan", "dash"] as const) {
      const button = this.root?.querySelector<HTMLButtonElement>(`button[data-action="${action}"]`);
      if (button) button.dataset.available = String(available[action]);
      if (!available[action]) {
        this.held.delete(action);
        this.justPressed.delete(action);
        button?.classList.remove("pressed");
      }
    }
  }

  show(mode: Exclude<MobileMode, "hidden">): void {
    if (this.mode === mode) return;
    this.clear();
    this.mode = mode;
    if (this.root) this.root.dataset.mode = mode;
  }

  hide(): void {
    if (this.mode === "hidden") return;
    this.mode = "hidden";
    if (this.root) this.root.dataset.mode = "hidden";
    this.clear();
  }

  isDown(action: GameAction): boolean {
    return !this.orientationBlocked && this.held.has(action);
  }

  consumeJustDown(action: GameAction): boolean {
    if (this.orientationBlocked) return false;
    if (!this.justPressed.has(action)) return false;
    this.justPressed.delete(action);
    return true;
  }

  clearTransient(): void {
    this.justPressed.clear();
  }

  releaseAll(): void {
    this.clear();
  }

  setOrientationBlocked(blocked: boolean): void {
    if (this.orientationBlocked === blocked) return;
    this.orientationBlocked = blocked;
    this.clear();
  }

  isOrientationBlocked(): boolean {
    return this.orientationBlocked;
  }

  private clear(): void {
    this.held.clear();
    this.justPressed.clear();
    this.root?.querySelectorAll(".pressed").forEach((button) => button.classList.remove("pressed"));
  }
}

export const mobileControls = new MobileControls();

export function isMobileViewport(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(pointer: coarse) and (max-width: 950px)").matches ||
    window.matchMedia("(pointer: coarse) and (max-height: 600px)").matches;
}
