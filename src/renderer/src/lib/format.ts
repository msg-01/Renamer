const numberFormat = new Intl.NumberFormat();

export function count(value: number): string {
  return numberFormat.format(value);
}

/** Parent folder of a Windows path, without needing node:path in the renderer. */
export function parentOf(targetPath: string): string {
  const index = Math.max(targetPath.lastIndexOf('\\'), targetPath.lastIndexOf('/'));
  return index > 0 ? targetPath.slice(0, index) : targetPath;
}

/** Path relative to the scanned root, for the location column. */
export function relativeTo(targetPath: string, rootPath: string): string {
  const root = rootPath.replace(/[\\/]+$/, '');
  const prefix = `${root}\\`;
  if (targetPath.toLowerCase().startsWith(prefix.toLowerCase())) {
    return targetPath.slice(prefix.length);
  }
  return parentOf(targetPath);
}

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
