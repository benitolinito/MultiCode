/**
 * Races against a timer for the adapters' startup checks, probes and exits.
 * Each helper clears its timer once the race settles, so a promise that
 * settles in time never leaves a timer holding the process open.
 */

/** Settles as `pending` does, or as `onLate` settles the race once `ms` pass first. */
async function raceTimer<T, L>(pending: Promise<T>, ms: number, onLate: (resolve: (value: L) => void, reject: (error: Error) => void) => void): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<L>((resolve, reject) => { timer = setTimeout(() => onLate(resolve, reject), Math.max(0, ms)); });
  try {
    return await Promise.race([pending, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves with what `pending` resolves with, or "late" once `ms` pass first. A rejection still rejects. */
export function withinDeadline<T>(pending: Promise<T>, ms: number): Promise<T | "late"> {
  return raceTimer<T, "late">(pending, ms, (resolve) => resolve("late"));
}

/** Settles as `pending` does, or rejects with `error()` once `ms` pass first. */
export function rejectAfter<T>(pending: Promise<T>, ms: number, error: () => Error): Promise<T> {
  return raceTimer<T, never>(pending, ms, (_resolve, reject) => reject(error()));
}

/** Whether `pending` settles, either way, within `ms`. */
export function settlesWithin(pending: Promise<unknown>, ms: number): Promise<boolean> {
  return raceTimer(pending.then(() => true, () => true), ms, (resolve: (value: boolean) => void) => resolve(false));
}
