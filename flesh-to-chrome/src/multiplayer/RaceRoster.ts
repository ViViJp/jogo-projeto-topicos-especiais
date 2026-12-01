/**
 * Placar de uma corrida de 2 a 4 jogadores, sem Phaser nem rede. Tudo que decide
 * posição, DNF e prazo final é derivado dos tempos brutos, nunca da ordem em que
 * as mensagens chegaram, para que todos os clientes calculem o mesmo placar.
 */
export const FINISH_WINDOW_MS = 20_000;

export interface RaceResult {
  rawTimeMs: number;
  credits: number;
}

export interface RacerRecord {
  id: string;
  result?: RaceResult;
  /** DNF declarado (pelo próprio jogador ou por prazo expirado). */
  dnf: boolean;
  /** Desconectou. Quem já tinha terminado mantém o resultado. */
  left: boolean;
}

export interface Standing {
  id: string;
  /** Resultado que conta no placar; ausente para DNF/saída sem chegada. */
  result?: RaceResult;
  dnf: boolean;
  left: boolean;
  place?: number;
}

export function adjustedTime(result: RaceResult): number {
  return Math.max(0, result.rawTimeMs - Math.min(result.credits * 500, 10_000));
}

/** Tempo ajustado, depois mais créditos, depois tempo bruto. */
export function compareResults(a: RaceResult, b: RaceResult): number {
  return adjustedTime(a) - adjustedTime(b) || b.credits - a.credits || a.rawTimeMs - b.rawTimeMs;
}

export class RaceRoster {
  readonly racers = new Map<string, RacerRecord>();

  constructor(
    readonly localId: string,
    rivalIds: string[],
    private readonly finishWindowMs = FINISH_WINDOW_MS,
  ) {
    [localId, ...rivalIds].forEach((id) => this.racers.set(id, { id, dnf: false, left: false }));
  }

  get ids(): string[] {
    return [...this.racers.keys()];
  }

  get rivalIds(): string[] {
    return this.ids.filter((id) => id !== this.localId);
  }

  has(id: string): boolean {
    return this.racers.has(id);
  }

  get(id: string): RacerRecord | undefined {
    return this.racers.get(id);
  }

  recordFinish(id: string, result: RaceResult): void {
    const racer = this.racers.get(id);
    if (!racer || racer.result || racer.dnf) return;
    racer.result = { ...result };
  }

  markDnf(id: string): void {
    const racer = this.racers.get(id);
    if (racer && !racer.result) racer.dnf = true;
  }

  markLeft(id: string): void {
    const racer = this.racers.get(id);
    if (racer) racer.left = true;
  }

  /** Menor tempo bruto conhecido: abre o prazo dos demais. */
  firstFinishRawMs(): number | undefined {
    const times = [...this.racers.values()]
      .map((racer) => racer.result?.rawTimeMs)
      .filter((time): time is number => time !== undefined);
    return times.length ? Math.min(...times) : undefined;
  }

  /** Prazo final no relógio local, recalculado se chegar um tempo menor fora de ordem. */
  deadlineAt(raceStartAt: number): number | undefined {
    const first = this.firstFinishRawMs();
    return first === undefined ? undefined : raceStartAt + first + this.finishWindowMs;
  }

  /** Chegada válida: terminou dentro do prazo aberto pelo primeiro. */
  effectiveResult(id: string): RaceResult | undefined {
    const result = this.racers.get(id)?.result;
    const first = this.firstFinishRawMs();
    if (!result || first === undefined) return undefined;
    return result.rawTimeMs > first + this.finishWindowMs ? undefined : result;
  }

  isSettled(id: string): boolean {
    const racer = this.racers.get(id);
    return Boolean(racer && (racer.result || racer.dnf || racer.left));
  }

  allSettled(): boolean {
    return this.ids.every((id) => this.isSettled(id));
  }

  /** Prazo esgotado: quem ainda corre recebe DNF. */
  expireUnsettled(): void {
    this.racers.forEach((racer) => {
      if (!racer.result && !racer.left) racer.dnf = true;
    });
  }

  /** Rivais ainda conectados. */
  connectedRivalIds(): string[] {
    return this.rivalIds.filter((id) => !this.racers.get(id)?.left);
  }

  standings(): Standing[] {
    const entries: Standing[] = this.ids.map((id) => {
      const racer = this.racers.get(id)!;
      const result = this.effectiveResult(id);
      return { id, result, dnf: !result && !racer.left, left: !result && racer.left };
    });
    entries.forEach((entry) => {
      if (!entry.result) return;
      const better = entries.filter((other) => other.result && compareResults(other.result, entry.result!) < 0);
      entry.place = 1 + better.length;
    });
    return entries.sort((a, b) => {
      if (a.result && b.result) return compareResults(a.result, b.result) || a.id.localeCompare(b.id);
      if (a.result || b.result) return a.result ? -1 : 1;
      return a.id.localeCompare(b.id);
    });
  }

  verdictFor(id: string): string {
    const standings = this.standings();
    const own = standings.find((entry) => entry.id === id);
    if (!own?.place) return "DERROTA — DNF";
    const tied = standings.some((entry) => entry.id !== id && entry.place === own.place);
    if (own.place === 1) return tied ? "EMPATE" : "VITÓRIA";
    if (own.place === standings.length && !tied) return "DERROTA";
    return `${own.place}º LUGAR`;
  }

  /** O que este cliente declara ao servidor: o próprio resultado e o observado de cada rival. */
  submission(): {
    result: { rawTimeMs: number | null; credits: number; dnf: boolean };
    observed: Record<string, { rawTimeMs: number | null; credits: number; dnf: boolean }>;
  } {
    const declare = (id: string) => {
      const result = this.effectiveResult(id);
      return result
        ? { rawTimeMs: Math.floor(result.rawTimeMs), credits: result.credits, dnf: false }
        : { rawTimeMs: null, credits: 0, dnf: true };
    };
    return {
      result: declare(this.localId),
      observed: Object.fromEntries(this.rivalIds.map((id) => [id, declare(id)])),
    };
  }
}
