/** A campanha pode parar; a sessão online precisa manter presença e relógio. */
export function shouldSleepForOrientation(portrait: boolean, multiplayerActive: boolean): boolean {
  return portrait && !multiplayerActive;
}
