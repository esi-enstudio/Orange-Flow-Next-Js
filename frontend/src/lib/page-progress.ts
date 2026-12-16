/**
 * Programmatic hook into the global top page-progress indicator.
 *
 * The indicator starts automatically on `<a>` clicks that navigate within the
 * app. When navigation is triggered imperatively (`router.push` inside a
 * button handler) no anchor is clicked, so the caller must announce the
 * navigation itself.
 */
export const PAGE_PROGRESS_START_EVENT = "page-progress:start";

export function startPageProgress() {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(PAGE_PROGRESS_START_EVENT));
}
