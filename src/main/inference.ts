/**
 * Pure rule inference: learns Pattern and Replace rules from examples.
 *
 * Everything in this module is side-effect free — no filesystem, no Electron,
 * no session state. `Renamer` delegates to it, which keeps the engine class
 * about scanning/apply/undo and makes inference testable on its own.
 *
 * The honesty contract: never return a rule that fails its own examples, and
 * never blame an example pair for a conflict that was not actually proven.
 */
import { runStemSteps, splitExtension } from '../shared/replace.ts';
import type {
  InferConfidence,
  InferConflict,
  InferResult,
  ReplaceStep,
  SmartRuleRequest,
} from '../shared/types.ts';

/** The downloader's hash suffix: `Chapter 1_bb5ec6`. */
const HASH_SUFFIX = /^(?<base>.+)_[0-9a-f]{6}$/i;

interface Affix {
  prefix: string;
  suffix: string;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Escapes `$` for a regex replacement, where `$1` means a capture. */
function escapeReplacement(s: string): string {
  return s.replace(/\$/g, '$$$$');
}

function commonPrefix(values: readonly string[]): string {
  if (values.length === 0) return '';
  let end = values[0].length;
  for (const value of values) {
    let i = 0;
    while (i < end && i < value.length && value[i] === values[0][i]) i++;
    end = i;
  }
  return values[0].slice(0, end);
}

function commonSuffix(values: readonly string[]): string {
  if (values.length === 0) return '';
  let start = values[0].length;
  for (const value of values) {
    let i = 0;
    while (
      i < start &&
      i < value.length &&
      value[value.length - 1 - i] === values[0][values[0].length - 1 - i]
    ) {
      i++;
    }
    start = i;
  }
  return values[0].slice(values[0].length - start);
}

/** The first alphanumeric run, used to anchor a prefix removal. */
function firstWord(value: string): string {
  return /[A-Za-z0-9]+/.exec(value)?.[0] ?? '';
}

/**
 * Learns steps for the part of the name that changes, given the constant
 * prefix/suffix already handled.
 *
 * Only two shapes are supported, and both are verified against every example
 * before they are returned:
 * - the whole middle is identical across examples -> one literal rewrite;
 * - the middle ends in digits -> a literal rewrite plus one-digit zero padding.
 *
 * Anything else returns null. A guessed step that only fits the examples is
 * worse than no suggestion, because it looks like a general rule.
 */
function learnMiddle(work: string[], desired: string[]): ReplaceStep[] | null {
  if (work.length !== desired.length || work.length === 0) return null;

  // Text both sides keep at the end is context, not something to rewrite.
  const workSuffix = commonSuffix(work);
  const desiredSuffix = commonSuffix(desired);
  let anchor = 0;
  while (
    anchor < workSuffix.length &&
    anchor < desiredSuffix.length &&
    workSuffix[workSuffix.length - 1 - anchor] === desiredSuffix[desiredSuffix.length - 1 - anchor]
  ) {
    anchor++;
  }

  const shortest = Math.min(
    ...work.map((value, i) => Math.min(value.length, desired[i].length)),
  );
  anchor = Math.min(anchor, Math.max(0, shortest - 1));

  return learnSegment(
    work.map((value) => value.slice(0, value.length - anchor)),
    desired.map((value) => value.slice(0, value.length - anchor)),
  );
}

function learnSegment(work: string[], desired: string[]): ReplaceStep[] | null {
  if (work.length !== desired.length || work.length === 0) return null;
  if (work.every((value, i) => value === desired[i])) return [];

  // 1. The middle is constant across every example.
  const workFirst = work[0];
  const desiredFirst = desired[0];
  if (work.every((value) => value === workFirst) && desired.every((value) => value === desiredFirst)) {
    if (!workFirst) return null;
    return [{ find: workFirst, replace: desiredFirst, regex: false }];
  }

  // 2. A literal followed by digits: Ep8 -> Ep 08, Episode 8 -> Episode 08.
  const workParts = work.map((value) => /^(.*?)(\d+)$/.exec(value));
  const desiredParts = desired.map((value) => /^(.*?)(\d+)$/.exec(value));
  if (workParts.some((part) => !part) || desiredParts.some((part) => !part)) return null;

  const workLiterals = workParts.map((part) => part![1]);
  const desiredLiterals = desiredParts.map((part) => part![1]);
  const workNumbers = workParts.map((part) => part![2]);
  const desiredNumbers = desiredParts.map((part) => part![2]);

  if (!workLiterals.every((value) => value === workLiterals[0])) return null;
  if (!desiredLiterals.every((value) => value === desiredLiterals[0])) return null;

  const workLiteral = workLiterals[0];
  const desiredLiteral = desiredLiterals[0];
  const steps: ReplaceStep[] = [];

  if (workLiteral !== desiredLiteral) {
    // An insertion at the very start has no literal to anchor on.
    if (!workLiteral) return null;
    steps.push({ find: workLiteral, replace: desiredLiteral, regex: false });
  }

  if (!workNumbers.every((value, i) => value === desiredNumbers[i])) {
    // Only 1 -> 2 digit zero padding is supported. Two digits are already
    // correct, and wider padding would need a formatting language.
    const padded = workNumbers.every((value, i) => desiredNumbers[i] === value.padStart(2, '0'));
    if (!padded || !desiredLiteral) return null;
    if (!workNumbers.some((value) => value.length === 1)) return null;

    steps.push({
      find: `${escapeRegex(desiredLiteral)}(\\d)\\b`,
      replace: `${escapeReplacement(desiredLiteral)}0$1`,
      regex: true,
    });
  }

  return steps;
}

/**
 * Every way `desired` can be carved out of `current`: the text before it and
 * the text after it.
 *
 * Affixes must sit *outside* the desired name. Taking the plain common prefix
 * and suffix of the inputs is wrong: `[Alpha]` and `[Beta]` share the trailing
 * "a]" — that would cut a letter off the base name.
 */
function affixCandidates(current: string, desired: string): Affix[] {
  const out: Affix[] = [];
  for (let i = current.indexOf(desired); i !== -1; i = current.indexOf(desired, i + 1)) {
    out.push({
      prefix: current.slice(0, i),
      suffix: current.slice(i + desired.length),
    });
  }
  return out;
}

/** A stem parsed as literal prefix + digit run + literal suffix. */
interface SequencePart {
  literal: string;
  digits: string;
  suffix: string;
}

function sequencePart(value: string): SequencePart | null {
  const m = /^(.*?)(\d+)(.*)$/.exec(value);
  return m ? { literal: m[1], digits: m[2], suffix: m[3] } : null;
}

/**
 * Feature 34: the names are one literal with a varying number in the middle
 * (`Ep1…Ep12`). Offer a step that rewrites the literal and keeps the number.
 *
 * Returns null unless every example fits AND at least two numbers differ:
 * a sequence of one shape with identical numbers is not a sequence. Padding
 * is only proposed for the 1 -> 2 digit zero-pad the step language can prove.
 */
function detectSequenceRule(examples: SmartRuleRequest[]): ReplaceStep[] | null {
  const parts = examples.map((e) => ({
    work: sequencePart(splitExtension(e.current.trim()).stem),
    want: sequencePart(splitExtension(e.desired.trim()).stem),
  }));
  if (parts.length < 2 || parts.some((p) => !p.work || !p.want)) return null;
  const pairs = parts as Array<{ work: SequencePart; want: SequencePart }>;

  const first = pairs[0].work;
  if (!pairs.every((p) => p.work.literal === first.literal && p.work.suffix === first.suffix)) {
    return null;
  }
  if (new Set(pairs.map((p) => p.work.digits)).size < 2) return null;

  const wantFirst = pairs[0].want;
  if (!pairs.every((p) => p.want.literal === wantFirst.literal && p.want.suffix === wantFirst.suffix)) {
    return null;
  }

  const literalChanged =
    first.literal !== wantFirst.literal || first.suffix !== wantFirst.suffix;
  const sameNumbers = pairs.every((p) => p.work.digits === p.want.digits);

  const steps: ReplaceStep[] = [];
  if (literalChanged) {
    if (!first.literal && !first.suffix) return null; // pure digits: no anchor.
    steps.push({
      find: `^${escapeRegex(first.literal)}(\\d+)${escapeRegex(first.suffix)}$`,
      replace: `${escapeReplacement(wantFirst.literal)}$1${escapeReplacement(wantFirst.suffix)}`,
      regex: true,
    });
  }

  if (!sameNumbers) {
    // Only the 1 -> 2 digit zero-pad is provable with the step language.
    const padded = pairs.every(
      (p) => p.work.digits.length < 2 && p.want.digits === p.work.digits.padStart(2, '0'),
    );
    if (!padded) return null;
    if (!wantFirst.literal || wantFirst.suffix) return null;
    const anchor = literalChanged ? wantFirst.literal : first.literal;
    steps.push({
      find: `${escapeRegex(anchor)}(\\d)\\b`,
      replace: `${escapeReplacement(anchor)}0$1`,
      regex: true,
    });
  }

  if (steps.length === 0) return null;
  return steps;
}

/**
 * Feature 35: a packed date (`20250101`) that should become ISO (`2025-01-01`).
 * One shape only — the examples must show exactly this, digit group by digit
 * group, so the proposed step is a fact about the examples, not a guess.
 */
function detectDateRule(examples: SmartRuleRequest[]): ReplaceStep[] | null {
  const parsed = examples.map((e) => ({
    work: /^(.*?)(\d{4})(\d{2})(\d{2})(.*?)$/.exec(splitExtension(e.current.trim()).stem),
    want: splitExtension(e.desired.trim()).stem,
  }));
  if (parsed.length < 1 || parsed.some((p) => !p.work)) return null;

  const first = parsed[0].work!;
  const literal = first[1];
  const suffix = first[5];
  const steps: ReplaceStep[] = [];
  const proposed: string[] = [];

  for (const p of parsed) {
    const m = p.work!;
    if (m[1] !== literal || m[5] !== suffix) return null;
    const iso = `${m[2]}-${m[3]}-${m[4]}`;
    // Desired = same prefix + ISO date + same suffix, else it is not this shape.
    if (p.want !== `${m[1]}${iso}${m[5]}`) return null;
    proposed.push(`${m[1]}${iso}${m[5]}`);
  }

  // Nothing changes? Not a rule.
  if (parsed.every((p, i) => splitExtension(examples[i].current.trim()).stem === proposed[i])) {
    return null;
  }

  steps.push({
    find: `^${escapeRegex(literal)}(\\d{4})(\\d{2})(\\d{2})${escapeRegex(suffix)}$`,
    replace: `${escapeReplacement(literal)}$1-$2-$3${escapeReplacement(suffix)}`,
    regex: true,
  });
  return steps;
}

/**
 * Checks candidate steps against every example on stems only — exactly how
 * `suggestReplaceSteps` verifies, so both inference paths agree on file and
 * folder semantics. Returns the index of the first failing example.
 */
function verifyStemSteps(examples: SmartRuleRequest[], steps: ReplaceStep[]): number {
  for (let i = 0; i < examples.length; i++) {
    const current = splitExtension(examples[i].current.trim()).stem;
    const desired = splitExtension(examples[i].desired.trim()).stem;
    if (runStemSteps(current, steps) !== desired) return i;
  }
  return -1;
}

/**
 * Derives a regex pattern from a single "current -> desired" example.
 * Extensions are ignored during comparison so files behave like folders.
 *
 * Returns null when the example is ambiguous and the user must provide more.
 * Guessing here is worse than asking: a literal rule built from one example
 * matches that example and nothing else.
 */
export function generateSmartRule(request: SmartRuleRequest): string | null {
  const { current, desired } = request;
  if (!current || !desired) return null;

  const currentStem = splitExtension(current).stem;
  const desiredStem = splitExtension(desired).stem;

  if (!currentStem || !desiredStem) return null;
  if (currentStem === desiredStem) return null;

  // 1. Downloader hash suffix:  Chapter 1_bb5ec6  ->  Chapter 1
  const hash = HASH_SUFFIX.exec(currentStem);
  if (hash && hash.groups?.base === desiredStem) {
    return '^(?<base>.+)_[0-9a-f]{6}$';
  }

  // 2. Numeric prefix:  01 - Title  ->  Title
  const prefix = /^(\d+[_.\s-]+)(.*)$/.exec(currentStem);
  if (prefix && prefix[2] === desiredStem) {
    return '^(?:\\d+[_.\\s-]+)(?<base>.+)$';
  }

  return null;
}

/**
 * Derives a rule that satisfies *every* example at once.
 *
 * This is what backs the "that's ambiguous - give me 3 examples" flow: one
 * example may be explainable in several ways, but three rarely are.
 * Returns null if no single pattern explains all of them.
 */
export function generateSmartRuleFromExamples(examples: SmartRuleRequest[]): string | null {
  const valid = examples.filter((e) => e?.current && e?.desired);
  if (valid.length === 0) return null;
  if (valid.length === 1) return generateSmartRule(valid[0]);

  const pairs = valid.map((e) => ({
    current: splitExtension(e.current).stem,
    desired: splitExtension(e.desired).stem,
  }));

  if (pairs.some((p) => !p.current || !p.desired)) return null;

  // Try the named strategies first: they produce readable, stable rules.
  const candidates: Array<{ pattern: string; test: (s: string, d: string) => boolean }> = [
    {
      pattern: '^(?<base>.+)_[0-9a-f]{6}$',
      test: (s, d) => {
        const m = HASH_SUFFIX.exec(s);
        return !!m && m.groups?.base === d;
      },
    },
    {
      pattern: '^(?:\\d+[_.\\s-]+)(?<base>.+)$',
      test: (s, d) => {
        const m = /^(\d+[_.\s-]+)(.*)$/.exec(s);
        return !!m && m[2] === d;
      },
    },
  ];

  for (const candidate of candidates) {
    if (pairs.every((p) => candidate.test(p.current, p.desired))) {
      return candidate.pattern;
    }
  }

  // General fallback: a literal prefix and suffix around the desired name.
  // Keep only affixes that hold for every example, then take the most
  // specific one (longest literal text).
  let shared = affixCandidates(pairs[0].current, pairs[0].desired);

  for (let k = 1; k < pairs.length && shared.length > 0; k++) {
    const next = affixCandidates(pairs[k].current, pairs[k].desired);
    shared = shared.filter((a) =>
      next.some((b) => b.prefix === a.prefix && b.suffix === a.suffix),
    );
  }

  if (shared.length === 0) return null;

  const best = shared.reduce((a, b) =>
    b.prefix.length + b.suffix.length > a.prefix.length + a.suffix.length ? b : a,
  );

  // Nothing literal to anchor on: the rule would just be "anything".
  if (!best.prefix && !best.suffix) return null;

  const suffixPart = best.suffix ? escapeRegex(best.suffix) : '';
  return `^${escapeRegex(best.prefix)}(?<base>.+?)${suffixPart}$`;
}

/**
 * Works out a rule from examples, and says why when it cannot.
 *
 * The distinction matters: "add more examples" is useless advice when the
 * examples already show a rewrite that a single `base` group cannot express.
 */
export function inferRule(
  examples: SmartRuleRequest[],
  mode: 'pattern' | 'replace',
  relaxed = false,
): InferResult {
  const valid = (examples ?? []).filter(
    (example) => example?.current?.trim() && example?.desired?.trim(),
  );

  if (valid.length === 0) {
    return { ok: false, reason: 'need-more', message: 'Type at least one example first.' };
  }

  if (mode === 'replace') {
    if (valid.length < 2) {
      return {
        ok: false,
        reason: 'need-more',
        message: 'Add a second example so the app can tell constant text from per-file text.',
      };
    }

    const steps = suggestReplaceSteps(valid);
    if (steps) {
      return {
        ok: true,
        rule: { kind: 'replace', steps },
        note: 'Generated from your examples. Check the steps and the preview before applying.',
        confidence: inferConfidence(valid.length, false),
      };
    }

    // Relaxed retry: sequence and date shapes join the search.
    if (relaxed) {
      const loose = inferLooseSteps(valid);
      if (loose) {
        return {
          ok: true,
          rule: { kind: 'replace', steps: loose },
          note: 'Found with relaxed matching (sequence/date detection). Check the steps and the preview before applying.',
          confidence: inferConfidence(valid.length, true),
        };
      }
    }

    return {
      ok: false,
      reason: 'cannot-express',
      message:
        'These examples do not share one sequence of find → replace steps. Add the steps by hand — the preview shows every name before anything moves.',
      conflict: findReplaceConflict(valid),
    };
  }

  const pattern =
    valid.length === 1
      ? generateSmartRule(valid[0])
      : generateSmartRuleFromExamples(valid);

  if (pattern) {
    return {
      ok: true,
      rule: { kind: 'pattern', pattern },
      confidence: inferConfidence(valid.length, false),
    };
  }

  // Relaxed retry: the names may be a numbered sequence or a packed date,
  // which one keep-a-part pattern can never express. The answer is then a
  // Replace rule; the caller switches the editor to Replace to show it.
  if (relaxed && valid.length >= 2) {
    const loose = inferLooseSteps(valid);
    if (loose) {
      return {
        ok: true,
        rule: { kind: 'replace', steps: loose },
        note: 'This is a sequence/date shape, so it became a Replace rule. Check the steps and the preview before applying.',
        confidence: inferConfidence(valid.length, true),
      };
    }
  }

  if (valid.some((example) => !isAffixOnly(example))) {
    return {
      ok: false,
      reason: 'cannot-express',
      message:
        'These examples rewrite text inside the name, not just a prefix or suffix. One keep-a-part pattern cannot express that — switch to Replace and list the changes.',
      conflict: findPatternConflict(valid),
    };
  }

  if (valid.length === 1) {
    return {
      ok: false,
      reason: 'need-more',
      message:
        'That example can be explained more than one way. Add a second and third so the app can pin the rule down.',
    };
  }

  return {
    ok: false,
    reason: 'cannot-express',
    message:
      'No single prefix/suffix rule fits all these examples. Use Replace to describe the changes step by step.',
    conflict: findPatternConflict(valid),
  };
}

/**
 * Relaxed inference: sequence detection, then date detection. Both verify
 * every example on stems before they are returned, so "relaxed" widens the
 * search space, never the correctness bar.
 */
function inferLooseSteps(examples: SmartRuleRequest[]): ReplaceStep[] | null {
  for (const detect of [detectSequenceRule, detectDateRule]) {
    const steps = detect(examples);
    if (steps && verifyStemSteps(examples, steps) === -1) return steps;
  }
  return null;
}

/**
 * Feature 37: evidence strength. The rule already reproduces every example
 * (that is a hard requirement, not part of the score), so confidence says
 * how much evidence backs the shape: one example underdetermines any rule,
 * three or more rarely do. A relaxed success drops one level because the
 * shape needed a looser search to be found.
 */
function inferConfidence(examples: number, relaxed: boolean): InferConfidence {
  const base = examples <= 1 ? 0.4 : examples === 2 ? 0.7 : 0.9;
  const score = relaxed ? Math.round(base * 0.8 * 100) / 100 : base;
  const level: InferConfidence['level'] =
    score >= 0.9 ? 'high' : score >= 0.6 ? 'medium' : 'low';
  return { score, examples, level };
}

/**
 * Feature 33: where inference first failed, and — only when provable — the
 * pair of examples that genuinely cannot share a rule.
 *
 * The growing-set pass finds the first prefix of examples with no rule. The
 * pairwise pass then PROVES a conflict: two examples are only named together
 * when inference fails on just those two. Otherwise the report says where
 * inference failed and leaves the blame out.
 */
function findPatternConflict(valid: SmartRuleRequest[]): InferConflict | undefined {
  if (valid.length < 2) return undefined;
  for (let k = 2; k <= valid.length; k++) {
    if (generateSmartRuleFromExamples(valid.slice(0, k))) continue;
    const suspect = valid[k - 1];
    for (let j = 0; j < k - 1; j++) {
      if (!generateSmartRuleFromExamples([valid[j], suspect])) {
        return {
          current: suspect.current,
          desired: suspect.desired,
          otherCurrent: valid[j].current,
          otherDesired: valid[j].desired,
          why: `Examples ${j + 1} and ${k} cannot share one prefix/suffix rule. Check them for a typo.`,
        };
      }
    }
    return {
      current: suspect.current,
      desired: suspect.desired,
      why: `Inference first failed when example ${k} was added, but no single earlier example clearly disagrees with it.`,
    };
  }
  return undefined;
}

/** Feature 33, Replace flavour: same standard of proof with step inference. */
function findReplaceConflict(valid: SmartRuleRequest[]): InferConflict | undefined {
  if (valid.length < 3) return undefined;
  for (let k = 3; k <= valid.length; k++) {
    if (suggestReplaceSteps(valid.slice(0, k))) continue;
    const suspect = valid[k - 1];
    for (let j = 0; j < k - 1; j++) {
      if (!suggestReplaceSteps([valid[j], suspect])) {
        return {
          current: suspect.current,
          desired: suspect.desired,
          otherCurrent: valid[j].current,
          otherDesired: valid[j].desired,
          why: `Examples ${j + 1} and ${k} cannot share one sequence of steps. Check them for a typo.`,
        };
      }
    }
    return {
      current: suspect.current,
      desired: suspect.desired,
      why: `Inference first failed when example ${k} was added, but no single earlier example clearly disagrees with it.`,
    };
  }
  return undefined;
}

/** True when the desired name is a contiguous piece of the current name. */
function isAffixOnly(example: SmartRuleRequest): boolean {
  const current = splitExtension(example.current.trim()).stem;
  const desired = splitExtension(example.desired.trim()).stem;
  return !!current && !!desired && current.includes(desired);
}

/**
 * Best-effort Replace rule from examples.
 *
 * Returns null unless the steps reproduce every example exactly. It also
 * refuses a single example: with one name, constant text and per-file text
 * are indistinguishable, and a literal step would look like a rule while
 * matching only that file.
 */
function suggestReplaceSteps(examples: SmartRuleRequest[]): ReplaceStep[] | null {
  const pairs = examples
    .filter((example) => example?.current?.trim() && example?.desired?.trim())
    .map((example) => ({
      current: splitExtension(example.current.trim()).stem,
      desired: splitExtension(example.desired.trim()).stem,
    }));

  if (pairs.length < 2) return null;
  if (pairs.some((pair) => !pair.current || !pair.desired)) return null;
  if (pairs.every((pair) => pair.current === pair.desired)) return null;

  // A prefix is only safe to remove when what remains starts like the
  // desired name. This is what stops the shared "…Ep" prefix from being
  // eaten along with the downloader tag.
  const anchor = firstWord(pairs[0].desired);
  if (!anchor) return null;
  if (!pairs.every((pair) => pair.desired.startsWith(anchor))) return null;

  const shared = commonPrefix(pairs.map((pair) => pair.current));
  const prefixLengths = Array.from({ length: shared.length }, (_, i) => i + 1)
    .filter((length) =>
      pairs.every((pair) => {
        const rest = pair.current.slice(length);
        return rest.startsWith(anchor) && !pair.desired.includes(pair.current.slice(0, length));
      }),
    )
    .sort((a, b) => b - a);

  for (const prefixLength of [...prefixLengths, 0]) {
    const afterPrefix = pairs.map((pair) => pair.current.slice(prefixLength));
    const sharedEnd = commonSuffix(afterPrefix);

    const suffixLengths = Array.from({ length: sharedEnd.length }, (_, i) => i + 1)
      .filter((length) =>
        pairs.every((pair, i) => !pair.desired.includes(afterPrefix[i].slice(-length))),
      )
      .sort((a, b) => b - a);

    for (const suffixLength of [...suffixLengths, 0]) {
      const work = afterPrefix.map((value) => value.slice(0, value.length - suffixLength));
      const desired = pairs.map((pair) => pair.desired);
      if (work.some((value, i) => !value || !desired[i])) continue;

      const middle = learnMiddle(work, desired);
      if (!middle) continue;

      const steps: ReplaceStep[] = [];
      if (prefixLength > 0) {
        steps.push({
          find: `^${escapeRegex(pairs[0].current.slice(0, prefixLength))}`,
          replace: '',
          regex: true,
        });
      }
      if (suffixLength > 0) {
        steps.push({
          find: `${escapeRegex(afterPrefix[0].slice(-suffixLength))}$`,
          replace: '',
          regex: true,
        });
      }
      steps.push(...middle);
      if (steps.length === 0) continue;

      if (pairs.every((pair) => runStemSteps(pair.current, steps) === pair.desired)) {
        return steps;
      }
    }
  }

  return null;
}
