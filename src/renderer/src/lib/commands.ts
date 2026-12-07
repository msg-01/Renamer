/**
 * Feature 69: the command palette's matching brain.
 *
 * Pure and UI-free so the engine tests can grade it. A command is a label the
 * user can type towards; the scorer rewards prefixes, word starts and
 * consecutive runs, and rejects anything that is not a subsequence.
 */

export interface Command {
  id: string;
  /** What the palette shows and matches against. */
  label: string;
  /** One line of context under the label. */
  hint?: string;
  /** Extra words that should find the command without being in its label. */
  keywords?: string;
  /** Disabled commands stay visible but cannot run. */
  disabled?: boolean;
  run: () => void;
}

export interface CommandMatch {
  command: Command;
  /** Higher is better; only ranked matches are listed. */
  score: number;
}

/**
 * Scores `query` against `text`. Subsequence match, greedy: earlier and
 * tighter hits score higher. Returns null when the query cannot be formed
 * from the text at all.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase().trim();
  const t = text.toLowerCase();
  if (!q) return 0;
  if (!t) return null;

  let score = 0;
  let ti = 0;
  let streak = 0;
  let lastHit = -2;

  for (let qi = 0; qi < q.length; qi++) {
    const ch = q[qi];
    if (ch === ' ') continue; // Word separators are free.

    const found = t.indexOf(ch, ti);
    if (found === -1) return null;

    // Consecutive characters are one word being typed, not a lucky scatter.
    streak = found === lastHit + 1 ? streak + 1 : 0;
    score += 10 + streak * 6;
    // A hit at a word start (or the very beginning) is a prefix match.
    if (found === 0 || /[\s\-_\\/([{'"]/.test(t[found - 1])) score += 8;
    lastHit = found;
    ti = found + 1;
  }

  // Shorter texts are more specific: "Rescan" beats "Rescan after apply".
  score += Math.max(0, 20 - (t.length - q.length));
  return score;
}

/** The palette's list: every command that matches, best first. */
export function rankCommands(commands: readonly Command[], query: string): Command[] {
  const matches: CommandMatch[] = [];
  for (const command of commands) {
    const labelScore = fuzzyScore(query, command.label);
    const keywordScore = command.keywords ? fuzzyScore(query, command.keywords) : null;
    const score =
      labelScore === null
        ? keywordScore === null
          ? null
          : // Keyword-only hits rank below label hits.
            keywordScore / 2
        : keywordScore === null
          ? labelScore
          : Math.max(labelScore, keywordScore);
    if (score !== null) matches.push({ command, score });
  }
  return matches
    .sort((a, b) => b.score - a.score || a.command.label.localeCompare(b.command.label))
    .map((match) => match.command);
}
