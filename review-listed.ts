/**
 * "Review listed PRs" in a lane heading: which PRs it counts and queues, and when its inline
 * confirm must go away. Pure, so the panel's rules are unit-tested.
 */
export type SearchableItem = { key: string; title: string; repo: string; number: number; author: string; labels: readonly string[] };

/** The lane search box: `query` is already trimmed and lowercased ("" matches everything). */
export function matchesSearch(item: SearchableItem, query: string): boolean {
  return query === "" || `${item.title} ${item.repo} ${item.number} ${item.author} ${item.labels.join(" ")}`.toLowerCase().includes(query);
}

export const NO_KEYS: readonly string[] = [];

/** The server's queueable keys for a lane (`autoListable`), narrowed to the items the panel shows. */
export function listableIn(listable: readonly string[] | undefined, shown: readonly { key: string }[]): readonly string[] {
  if (listable === undefined || listable.length === 0) return NO_KEYS;
  const inView = new Set(shown.map((item) => item.key));
  const kept = listable.filter((key) => inView.has(key));
  return kept.length === listable.length ? listable : kept;
}

export type Asking = { keys: string[]; busy: boolean } | null;

/**
 * True when the open confirm no longer has anything to confirm: Auto Review was turned off,
 * or no listed PR is left (reviewed, hidden, or filtered out by the search). A confirm whose
 * request is already on its way stays until the request ends.
 */
export function askingStale(asking: Asking, autoReview: boolean, listedCount: number): boolean {
  return asking !== null && !asking.busy && (!autoReview || listedCount === 0);
}
