import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import type { WorkerUploadMetadata } from "@alchemy.run/cloudflare/Workers/Worker";
import { createWorkerName } from "@alchemy.run/cloudflare/Workers/WorkerName";
import * as wfp from "@distilled.cloud/cloudflare/workers-for-platforms";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import type { Input, InputProps } from "alchemy/Input";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { Resource, type ResourceClass } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { recordedExports } from "./internal/classes.ts";
import { copyShape } from "./internal/copyShape.ts";
import {
  downloadScriptModules,
  STALE_CONTENT_WINDOW,
  staleContentSchedule,
  toFiles,
} from "./internal/templateContent.ts";
import { promotedFromTag } from "./internal/templateTag.ts";
import { VERSION_TAG_PREFIX, templateVersionOf, versionTag } from "./internal/templateVersion.ts";
import type { Providers } from "./providers.ts";
import { TemplateChanged, type Template } from "./Template.ts";

const TypeId = "WfpTemplates.PromotedScript" as const;
type TypeId = typeof TypeId;

export interface PromotedScriptProps<Source extends Template | PromotedScript = any> {
  /**
   * The template whose build this one takes: a {@link Template}, or another
   * `PromotedScript`, for a chain such as `canary → beta → stable`. The
   * promoted template lives in its source's namespace.
   */
  from: Source;
  /**
   * The template version to hold, as `templateVersion(from)` and
   * `ManagedScript.templateVersion` report it. Omitted, the template holds the
   * build it has, and a template that doesn't exist yet takes its source's
   * current build. Given, its source must hold that version, in a deploy that
   * doesn't change the source: otherwise the plan fails with
   * {@link PromotionVersionUnavailable} or {@link PromotionSourceChanging}.
   */
  version?: string;
  /**
   * The script name. Changing it, or the source's namespace, replaces the
   * template.
   * @default a name generated from the app, stage and logical ID, as a Worker's is
   */
  name?: string;
}

export interface PromotedScriptAttributes {
  /** The script name. */
  workerName: string;
  /** The dispatch namespace the template lives in: its source's. */
  namespace: string;
  /** The Cloudflare account the template belongs to. */
  accountId: string;
  /**
   * The shape of the template's last upload: its source's recorded shape,
   * with its identity rewritten to its own name (`ALCHEMY_WORKER_NAME`,
   * self-bindings and Durable Object `scriptName`), and the Durable Object
   * classes its uploads have dropped. `ManageScripts` uploads its copies with
   * it. `undefined` after its state was lost, until a deploy copies it
   * again, and in a provisional record: made from a provisional source (see
   * `Template`'s `uploadMetadata`), which the same deploy completes.
   */
  uploadMetadata: WorkerUploadMetadata | undefined;
  /**
   * Cloudflare's hash of the template's code: the code it serves, as read
   * from Cloudflare. Code changed outside Alchemy changes it, which
   * `alchemy drift` reports.
   */
  etag: string | undefined;
  /**
   * Cloudflare's hash of the code its last deploy uploaded: what
   * `alchemy drift --repair` restores. A record, not observed, as
   * `uploadMetadata` is.
   */
  uploadedEtag: string | undefined;
  /**
   * Its source's hashes of the build it holds, so its template version
   * equals the source's by construction.
   */
  hash:
    | {
        assets: string | undefined;
        bundle: string | undefined;
        metadata: string | undefined;
      }
    | undefined;
  /** The template version the template holds. */
  templateVersion: string;
  /** The script name of the template it was promoted from. */
  from: string;
}

export interface PromotedScript<Source extends Template | PromotedScript = any> extends Resource<
  TypeId,
  PromotedScriptProps<Source>,
  PromotedScriptAttributes,
  never,
  Providers
> {}

/** A promotion's props as declared: `from` is the source template itself. */
export interface PromotedScriptInput<Source extends Template | PromotedScript> {
  from: Source;
  version?: Input<string> | undefined;
  name?: Input<string> | undefined;
}

/** The `PromotedScript` constructor: the resource's, typed by the template it is promoted from. */
export type PromotedScriptClass = {
  <Source extends Template | PromotedScript>(
    id: string,
    props: PromotedScriptInput<Source>,
  ): Effect.Effect<PromotedScript<Source>, never, Providers>;
  <Source extends Template | PromotedScript, PropsReq = never>(
    id: string,
    props: Effect.Effect<PromotedScriptInput<Source>, never, PropsReq>,
  ): Effect.Effect<PromotedScript<Source>, never, Providers | PropsReq>;
} & ResourceClass<PromotedScript>;

/**
 * A promotion asks for a template version its source doesn't hold. A
 * promotion takes the build live on its source: give `version` the source's
 * current version, `templateVersion(source)`. After a promoted template's
 * state was lost, it asks for the version again rather than take its
 * source's newer build on its own.
 */
