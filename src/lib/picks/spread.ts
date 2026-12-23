/**
 * Best matches first, but a few from each gallery before the rest: for "people
 * in snow", 74 of the top 100 came from one party (2026-12-22), and someone
 * looking for examples needs to see that other galleries have it too. Reorders
 * only; every result is still there.
 */
export function spreadAcrossGalleries<T extends { eventId: string }>(results: T[], each = 4): T[] {
  const seen = new Map<string, number>();
  const first: T[] = [];
  const rest: T[] = [];
  for (const r of results) {
    const n = seen.get(r.eventId) ?? 0;
    seen.set(r.eventId, n + 1);
    (n < each ? first : rest).push(r);
  }
  return [...first, ...rest];
}

/**
 * The photos of `these` that `others` does not already show. By gallery and
 * filename, not id: a shoot uploaded twice holds two rows for one photo.
 */
export function notIn<T extends { eventId: string; filename: string }>(others: T[], these: T[]): T[] {
  const shown = new Set(others.map((r) => `${r.eventId}:${r.filename}`));
  return these.filter((r) => !shown.has(`${r.eventId}:${r.filename}`));
}
