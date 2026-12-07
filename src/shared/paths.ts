/**
 * Path containment for absolute, normalized Windows paths.
 *
 * One helper for both sides of the trust boundary: main refuses any item
 * outside the request's root with this, and the renderer batches a merged
 * selection by the same rule, so the two can never disagree about which root
 * owns a path. Pure string logic — no `node:path` — so the renderer bundle
 * and the engine tests can use it unchanged.
 */
export function isInsidePath(root: string, candidate: string): boolean {
  const base = root.replace(/\//g, '\\').replace(/[\\]+$/, '');
  const target = candidate.replace(/\//g, '\\').replace(/[\\]+$/, '');
  if (!base || !target) return false;
  const lowerBase = base.toLowerCase();
  const lowerTarget = target.toLowerCase();
  // The root itself is not "inside" — apply must refuse it as a rename
  // target, while callers that mean "root or below" check equality first.
  if (lowerTarget === lowerBase) return false;
  return lowerTarget.startsWith(`${lowerBase}\\`);
}