export class PromotionVersionUnavailable extends Data.TaggedError("PromotionVersionUnavailable")<{
  scriptName: string;
  version: string;
  sourceVersion: string;
}> {
  override get message() {
    return `PromotedScript "${this.scriptName}" can't hold template version ${this.version}: its source holds ${this.sourceVersion}. Give \`version\` a version the source holds, such as \`templateVersion(source)\`, in a deploy that doesn't change the source.`;
  }
}

/**
 * A promotion is given a version in a deploy that also changes its source,
 * so which build it would take is ambiguous, and a refusal at apply would
 * come after the source was overwritten. Deploy the source, then promote in a
 * deploy that leaves it alone.
 */
export class PromotionSourceChanging extends Data.TaggedError("PromotionSourceChanging")<{
  scriptName: string;
}> {
  override get message() {
    return `PromotedScript "${this.scriptName}" is given a version in a deploy that also changes its source. Deploy the source first, then promote in a deploy that leaves it alone.`;
  }
}

/**
 * A template in a Workers for Platforms dispatch namespace that holds a
 * pinned build of another template, a {@link Template} or another
 * `PromotedScript`, until the stack gives it a newer `version`. Promoting
 * copies the source's live code and recorded shape: nothing is built again,
 * so the promoted template runs the same artifact, and its template version
 * equals the source's. A deploy that rebuilds the source leaves it alone.
 *
 * A promoted template reads as a `Template` does: `ManageScripts` creates
 * and updates copies from either. With one template per release
 * channel, a new build lands on `canary`, chosen copies move onto it, and
 * after a bake `stable` takes `canary`'s exact build and its copies follow.
 * Who follows which template, and when to promote, are the platform's.
 *
 * The plan refuses a version the source doesn't hold
 * ({@link PromotionVersionUnavailable}), and a version given in a deploy that
 * also changes the source ({@link PromotionSourceChanging}): a promotion
 * always takes the build live on its source. A template that doesn't exist
 * yet is made from its source's build of the same deploy.
 *
 * A promoted template doesn't check its own Durable Object class history: a
 * build that hosts a class its earlier build dropped is promoted as given.
 * Its source's {@link Template} refuses such a build while anything promoted
 * from it hosts the class or has copies.
 *
 * @example
 * ```typescript
 * const canary = yield* WfpTemplates.Template("TenantCanary", {
 *   from: yield* Cloudflare.Worker("TenantCanaryWorker", { namespace, main: "./src/tenant.ts" }),
 * });
 * // Holds the build it has until given a version.
 * const stable = yield* WfpTemplates.PromotedScript("TenantStable", { from: canary });
 * // Promote the canary's current build:
 * //   version: WfpTemplates.templateVersion(canary)
 * ```
 */
export const PromotedScript = Resource<PromotedScript>(TypeId) as PromotedScriptClass;

/**
 * A template's version: a hash of its code and shape as its deploy recorded
 * them, the value `ManagedScript.templateVersion` and a `PromotedScript`'s
 * `version` carry.
 */
export const templateVersion = (template: Template | PromotedScript): Output.Output<string> =>
  template.hash.pipe(Output.mapEffect(templateVersionOf));

/** What a promotion reads from its source: a `Template`'s or a `PromotedScript`'s attributes. */
interface SourceAttributes {
  workerName: string;
  namespace: string;
  uploadMetadata: WorkerUploadMetadata | undefined;
  etag: string | undefined;
  hash: { assets?: string; bundle?: string; metadata?: string } | undefined;
}

/**
 * The source's attributes, when the plan knows them. A source the plan
 * creates or replaces is unresolved, and one it updates shows only its stable
 * attributes: either way, not the `hash` of the build it will hold.
 */
const knownSource = (from: unknown): SourceAttributes | undefined =>
  isResolved(from) && (from as Partial<SourceAttributes> | undefined)?.hash !== undefined
    ? (from as SourceAttributes)
    : undefined;

/** The template version a script's tags record. */
const versionOf = (tags: readonly string[] | null | undefined) =>
  tags?.find((tag) => tag.startsWith(VERSION_TAG_PREFIX))?.slice(VERSION_TAG_PREFIX.length);

/** The script, or `undefined` when it or its namespace doesn't exist. */
const findScript = (accountId: string, namespace: string, name: string) =>
  wfp
    .getDispatchNamespaceScript({ accountId, dispatchNamespace: namespace, scriptName: name })
    .pipe(
      Effect.map(({ script }) => script ?? undefined),
      Effect.catchTag(
        ["DispatchNamespaceScriptNotFound", "DispatchNamespaceNotFound"],
        () => Effect.undefined,
      ),
    );

/** Alchemy's ownership tags, a Worker's: this stack, stage and logical ID. */
const ownershipTags = Effect.fn(function* (id: string) {
  const stack = yield* Stack;
  return [`alchemy:stack:${stack.name}`, `alchemy:stage:${stack.stage}`, `alchemy:id:${id}`];
});

