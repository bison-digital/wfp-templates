import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import type { Worker, WorkerUploadMetadata } from "@alchemy.run/cloudflare/Workers/Worker";
import { isResolved } from "alchemy/Diff";
import type { InputProps } from "alchemy/Input";
import * as Provider from "alchemy/Provider";
import { Resource, type ResourceClass } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { droppedClasses, recordedExports } from "./internal/classes.ts";
import { hostedBy, lineageHolds, listClasses } from "./internal/lineage.ts";
import { copiesOf, listNamespaceNames, promotedFrom } from "./internal/templateTag.ts";
import { templateVersionOf } from "./internal/templateVersion.ts";
import type { Providers } from "./providers.ts";

const TypeId = "WfpTemplates.Template" as const;
type TypeId = typeof TypeId;

export interface TemplateProps<From extends Worker = any> {
  /**
   * The Worker copies are made from: a `Cloudflare.Worker` with `namespace`
   * set, which the stack deploys like any user Worker. A Worker outside a
   * dispatch namespace fails {@link TemplateNotInNamespace}.
   */
  from: From;
}

export interface TemplateAttributes {
  /** The Worker's script name. */
  workerName: string;
  /** The dispatch namespace the Worker lives in. */
  namespace: string;
  /** The Cloudflare account the Worker belongs to. */
  accountId: string;
  /** The Worker's hashes of the build it last uploaded. */
  hash: {
    assets: string | undefined;
    bundle: string | undefined;
    metadata: string | undefined;
  };
  /**
   * Cloudflare's hash of the Worker's code, from its last upload. `undefined`
   * only in a provisional record (see `uploadMetadata`).
   */
  etag: string | undefined;
  /**
   * The shape copies are uploaded with: the Worker's last upload, with the
   * `exports` of every Durable Object class its deploys dropped or renamed,
   * as tombstones. A copy that hosts such a class follows the drop or rename
   * when it's updated, and one that doesn't is unchanged.
   *
   * `undefined` only in a provisional record: the first deploy of a Worker in
   * a dependency cycle (it binds a Worker that binds this template) records
   * the template before the Worker uploads, and the same deploy records it
   * again once the Worker has. Nothing is copied from a provisional record.
   */
  uploadMetadata: WorkerUploadMetadata | undefined;
  /** A hash of the Worker's code and shape: the version copies record. */
  templateVersion: string;
}

/**
 * The record of a Worker that copies are made from. It owns no cloud object:
 * it reads its Worker's last upload, and keeps what a single upload forgets.
 */
export interface Template<From extends Worker = any> extends Resource<
  TypeId,
  TemplateProps<From>,
  TemplateAttributes,
  never,
  Providers
> {}

/** The `Template` constructor, typed by the Worker it records. */
export type TemplateClass = {
  <From extends Worker>(
    id: string,
    props: TemplateProps<From>,
  ): Effect.Effect<Template<From>, never, Providers>;
  <From extends Worker, PropsReq = never>(
    id: string,
    props: Effect.Effect<TemplateProps<From>, never, PropsReq>,
  ): Effect.Effect<Template<From>, never, Providers | PropsReq>;
} & ResourceClass<Template>;

/**
 * A template's Worker is outside a dispatch namespace. Copies live in a
 * dispatch namespace and are made from a template's deployed content there:
 * give the Worker `namespace`.
 */
export class TemplateNotInNamespace extends Data.TaggedError("TemplateNotInNamespace")<{
  scriptName: string;
}> {
  override get message() {
    return `Template Worker "${this.scriptName}" is outside a dispatch namespace. Give it \`namespace\`: copies are made from a template's content in its dispatch namespace.`;
  }
}

/**
 * A template's Worker hosts a Durable Object class under a name an earlier
 * deploy dropped (deleted it, or renamed it away), while the template's
 * lineage still holds the name: it has copies, or a template promoted from
 * it, recursively, has copies or hosts the class. Those follow its drops only
 * when each is updated, so they would come apart (measured): one that
 * followed the drop starts the class empty, or takes a rename into it, while
 * one that didn't keeps its old objects, or refuses the rename.
 *
 * The Worker has deployed by then, as a script of its own; the template keeps
 * the record of its previous deploy, so nothing is copied or promoted from
 * the new build. Copies and promotions of it answer `TemplateChanged`, since
 * the Worker's code isn't the recorded code, until the Worker is deployed
 * without the class again. Give the class a new name. A template whose
 * lineage holds nothing brings the class back, empty, as Cloudflare allows.
 */
