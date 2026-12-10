import * as wfp from "@distilled.cloud/cloudflare/workers-for-platforms";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { LIBRARY_TAG_PREFIX } from "./tagPrefix.ts";

const TEMPLATE_TAG_PREFIX = `${LIBRARY_TAG_PREFIX}template:`;

/** The tag prefix that records the template a `PromotedScript` was promoted from. */
export const PROMOTED_FROM_TAG_PREFIX = `${LIBRARY_TAG_PREFIX}promoted-from:`;

/**
 * `prefix` and a hash of a template's namespace and name, so two templates of
 * one name in two namespaces never share a tag, and no character in either
 * name reaches a list filter.
 */
const hashedTag = (prefix: string, namespace: string | undefined, name: string) =>
  Effect.promise(() =>
    crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify([namespace ?? null, name])),
    ),
  ).pipe(
    Effect.map(
      (digest) =>
        `${prefix}${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0"))
          .join("")
          .slice(0, 16)}`,
    ),
  );

/**
 * The tag that marks a script as a copy of a template: a hash of the
 * template's namespace and name, so two templates of one name in two
 * namespaces never share copies, and no character in either name reaches the
 * list filter.
 *
 * @internal
 */
export const templateTag = (namespace: string | undefined, name: string) =>
  hashedTag(TEMPLATE_TAG_PREFIX, namespace, name);

/**
 * The tag that marks a `PromotedScript` with the template it was promoted
 * from, hashed as {@link templateTag} is: how a template's lineage is found.
 *
 * @internal
 */
export const promotedFromTag = (namespace: string | undefined, name: string) =>
  hashedTag(PROMOTED_FROM_TAG_PREFIX, namespace, name);

/** A script, by its dispatch namespace and name. */
export interface NamespacedScript {
  namespace: string;
  name: string;
}

/** The account's dispatch namespaces, by name. */
export const listNamespaceNames = (accountId: string) =>
  Stream.runCollect(wfp.listDispatchNamespaces.items({ accountId })).pipe(
    Effect.map((namespaces) =>
      Array.from(namespaces).flatMap((ns) => (ns.namespaceName == null ? [] : [ns.namespaceName])),
    ),
  );

/**
 * The scripts in `namespace` carrying `tag`, by name. A namespace deleted
 * since it was listed holds none.
 */
const taggedScripts = (accountId: string, namespace: string, tag: string, limit?: number) => {
  const items = wfp.listDispatchNamespaceScripts.items({
    accountId,
    dispatchNamespace: namespace,
    tags: `${tag}:yes`,
  });
  return Stream.runCollect(limit === undefined ? items : items.pipe(Stream.take(limit))).pipe(
    Effect.map((scripts) =>
      Array.from(scripts).flatMap((script) => (script.id == null ? [] : [script.id])),
    ),
    Effect.catchTag("DispatchNamespaceNotFound", () => Effect.succeed([] as string[])),
  );
};

/** Namespaces read at once by {@link copiesOf}. */
const NAMESPACE_READS = 8;

/**
 * The template's copies in every dispatch namespace of the account, given
 * those namespaces: copies can live in a namespace other than the template's.
 * With `limit`, at most that many per namespace.
 *
 * @internal
 */
export const copiesOf = (
  accountId: string,
  namespaces: readonly string[],
  template: NamespacedScript,
  limit?: number,
) =>
  Effect.gen(function* () {
    const tag = yield* templateTag(template.namespace, template.name);
    const perNamespace = yield* Effect.forEach(
      namespaces,
      (namespace) =>
        Effect.map(taggedScripts(accountId, namespace, tag, limit), (names) =>
          names.map((name) => ({ namespace, name })),
        ),
      { concurrency: NAMESPACE_READS },
    );
    return perNamespace.flat();
  });

/**
 * The templates promoted from a template: the scripts in its namespace
 * tagged {@link promotedFromTag} with it.
 *
 * @internal
 */
export const promotedFrom = (accountId: string, template: NamespacedScript) =>
  Effect.gen(function* () {
    const tag = yield* promotedFromTag(template.namespace, template.name);
    return yield* taggedScripts(accountId, template.namespace, tag);
  });