/** The content endpoint still serves an etag other than the one recorded. */
class StaleContent extends Data.TaggedError("StaleContent")<{ etag: string }> {}

/**
 * The source's modules, once its content serves the code its deploy recorded.
 * The content endpoint served a stale etag for 84 s after an upload
 * (measured, 2026-12-01, vault Q74), which a source uploaded earlier in the
 * same deploy meets: wait the window plus 25% ({@link staleContentSchedule}),
 * then fail {@link TemplateChanged} with the etag last seen. A source the
 * namespace doesn't hold fails {@link TemplateChanged} at once.
 */
const sourceCode = (
  accountId: string,
  from: { workerName: string; namespace: string; etag: string },
) =>
  downloadScriptModules({
    accountId,
    dispatchNamespace: from.namespace,
    scriptName: from.workerName,
  }).pipe(
    Effect.flatMap((code) =>
      code.etag === from.etag
        ? Effect.succeed(code)
        : Effect.fail(new StaleContent({ etag: code.etag })),
    ),
    Effect.retry({
      while: (e) => e._tag === "StaleContent",
      schedule: staleContentSchedule,
    }),
    Effect.catchTags({
      StaleContent: (stale) =>
        Effect.fail(
          new TemplateChanged({
            templateName: from.workerName,
            message: `PromotedScript source "${from.workerName}" still served etag ${stale.etag} after ${STALE_CONTENT_WINDOW}, not ${from.etag}, the etag its deploy recorded. Deploy again.`,
          }),
        ),
      DispatchNamespaceScriptNotFound: () =>
        Effect.fail(
          new TemplateChanged({
            templateName: from.workerName,
            message: `PromotedScript source "${from.workerName}" is missing from dispatch namespace "${from.namespace}": it was deleted outside Alchemy. Deploy the stack.`,
          }),
        ),
    }),
  );