export class DurableObjectClassReused extends Data.TaggedError("DurableObjectClassReused")<{
  scriptName: string;
  classNames: string[];
}> {
  override get message() {
    const many = this.classNames.length > 1;
    return (
      `Durable Object ${many ? "classes" : "class"} ${this.classNames.map((className) => `'${className}'`).join(", ")} on template Worker '${this.scriptName}' ${many ? "were" : "was"} dropped by an earlier deploy, and the template's copies and promoted templates follow its drops when each is updated: ` +
      "one that followed it would start the class empty, or take the rename into it, while one that didn't would keep its old objects, or refuse the rename. " +
      "The template keeps its previous record, so nothing is copied from this build. Give the class a new name."
    );
  }
}

/**
 * A template's copies, or the templates promoted from it, host Durable
 * Object classes its record neither hosts nor drops: the record lost their
 * tombstones (lost state), or a script changed outside Alchemy. Updating a
 * copy from the record would delete the class's objects, so the deploy
 * fails. `classes` names each class, sorted, with the scripts that host it.
 * Restore the template's state, or move or delete those scripts.
 */
export class TemplateHistoryMissing extends Data.TaggedError("TemplateHistoryMissing")<{
  template: string;
  classes: { className: string; scripts: string[] }[];
}> {
  override get message() {
    return (
      `Template '${this.template}' has no record of Durable Object ${this.classes.length > 1 ? "classes" : "class"} ` +
      this.classes
        .map(({ className, scripts }) => `'${className}' (hosted by ${scripts.join(", ")})`)
        .join(", ") +
      ": its record neither hosts nor drops them, so updating those scripts from it would delete their objects. " +
      "Its state was lost, or a script changed outside Alchemy: restore the template's state, or move or delete those scripts."
    );
  }
}

export { TemplateChanged } from "./errors.ts";

/**
 * Record a dispatch-namespace Worker as a template that copies are made
 * from, by `ManageScripts` or a `PromotedScript`. The template keeps the
 * Worker's last upload, and every Durable Object class the Worker's deploys
 * dropped or renamed, so a copy made from an older build follows each drop
 * and rename when it's updated.
 *
 * It refuses a class name the Worker's deploys dropped while anything made
 * from the template could still carry it ({@link DurableObjectClassReused}),
 * and a record that lacks a class its copies or promoted templates host
 * ({@link TemplateHistoryMissing}).
 *
 * @example
 * ```typescript
 * const canary = yield* WfpTemplates.Template("TenantCanary", {
 *   from: yield* Cloudflare.Worker("TenantCanaryWorker", {
 *     namespace,
 *     main: "./src/tenant.ts",
 *   }),
 * });
 * ```
 */
export const Template = Resource<Template>(TypeId) as TemplateClass;

/** What a template reads from its Worker's attributes. */
interface WorkerAttributes {
  workerName: string;
  namespace: string | undefined;
  uploadMetadata: WorkerUploadMetadata | undefined;
  etag: string | undefined;
  hash: { assets?: string; bundle?: string; metadata?: string } | undefined;
}

/**
 * The Worker's attributes, when the plan knows them. A Worker the plan
 * creates or replaces is unresolved, and one it updates shows only its stable
 * attributes: either way, not the build it will upload.
 */
const knownWorker = (from: unknown): WorkerAttributes | undefined =>
  isResolved(from) && (from as Partial<WorkerAttributes> | undefined)?.hash !== undefined
    ? (from as WorkerAttributes)
    : undefined;

/** The Durable Object classes `exports` hosts live. */
const liveClasses = (exports: WorkerUploadMetadata["exports"]) =>
  Object.entries(exports ?? {}).flatMap(([className, entry]) =>
    entry?.type === "durable-object" && entry.state === undefined ? [className] : [],
  );

/** The record a Worker's upload makes, given the template's previous record. */
const recordOf = (
  upload: WorkerUploadMetadata,
  previous: WorkerUploadMetadata["exports"],
): WorkerUploadMetadata => {
  const exports = recordedExports(upload.exports, previous);
  return { ...upload, exports: Object.keys(exports).length > 0 ? exports : undefined };
};

