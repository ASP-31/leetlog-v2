import { ExtensionMessage } from '../types/messages';
import { DetectedProblem, SolvedProblem, createSolvedProblem } from '../types/problem';
import { SyncJob } from '../types/github';
import { storage } from '../utils/storage';

console.log('[LeetLog] Background service worker initialized');

let cachedActiveProblem: DetectedProblem | null = null;
let queueProcessing = false;

chrome.runtime.onInstalled.addListener(async (details) => {
  console.log('[LeetLog] Extension installed or updated:', details.reason);
  await storage.get('activeProblem');
  await storage.get('problems');
  await storage.get('settings');
  await storage.get('syncQueue');
  await storage.get('streak');
  processSyncQueue();
});

processSyncQueue();
fillRevisionSchedules();

chrome.runtime.onMessage.addListener((message: ExtensionMessage, sender, sendResponse) => {
  console.log('[LeetLog] Background received:', message.type, 'from tab:', sender.tab?.id);

  if (message.type === 'PROBLEM_DETECTED') {
    cachedActiveProblem = message.payload;
    storage.set('activeProblem', message.payload);
    sendResponse({ success: true, cachedSlug: message.payload.titleSlug });
    return true;
  }

  if (message.type === 'GET_CURRENT_PROBLEM') {
    resolveCurrentProblem().then((problem) => {
      sendResponse({
        type: 'GET_CURRENT_PROBLEM_RESPONSE',
        payload: { problem },
      });
    });
    return true;
  }

  if (message.type === 'SUBMISSION_DETECTED') {
    handleSubmission(message.payload.problem, message.payload.submission, message.payload.code)
      .then((solved) => {
        sendResponse({ success: true, solved });
      })
      .catch((err) => {
        console.error('[LeetLog] Submission handling failed:', err);
        sendResponse({ success: false, error: String(err) });
      });
    return true;
  }

  if (message.type === 'GET_SOLVED_PROBLEMS') {
    storage.get('problems').then((problems) => {
      sendResponse({
        type: 'GET_SOLVED_PROBLEMS_RESPONSE',
        payload: { problems },
      });
    });
    return true;
  }

  if (message.type === 'UPDATE_PROBLEM_METADATA') {
    storage.updateSolvedProblem(message.payload.titleSlug, message.payload.updates)
      .then(() => sendResponse({ success: true }))
      .catch((err) => sendResponse({ success: false, error: String(err) }));
    return true;
  }

  if (message.type === 'GET_SETTINGS') {
    storage.get('settings').then((settings) => {
      sendResponse({
        type: 'GET_SETTINGS_RESPONSE',
        payload: { settings },
      });
    });
    return true;
  }

  if (message.type === 'SAVE_SETTINGS') {
    storage.set('settings', message.payload)
      .then(() => sendResponse({ success: true }))
      .catch((err) => sendResponse({ success: false, error: String(err) }));
    return true;
  }

  if (message.type === 'GET_STREAK') {
    storage.getStreak().then((streak) => {
      sendResponse({
        type: 'GET_STREAK_RESPONSE',
        payload: { streak },
      });
    });
    return true;
  }

  if (message.type === 'SYNC_TO_GITHUB') {
    handleSyncToGithub(message.payload.titleSlug)
      .then((result) => sendResponse({ success: true, result }))
      .catch((err) =>
        sendResponse({ success: false, error: err instanceof Error ? err.message : String(err) }),
      );
    return true;
  }

  return false;
});