export const PromotedScriptProvider = () =>
  Provider.succeed(PromotedScript, {
    stables: ["workerName", "namespace", "accountId"],
    diff: Effect.fn(function* ({ news, output }) {
      // Each prop is resolved or not on its own: a version can wait on a
      // source this plan changes.
      const props = news as InputProps<PromotedScriptProps>;
      // 1. Nothing recorded: the engine creates it.
      if (output === undefined) return undefined;
      // 2. Its identity: its name, and the namespace it shares with its source.
      // A generated name is the engine's: only a name given replaces it, as
      // a Worker's does.
      if (isResolved(props.name) && (props.name ?? output.workerName) !== output.workerName) {
        return { action: "replace" } as const;
      }
      const source = knownSource(props.from);
      const namespace = props.from?.namespace;
      if (isResolved(namespace) && namespace !== undefined && namespace !== output.namespace) {
        return { action: "replace" } as const;
      }
      // 3. No record of what it holds (its state was lost, or it was made from
      // a provisional source): copy it again, or ask for a version.
      if (output.uploadMetadata === undefined) return { action: "update" } as const;
      // 4. It holds the build it has, whatever its source did.
      if (props.version === undefined) return { action: "noop" } as const;
      // 5. A version from a source this plan changes.
      if (!isResolved(props.version)) {
        return yield* new PromotionSourceChanging({ scriptName: output.workerName });
      }
      // 6. It holds that version.
      if (props.version === output.templateVersion) return { action: "noop" } as const;
      // 7. A version, while this plan changes the source.
      if (source === undefined) {
        return yield* new PromotionSourceChanging({ scriptName: output.workerName });
      }
      // 8. A version the source doesn't hold.
      const sourceVersion = yield* templateVersionOf(source.hash);
      if (sourceVersion !== props.version) {
        return yield* new PromotionVersionUnavailable({
          scriptName: output.workerName,
          version: props.version,
          sourceVersion,
        });
      }
      // 9. The source's build.
      return { action: "update" } as const;
    }),
    read: Effect.fn(function* ({ id, olds, output }) {
      const { accountId } = yield* yield* CloudflareEnvironment;
      // A lost record finds the script in its source's namespace. An
      // interrupted create can persist its source unresolved: nowhere to look.
      const source = olds?.from as Partial<SourceAttributes> | undefined;
      const namespace = output?.namespace ?? source?.namespace;
      if (namespace === undefined) return undefined;
      const name = output?.workerName ?? (yield* createWorkerName(id, olds?.name));
      const script = yield* findScript(output?.accountId ?? accountId, namespace, name);
      if (script === undefined) return undefined;
      const attrs = {
        workerName: name,
        namespace,
        accountId: output?.accountId ?? accountId,
        // Not observable: Cloudflare's reads drop service-binding props and
        // Durable Object declarations.
        uploadMetadata: output?.uploadMetadata,
        // Observed: code changed outside Alchemy changes it.
        etag: script.etag ?? undefined,
        uploadedEtag: output?.uploadedEtag,
        hash: output?.hash,
        templateVersion: versionOf(script.tags) ?? "",
        from: output?.from ?? source?.workerName ?? "",
      } satisfies PromotedScriptAttributes;
      const tags = script.tags ?? [];
      return (yield* ownershipTags(id)).every((tag) => tags.includes(tag)) ? attrs : Unowned(attrs);
    }),
    reconcile: Effect.fn(function* ({ id, news, output }) {
      const { accountId } = yield* yield* CloudflareEnvironment;
      const from = news.from as SourceAttributes;
      const name = output?.workerName ?? (yield* createWorkerName(id, news.name));
      const { namespace, uploadMetadata: sourceShape, etag: sourceEtag } = from;
      // A provisional source: a Template whose Worker, in a dependency
      // cycle's first deploy, hasn't uploaded yet, or a promoted template made
      // from one. The deploy reconciles this template again once its source's
      // record is complete (the engine's convergence pass); until then it
      // keeps what it holds, or, new, records nothing uploaded.
      if (sourceShape === undefined || sourceEtag === undefined) {
        return (
          output ??
          ({
            workerName: name,
            namespace,
            accountId,
            uploadMetadata: undefined,
            etag: undefined,
            uploadedEtag: undefined,
            hash: {
              assets: from.hash?.assets,
              bundle: from.hash?.bundle,
              metadata: from.hash?.metadata,
            },
            templateVersion: yield* templateVersionOf(from.hash),
            from: from.workerName,
          } satisfies PromotedScriptAttributes)
        );
      }

      // Observe: the build the script holds, by its version tag and its code.
      const script = yield* findScript(accountId, namespace, name);
      const held = versionOf(script?.tags);
      const sourceVersion = yield* templateVersionOf(from.hash);
      // Omitted, it holds the build it has: the one its tag names, or, with
      // the tag gone, the one its record names. A record with nothing
      // uploaded and no script holds no build: its version is its provisional
      // source's, so, like a new template, it takes its source's build. A lost
      // record is read back from its script, whose tag still decides.
      const recorded =
        script === undefined && output?.uploadMetadata === undefined
          ? undefined
          : output?.templateVersion;
      const version = news.version ?? held ?? recorded ?? sourceVersion;
      // It holds that version, with the code its deploy uploaded: nothing to
      // upload. A repair hands reconcile the observed attributes, so the
      // code is compared with the uploaded record, not the observed etag.
      if (
        held === version &&
        output?.templateVersion === version &&
        output.uploadMetadata !== undefined &&
        script?.etag !== undefined &&
        script.etag === output.uploadedEtag
      ) {
        return output;
      }
      if (sourceVersion !== version) {
        return yield* new PromotionVersionUnavailable({
          scriptName: name,
          version,
          sourceVersion,
        });
      }
      const code = yield* sourceCode(accountId, {
        workerName: from.workerName,
        namespace,
        etag: sourceEtag,
      });

      // The source's shape under this template's identity, with the classes
      // its own uploads dropped.
      const shape = copyShape(sourceShape, from.workerName, name);
      const exports = recordedExports(sourceShape.exports, output?.uploadMetadata?.exports);
      const uploadMetadata: WorkerUploadMetadata = {
        ...shape,
        mainModule: code.mainModule,
        exports: Object.keys(exports).length > 0 ? exports : undefined,
      };
      const uploaded = yield* wfp.putDispatchNamespaceScript({
        accountId,
        dispatchNamespace: namespace,
        scriptName: name,
        metadata: {
          ...uploadMetadata,
          tags: [
            ...(yield* ownershipTags(id)),
            versionTag(version),
            yield* promotedFromTag(namespace, from.workerName),
          ],
        },
        files: toFiles(code),
      });

      return {
        workerName: name,
        namespace,
        accountId,
        uploadMetadata,
        etag: uploaded.etag ?? undefined,
        uploadedEtag: uploaded.etag ?? undefined,
        hash: {
          assets: from.hash?.assets,
          bundle: from.hash?.bundle,
          metadata: from.hash?.metadata,
        },
        templateVersion: version,
        from: from.workerName,
      } satisfies PromotedScriptAttributes;
    }),
    delete: Effect.fn(function* ({ output }) {
      // Copies keep running, as they do when a template Worker is destroyed.
      yield* wfp
        .deleteDispatchNamespaceScript({
          accountId: output.accountId,
          dispatchNamespace: output.namespace,
          scriptName: output.workerName,
          force: true,
        })
        .pipe(
          Effect.catchTag(
            ["DispatchNamespaceScriptNotFound", "DispatchNamespaceNotFound"],
            () => Effect.void,
          ),
        );
    }),
  });
