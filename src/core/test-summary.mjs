// The test summary every PR carries and every tracker evidence comment repeats. One write-up, two places: the PR body, then the
// linked task, so the product owner verifies it there.
//
//   **Test summary**
//   Environment: staging, api build #412
//   Case 1: Manager creates a listing (Passed)
//   1. Log in as a manager on staging
//   2. Open Listings → Create listing, fill the required fields, save
//   Expected: the listing shows in the list with status Draft
//   Actual: it shows with status Draft
//   Evidence: screenshot below (UI) / API response or log snippet (backend); bug fix: before and after
//
// Every case is marked Passed, Failed or Not tested. Pure functions only: callers decide where the text comes from.

export const STATUS = /\b(passed|failed|not tested)\b/i;

/** Pure: why `text` is not a test summary, or null. `needEvidence`: the text itself must carry the evidence (a PR body). */
export function testSummaryError(text = '', { needEvidence = false } = {}) {
  const lines = String(text).split('\n').map((l) => l.trim().replace(/^[-*>]\s+/, '').replace(/\*\*/g, ''));
  const has = (re) => lines.filter((l) => re.test(l)).length;
  const env = has(/^(environment|env)\s*:\s*\S/i);
  const steps = has(/^\d+[.)]\s+\S/);
  const expected = has(/^expected( result)?\s*:\s*\S/i);
  const actual = has(/^actual( result)?\s*:\s*\S/i);
  const status = has(STATUS);
  const evidence = !needEvidence || (/^\s*[-*]?\s*\**evidence\b/im.test(text) && /!\[|<img\b|```|https?:\/\/\S+/.test(text));
  const miss = [!env && 'an "Environment:" line', steps < 2 && 'numbered steps (at least 2)', !expected && 'an "Expected:" line',
    !actual && 'an "Actual:" line', !status && 'a status per case: Passed, Failed or Not tested',
    !evidence && 'an "Evidence" part with a screenshot (UI), an API response or log snippet in a code block (backend), or a link'].filter(Boolean);
  if (!miss.length) return null;
  return `the test summary is missing ${miss.join(', ')}. Format:\n${EXAMPLE}`;
}

export const EXAMPLE = [
  '  **Test summary**',
  '  Environment: staging',
  '  Case 1: Manager creates a listing (Passed)',
  '  1. Log in as a manager on staging',
  '  2. Open Listings → Create listing, fill the required fields, save',
  '  Expected: the listing shows in the list with status Draft',
  '  Actual: it shows with status Draft',
  '  Evidence: screenshot (UI) / API response or log in a code block (backend); bug fix: before and after',
].join('\n');
