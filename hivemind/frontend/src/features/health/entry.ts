/** A setup secret arrives as a fragment, never a request path or referrer. Call before render. */
export function captureHealthInvite(): string {
  const match = /^#health-setup=([A-Za-z0-9_-]{43})$/.exec(window.location.hash);
  if (window.location.hash.startsWith('#health-setup=')) {
    window.history.replaceState(window.history.state,'',window.location.pathname + window.location.search);
  }
  return match?.[1] ?? '';
}
