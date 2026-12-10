/**
 * The prefix of every tag the library writes on a script: its template, its
 * template version and the template it was promoted from.
 */
export const LIBRARY_TAG_PREFIX = "wfp-templates:";

/**
 * Tag prefixes a caller's own tags can't use: Alchemy's ownership tags
 * (`alchemy:stack:`, `alchemy:stage:`, `alchemy:id:`) and the library's.
 */
export const RESERVED_TAG_PREFIXES = ["alchemy:", LIBRARY_TAG_PREFIX] as const;
