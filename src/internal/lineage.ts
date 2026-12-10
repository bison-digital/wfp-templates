import * as durableObjects from "@distilled.cloud/cloudflare/durable-objects";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { copiesOf, listNamespaceNames, promotedFrom } from "./templateTag.ts";

/** A Durable Object namespace as the account's listing reports it: its script and class. */
export interface ListedClass {
  script: string;
  class: string;
  dispatchNamespace: string | undefined;
}

/**
 * The account's Durable Object namespaces: one listing, every page, each by
 * the script and class that host it and the dispatch namespace the script
 * lives in.
 *
 * @internal
 */
export const listClasses = (accountId: string) =>
  Stream.runCollect(durableObjects.listNamespaces.items({ accountId, perPage: 1000 })).pipe(
    Effect.map((namespaces) =>
      Array.from(namespaces).flatMap((ns): ListedClass[] =>
        ns.script == null || ns.class == null
          ? []
          : [
              {
                script: ns.script,
                class: ns.class,
                dispatchNamespace: ns.dispatchNamespace ?? undefined,
              },
            ],
      ),
    ),
  );

/** The classes `script` in `namespace` hosts, by `listing`. */
export const hostedBy = (listing: readonly ListedClass[], namespace: string, script: string) =>
  listing.flatMap((ns) =>
    ns.script === script && ns.dispatchNamespace === namespace ? [ns.class] : [],
  );

/** What the lineage walk's reads can fail with. */
type LineageError =
  | Effect.Error<ReturnType<typeof listClasses>>
  | Effect.Error<ReturnType<typeof listNamespaceNames>>
  | Effect.Error<ReturnType<typeof copiesOf>>
  | Effect.Error<ReturnType<typeof promotedFrom>>;

/** What the lineage walk's reads need. */
type LineageServices =
  | Effect.Services<ReturnType<typeof listClasses>>
  | Effect.Services<ReturnType<typeof listNamespaceNames>>
  | Effect.Services<ReturnType<typeof copiesOf>>
  | Effect.Services<ReturnType<typeof promotedFrom>>;

/**
 * Whether a template's lineage still holds any of `classNames`: anything made
 * from it that could carry the class, or its tombstone, to a script that
 * follows it. That's true when any of these holds:
 *
 * - the template has a copy in any dispatch namespace of the account;
 * - a template promoted from it (a script in its namespace tagged
 *   `promotedFromTag` with it) hosts one of `classNames`;
 * - the same holds for a template promoted from it, recursively: a promoted
 *   template's copies follow its drops as the template's do.
 *
 * One Durable Object listing and one dispatch namespace listing per call. A
 * promoted template has one source, so the lineage is a tree; the walk still
 * keeps a visited set.
 *
 * @internal
 */
export const lineageHolds = (
  accountId: string,
  namespace: string,
  name: string,
  classNames: readonly string[],
): Effect.Effect<boolean, LineageError, LineageServices> =>
  Effect.gen(function* () {
    const listing = yield* listClasses(accountId);
    const namespaces = yield* listNamespaceNames(accountId);
    const visited = new Set<string>();
    const pending = [name];
    while (pending.length > 0) {
      const script = pending.shift()!;
      if (visited.has(script)) continue;
      visited.add(script);
      const copies = yield* copiesOf(accountId, namespaces, { namespace, name: script }, 1);
      if (copies.length > 0) return true;
      for (const promoted of yield* promotedFrom(accountId, { namespace, name: script })) {
        if (hostedBy(listing, namespace, promoted).some((c) => classNames.includes(c))) {
          return true;
        }
        pending.push(promoted);
      }
    }
    return false;
  });
