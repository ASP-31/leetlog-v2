import { SolvedProblem } from '../types/problem';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// The schedule counts from the solve date: the first revision is due
// revisionSchedule[0] days after it, the second one revisionSchedule[1] days
// after it, and so on. Revisions the user already recorded are skipped.
export function getNextRevisionDate(problem: SolvedProblem): number | null {
  if (!problem.needsRevision) return null;

  const day = problem.revisionSchedule[problem.revisionDates.length];
  if (day === undefined) return null;

  return problem.submittedAt + day * MS_PER_DAY;
}

export function isRevisionDue(problem: SolvedProblem): boolean {
  const next = getNextRevisionDate(problem);
  return next !== null && next <= Date.now();
}

export function recordRevision(problem: SolvedProblem): SolvedProblem {
  const now = Date.now();
  const revisionDates = [...problem.revisionDates, now];

  return {
    ...problem,
    revisionDates,
    needsRevision: revisionDates.length < problem.revisionSchedule.length,
    lastRevised: now,
  };
}

export function getDaysUntilRevision(problem: SolvedProblem): number | null {
  const next = getNextRevisionDate(problem);
  if (next === null) return null;
  return Math.max(0, Math.ceil((next - Date.now()) / MS_PER_DAY));
}

export function getRevisionStatus(problem: SolvedProblem): 'due' | 'soon' | 'scheduled' | 'complete' {
  const days = getDaysUntilRevision(problem);
  if (days === null) return 'complete';
  if (days === 0) return 'due';
  if (days <= 3) return 'soon';
  return 'scheduled';
}
