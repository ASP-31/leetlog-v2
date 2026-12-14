import { LeetCodeDetector } from './detector';
import { SubmissionDetector } from './submission-detector';
import { CodeExtractor } from './code-extractor';
import {
  ExtensionMessage,
  ProblemDetectedMessage,
  SubmissionDetectedMessage,
} from '../types/messages';
import { DetectedProblem } from '../types/problem';

console.log('[LeetLog] Content script initialized on', window.location.href);

let currentProblem: DetectedProblem | null = null;
const codeExtractor = new CodeExtractor();

function sendToBackground(message: ExtensionMessage, onResponse?: (response: unknown) => void): void {
  try {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        console.debug('[LeetLog] Background message error:', chrome.runtime.lastError.message);
        return;
      }
      onResponse?.(response);
    });
  } catch (err) {
    console.warn('[LeetLog] Could not send message to background:', err);
  }
}

function reportProblem(problem: DetectedProblem): void {
  currentProblem = problem;
  const message: ProblemDetectedMessage = {
    type: 'PROBLEM_DETECTED',
    payload: problem,
  };
  sendToBackground(message, (response) => console.log('[LeetLog] Background acknowledged:', response));
}

const detector = new LeetCodeDetector((problem) => {
  console.log('[LeetLog] Problem detected:', problem);
  reportProblem(problem);
});

const submissionDetector = new SubmissionDetector(async (submission) => {
  if (!currentProblem) {
    console.debug('[LeetLog] Submission detected but no active problem');
    return;
  }

  if (!submission.accepted) {
    console.log('[LeetLog] Non-accepted submission, skipping');
    return;
  }

  const extracted = await codeExtractor.extract(submission.language);
  if (!extracted) {
    console.warn('[LeetLog] Could not extract code from editor');
    return;
  }

  console.log('[LeetLog] Accepted submission detected, code extracted');

  const message: SubmissionDetectedMessage = {
    type: 'SUBMISSION_DETECTED',
    payload: {
      problem: currentProblem,
      submission: {
        ...submission,
        language: extracted.language,
      },
      code: extracted.code,
    },
  };

  sendToBackground(message, (response) => console.log('[LeetLog] Background processed submission:', response));
});

// The popup asks for the current problem when its cached copy is missing or
// belongs to another tab. Report the current page again.
chrome.runtime.onMessage.addListener((message: { type?: string }) => {
  if (message?.type !== 'REQUEST_PROBLEM') return;

  const problem = detector.detect();
  if (problem) reportProblem(problem);
});

detector.startObserving();
submissionDetector.startObserving();
