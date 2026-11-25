/** Presentation-only formatting. No tree, selection or scan knowledge. */

/** `2026-11-21T01:07:27.822Z` -> `21 Nov 2026, 01:07` */
export function shortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const numberFormat = new Intl.NumberFormat();

export function count(value: number): string {
  return numberFormat.format(value);
}

/** Longest common prefix/suffix, so only the changed characters are marked. */
export function diffName(before: string, after: string): {
  keptBefore: string;
  removed: string;
  added: string;
  keptAfter: string;
} {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }

  return {
    keptBefore: before.slice(0, prefix),
    removed: before.slice(prefix, before.length - suffix),
    added: after.slice(prefix, after.length - suffix),
    keptAfter: after.slice(after.length - suffix),
  };
}