/** JSON with object keys sorted, so two equal shapes compare equal whatever their key order. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );

export const TemplateProvider = () =>
  Provider.succeed(Template, {
    stables: ["workerName", "namespace", "accountId"],
    diff: Effect.fn(function* ({ news, output }) {
      // Nothing recorded: the engine creates it.
      if (output === undefined) return undefined;
      // Its identity is its Worker's: another script is another template.
      // Each prop is resolved or not on its own.
      const props = news as InputProps<TemplateProps>;
      const from = props.from as Partial<WorkerAttributes> | undefined;
      const fromName = from?.workerName;
      const fromNamespace = from?.namespace;
      if (fromName !== undefined && isResolved(fromName) && fromName !== output.workerName) {
        return { action: "replace" } as const;
      }
      if (
        fromNamespace !== undefined &&
        isResolved(fromNamespace) &&
        fromNamespace !== output.namespace
      ) {
        return { action: "replace" } as const;
      }
      // A Worker this plan uploads: the record follows it.
      const worker = knownWorker(props.from);
      if (worker === undefined) return { action: "update" } as const;
      if (worker.namespace === undefined) {
        return yield* new TemplateNotInNamespace({ scriptName: worker.workerName });
      }
      if (
        worker.uploadMetadata === undefined ||
        worker.etag === undefined ||
        output.uploadMetadata === undefined ||
        output.etag === undefined
      ) {
        return { action: "update" } as const;
      }
      // The Worker's build and shape, against the ones recorded.
      const unchanged =
        worker.etag === output.etag &&
        worker.hash?.assets === output.hash.assets &&
        worker.hash?.bundle === output.hash.bundle &&
        worker.hash?.metadata === output.hash.metadata &&
        canonical(recordOf(worker.uploadMetadata, output.uploadMetadata.exports)) ===
          canonical(output.uploadMetadata);
      return { action: unchanged ? "noop" : "update" } as const;
    }),
    // It owns no cloud object: the record is its state.
    read: ({ output }) => Effect.succeed(output),
    reconcile: Effect.fn(function* ({ news, output }) {
      const from = (news as TemplateProps).from as unknown as WorkerAttributes;
      const name = from.workerName;
      const namespace = from.namespace;
      if (namespace === undefined) {
        return yield* new TemplateNotInNamespace({ scriptName: name });
      }
      const { accountId } = yield* yield* CloudflareEnvironment;
      const hash = {
        assets: from.hash?.assets,
        bundle: from.hash?.bundle,
        metadata: from.hash?.metadata,
      };
      // A Worker in a dependency cycle meets this template as a stub that
      // hasn't uploaded. The deploy reconciles the template again once the
      // Worker has (the engine's convergence pass). Until then the template
      // keeps the record it has, with its history, or, new, records a
      // provisional one: nothing to check or copy yet.
      if (from.uploadMetadata === undefined || from.etag === undefined) {
        if (output !== undefined) return output;
        return {
          workerName: name,
          namespace,
          accountId,
          hash,
          etag: undefined,
          uploadMetadata: undefined,
          templateVersion: yield* templateVersionOf(hash),
        } satisfies TemplateAttributes;
      }

      // 1. The record: this upload, with every class the Worker's deploys dropped.
      const previous = output?.uploadMetadata?.exports;
      const uploadMetadata = recordOf(from.uploadMetadata, previous);
      const recorded = uploadMetadata.exports ?? {};

      // 2. A class the record dropped, hosted again while the lineage holds it.
      const dropped = droppedClasses(previous);
      const reused = liveClasses(from.uploadMetadata.exports)
        .filter((className) => dropped.has(className))
        .sort((a, b) => a.localeCompare(b));
      if (reused.length > 0 && (yield* lineageHolds(accountId, namespace, name, reused))) {
        return yield* new DurableObjectClassReused({ scriptName: name, classNames: reused });
      }

      // 3. Every class the template's copies and promoted templates host is in
      // the record, live or dropped. After a first deploy this only finds lost
      // state or changes made outside Alchemy.
      const listing = yield* listClasses(accountId);
      const copies = yield* copiesOf(accountId, yield* listNamespaceNames(accountId), {
        namespace,
        name,
      });
      const promoted = (yield* promotedFrom(accountId, { namespace, name })).map((script) => ({
        namespace,
        name: script,
      }));
      const missing = new Map<string, string[]>();
      for (const script of [...copies, ...promoted]) {
        for (const className of hostedBy(listing, script.namespace, script.name)) {
          if (recorded[className]?.type === "durable-object") continue;
          missing.set(className, [...(missing.get(className) ?? []), script.name]);
        }
      }
      if (missing.size > 0) {
        return yield* new TemplateHistoryMissing({
          template: name,
          classes: [...missing]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([className, scripts]) => ({ className, scripts: scripts.sort() })),
        });
      }

      // 4. The attributes.
      return {
        workerName: name,
        namespace,
        accountId,
        hash,
        etag: from.etag,
        uploadMetadata,
        templateVersion: yield* templateVersionOf(hash),
      } satisfies TemplateAttributes;
    }),
    // It owns no cloud object: the Worker and the copies outlive it.
    delete: () => Effect.void,
  });
