/**
 * Whether a workers.dev answer is one of Cloudflare's pages for a Worker the
 * URL doesn't serve yet after a deploy, not the Worker's own answer:
 *
 * - its HTML 404 page, for up to 90 s after a deploy (Alchemy's
 *   test/Cloudflare/Utils/Http.ts);
 * - its HTML 500 "Script not found" page, titled with the Worker's name: met
 *   1 s after a platform Worker's first deploy (2026-12-07).
 */
export const isNotServing = (status: number, text: unknown): boolean =>
  typeof text === "string" &&
  text.trimStart().startsWith("<!DOCTYPE") &&
  (status === 404 || (status === 500 && /<title>\s*Script not found\b/.test(text)));
