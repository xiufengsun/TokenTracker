// Reduced motion still fetches. Skipping it used to hide the count, and now it
// would also disable one-click starring. Screenshot capture stays skipped so
// visual tests do not depend on the live GitHub response.
export function shouldFetchGithubStars({ screenshotCapture }) {
  if (screenshotCapture) return false;
  return true;
}
