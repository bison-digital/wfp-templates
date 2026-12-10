import * as Effect from "effect/Effect";
import { LIBRARY_TAG_PREFIX } from "./tagPrefix.ts";

/** The tag prefix that records the template version a script was uploaded from. */
export const VERSION_TAG_PREFIX = `${LIBRARY_TAG_PREFIX}template-version:`;

/** The tag that records a script's template version. */
export const versionTag = (version: string): string => `${VERSION_TAG_PREFIX}${version}`;

const hex = (buffer: ArrayBuffer) =>
  Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** A hash of a template's code and shape, as its deploy recorded them. */
export const templateVersionOf = (
  hash: { bundle?: string; metadata?: string } | undefined,
): Effect.Effect<string> =>
  Effect.gen(function* () {
    const digest = yield* Effect.promise(() =>
      crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify([hash?.bundle ?? null, hash?.metadata ?? null])),
      ),
    );
    return hex(digest).slice(0, 16);
  });