function slugFromUrl(url: string | undefined): string | null {
  const match = url?.match(/\/problems\/([^/?#]+)/);
  return match ? match[1] : null;
}

async function resolveCurrentProblem(): Promise<DetectedProblem | null> {
  if (!cachedActiveProblem) {
    cachedActiveProblem = await storage.get('activeProblem');
  }

  let activeTab: chrome.tabs.Tab | undefined;
  try {
    [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {
    return cachedActiveProblem;
  }

  // Serve a problem only for the tab the popup was opened on.
  const activeSlug = slugFromUrl(activeTab?.url);
  if (cachedActiveProblem && cachedActiveProblem.titleSlug !== activeSlug) {
    cachedActiveProblem = null;
    await storage.set('activeProblem', null);
  }

  // The page reports a problem once per page. Ask it again after a clear, or
  // when the tab shows a problem the worker has not seen yet.
  if (!cachedActiveProblem && activeSlug && activeTab?.id != null) {
    chrome.tabs.sendMessage(activeTab.id, { type: 'REQUEST_PROBLEM' }).catch(() => {});
  }

  return cachedActiveProblem;
}

async function handleSubmission(
  problem: DetectedProblem,
  submission: { accepted: boolean; language: string; runtime?: number; memory?: number },
  code: string,
): Promise<SolvedProblem> {
  const [existing, settings] = await Promise.all([
    storage.getSolvedProblem(problem.titleSlug),
    storage.get('settings'),
  ]);

  let solved: SolvedProblem;
  if (existing) {
    solved = {
      ...existing,
      attempts: existing.attempts + 1,
      language: submission.language,
      solution: code,
      submittedAt: Date.now(),
      runtime: submission.runtime,
      memory: submission.memory,
      // A new accepted solve starts the revision schedule again.
      needsRevision: true,
      revisionSchedule:
        existing.revisionSchedule.length > 0 ? existing.revisionSchedule : settings.revisionSchedule,
      revisionDates: [],
      lastRevised: undefined,
    };
  } else {
    solved = createSolvedProblem(
      problem,
      submission.language,
      code,
      submission.runtime,
      submission.memory,
    );
    solved.revisionSchedule = settings.revisionSchedule;
  }

  await storage.upsertSolvedProblem(solved);
  await storage.updateStreak();

  const contentChanged =
    !existing ||
    solved.solution !== existing.solution ||
    solved.language !== existing.language ||
    solved.runtime !== existing.runtime ||
    solved.memory !== existing.memory;

  if (settings.autoSync && settings.githubToken && settings.githubRepo && contentChanged) {
    await queueSync(solved);
  }

  console.log('[LeetLog] Problem saved:', solved.titleSlug);
  return solved;
}

// Saved problems from older versions can have no revision schedule, which
// made them show as mastered. Fill them from the current settings.
async function fillRevisionSchedules(): Promise<void> {
  const [problems, settings] = await Promise.all([
    storage.get('problems'),
    storage.get('settings'),
  ]);

  const missing = problems.filter((problem) => !problem.revisionSchedule?.length);
  if (missing.length === 0) return;

  for (const problem of missing) {
    problem.revisionSchedule = settings.revisionSchedule;
  }

  await storage.set('problems', problems);
  console.log(`[LeetLog] Filled revision schedule for ${missing.length} problem(s)`);
}

async function queueSync(solved: SolvedProblem): Promise<void> {
  const queue = await storage.getSyncQueue();

  for (const job of queue) {
    if (job.titleSlug === solved.titleSlug && job.status === 'completed') {
      await storage.removeSyncJob(job.id);
    }
  }

  const active = queue.find(
    (job) =>
      job.titleSlug === solved.titleSlug &&
      !isStaleSync(job) &&
      (job.status === 'pending' ||
        job.status === 'syncing' ||
        (job.status === 'failed' && job.attempts < job.maxAttempts))
  );

  if (active) {
    console.log(`[LeetLog] Sync already queued for ${solved.titleSlug}, skipping duplicate`);
    return;
  }

  const job = {
    id: `sync-${solved.titleSlug}-${Date.now()}`,
    problemId: solved.problemId || solved.titleSlug,
    titleSlug: solved.titleSlug,
    status: 'pending' as const,
    attempts: 0,
    maxAttempts: 5,
    files: [],
  };

  await storage.addToSyncQueue(job);
  processSyncQueue();
}

const STALE_SYNC_MS = 2 * 60 * 1000;

// A job left in 'syncing' means the service worker stopped mid-run.
function isStaleSync(job: SyncJob): boolean {
  return job.status === 'syncing' && Date.now() - (job.lastAttempt ?? 0) > STALE_SYNC_MS;
}

async function processSyncQueue(): Promise<void> {
  if (queueProcessing) return;
  queueProcessing = true;

  try {
    const queue = await storage.getSyncQueue();
    const pending = queue.filter(
      (job) =>
        job.attempts < job.maxAttempts &&
        (job.status === 'pending' || job.status === 'failed' || isStaleSync(job)),
    );

    for (const job of pending) {
      const attempts = job.attempts + 1;
      await storage.updateSyncJob(job.id, { status: 'syncing', attempts, lastAttempt: Date.now() });

      try {
        await syncProblemToGithub(job.titleSlug);
        await storage.updateSyncJob(job.id, { status: 'completed' });
      } catch (err) {
        const backoff = Math.min(1000 * Math.pow(2, attempts), 300000);
        console.warn(`[LeetLog] Sync failed for ${job.titleSlug}, retry in ${backoff}ms:`, err);
        await storage.updateSyncJob(job.id, { status: 'failed', attempts, error: errorText(err) });

        setTimeout(() => processSyncQueue(), backoff);
      }
    }
  } finally {
    queueProcessing = false;
  }
}

// Manual sync: send this problem now and report the result to the popup.
// Automatic sync uses the same work, through the queue and its retries.
async function handleSyncToGithub(titleSlug: string): Promise<{ synced: boolean }> {
  const settings = await storage.get('settings');
  if (!settings.githubToken || !settings.githubRepo) {
    throw new Error('GitHub not configured');
  }

  // The problem is sent now, so queued retries for it are not needed.
  const queue = await storage.getSyncQueue();
  for (const job of queue) {
    if (job.titleSlug === titleSlug) await storage.removeSyncJob(job.id);
  }

  await syncProblemToGithub(titleSlug);
  return { synced: true };
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

// Sends one problem to GitHub, checks the file there, and records the result.
// Throws when GitHub fails, so the caller can retry or show the error.
async function syncProblemToGithub(titleSlug: string): Promise<void> {
  try {
    const { SyncManager } = await import('../github/sync');
    await new SyncManager().syncProblem(titleSlug);
  } catch (err) {
    await storage.updateSolvedProblem(titleSlug, {
      syncedToGitHub: false,
      lastSyncAttempt: Date.now(),
      syncError: errorText(err),
    });
    throw err;
  }

  await storage.updateSolvedProblem(titleSlug, {
    syncedToGitHub: true,
    lastSyncAttempt: Date.now(),
    syncError: undefined,
  });
}

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId);
    if (!tab.url || !tab.url.includes('leetcode.com/problems/')) {
      cachedActiveProblem = null;
      await storage.set('activeProblem', null);
    }
  } catch (err) {
    console.debug('[LeetLog] Error checking active tab:', err);
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url) {
    if (!tab.url.includes('leetcode.com/problems/')) {
      const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (activeTabs.some(t => t.id === tabId)) {
        cachedActiveProblem = null;
        await storage.set('activeProblem', null);
      }
    }
  }
});
