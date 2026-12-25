import type { Namespace as ArtifactsNamespace } from "@alchemy.run/cloudflare/Artifacts/Namespace";
import type { Database } from "@alchemy.run/cloudflare/D1/Database";
import type { Namespace } from "@alchemy.run/cloudflare/KV/Namespace";
import type { Bucket } from "@alchemy.run/cloudflare/R2/Bucket";
import type { Secret } from "@alchemy.run/cloudflare/SecretsStore/Secret";
import type { Index } from "@alchemy.run/cloudflare/Vectorize/VectorizeIndex";
import type { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import type { WorkerEntrypointBinding } from "@alchemy.run/cloudflare/Workers/WorkerEntrypoint";
import type { DispatchNamespace } from "@alchemy.run/cloudflare/WorkersForPlatforms/DispatchNamespace";
import type { WriteScriptsClient } from "@alchemy.run/cloudflare/WorkersForPlatforms/WriteScripts";
import * as Binding from "alchemy/Binding";
import type { Output } from "alchemy/Output";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import type { TemplateChanged } from "./errors.ts";
import type { PromotedScript } from "./PromotedScript.ts";
import type { Template } from "./Template.ts";

/** A user Worker the binding created in the namespace from one of its templates. */
export interface ManagedScript {
  /** The script's name in the dispatch namespace, which a dispatcher routes by. */
  name: string;
  /** The key in {@link ManageScriptsOptions.templates} of the template the script is a copy of. */
  template: string;
  /**
   * The version of its template the script was last created or updated
   * from: a hash of the template's code and shape. A script whose version
   * differs from its template's {@link ManageScriptsClient.templateVersion}
   * was made from another build.
   */
  templateVersion: string;
  /** The tags the platform gave the script. */
  tags: string[];
  /** When the script was created. */
  createdOn: string;
  /** When the script was last uploaded or changed. */
  modifiedOn: string;
}

/**
 * The value a script gives one of its template's bindings in place of the
 * template's, in the fields Cloudflare's upload uses for that binding's type:
 * a service binding's `props`, an R2 bucket, a Vectorize index, a D1
 * database, a KV namespace, an Artifacts namespace, or a plain-text var's
 * `text`. Any other binding (Durable Objects, secrets and the rest) takes
 * none: a script's Durable Objects are its own already.
 */
export type ScriptBindingValue<V> =
  V extends Effect.Effect<infer A, any, any>
    ? ScriptBindingValue<A>
    : V extends Output<infer A, any>
      ? ScriptBindingValue<A>
      : V extends Bucket
        ? { bucketName: string; jurisdiction?: Bucket.Jurisdiction }
        : V extends Index
          ? { indexName: string }
          : V extends Database
            ? { id: string }
            : V extends Namespace
              ? { namespaceId: string }
              : V extends ArtifactsNamespace
                ? { namespace: string }
                : V extends string
                  ? { text: string }
                  : V extends WorkerEntrypointBinding<any> | Worker
                    ? { props: Record<string, unknown> }
                    : never;

/**
 * A template a `ManageScripts` client copies: a {@link Template}, recording a
 * dispatch-namespace Worker, or a {@link PromotedScript}, which holds a build
 * of another template.
 */
export type ScriptTemplate = Template | PromotedScript;

/**
 * A template's declared `env`: its Worker's. A promoted template's is its
 * source's current `env`, not the `env` of the build it holds, which the
 * types can't see: a binding the held build lacks is refused at runtime, by
 * `create` and `update`.
 */
type TemplateEnv<T> = 0 extends 1 & T
  ? any
  : T extends Template<infer From>
    ? From extends Worker<infer Bindings>
      ? Bindings
      : never
    : T extends PromotedScript<infer Source>
      ? TemplateEnv<Source>
      : never;

/**
 * A script's own values for its template's bindings, keyed by binding name.
 * Only a binding the template declares, of a kind that takes a value, has a
 * key, and each takes the value of its kind ({@link ScriptBindingValue}).
 */
export type ScriptBindings<Template extends ScriptTemplate = ScriptTemplate> = {
  [
    K in keyof TemplateEnv<Template> as [ScriptBindingValue<TemplateEnv<Template>[K]>] extends [
      never,
    ]
      ? never
      : K
  ]?: ScriptBindingValue<TemplateEnv<Template>[K]>;
};

/** The keys of a client's {@link ManageScriptsOptions.templates}. */
type TemplateKey<Templates> = keyof Templates & string;

/** `true` when `K` is a union of more than one key. */
type IsUnion<K, All = K> = K extends unknown ? ([All] extends [K] ? false : true) : never;

/** Whether a client binds more than one template, so `create` must name one. */
type ManyTemplates<Templates> = [IsUnion<TemplateKey<Templates>>] extends [true] ? true : false;

/** Options for {@link ManageScriptsClient.create}. */
export interface CreateScriptOptions<
  Template extends ScriptTemplate = ScriptTemplate,
  Key extends string = string,
> {
  /**
   * The key in {@link ManageScriptsOptions.templates} of the template to
   * copy. Required when the client binds more than one template; with one,
   * it is that one.
   */
  template?: Key;
  /**
   * Tags to find the script by with `list({ tag })`. At most eight: Cloudflare
   * allows ten per script and the binding keeps two of its own. A tag can't
   * be empty, start with `alchemy:` or `wfp-templates:`, or contain `,` or `&`.
   */
  tags?: string[];
  /** Secrets to bind into the script's `env` as `secret_text`. */
  secrets?: Record<string, Redacted.Redacted<string>>;
  /**
   * The script's own values for its template's bindings, keyed by binding
   * name: a bucket, index, database, KV namespace or Artifacts namespace of
   * its own, a plain-text var, or the props a service binding carries, so the
   * script can identify itself to the Worker it calls. A binding without one
   * is the template's, shared with every script that has none.
   */
  bindings?: ScriptBindings<Template>;
}

/** Options for {@link ManageScriptsClient.update}. */
export interface UpdateScriptOptions<
  Template extends ScriptTemplate = ScriptTemplate,
  Key extends string = string,
> {
  /**
   * The key in {@link ManageScriptsOptions.templates} of the template to
   * update the script from. Omitted, or the script's own, the script stays on
   * its template. Another moves the script to it: the script gets that
   * template's code, shape and tags, keeps its data, secrets and own tags,
   * and is a copy of it from then on. A move across a Durable Object class
   * change fails with {@link MoveCrossesClassChange} before anything is
   * uploaded.
   */
  template?: Key;
  /**
   * Secrets to set or replace with the upload, so the script gets them and its
   * code as one version. Every other secret of the script stays; remove one
   * with `deleteSecret`.
   */
  secrets?: Record<string, Redacted.Redacted<string>>;
  /**
   * New values for the script's bindings, as in `create`. A bucket, index,
   * database, KV namespace, Artifacts namespace or var the script was given
   * its own value for keeps it unless given another, while the template still
   * declares that binding; a value given as `undefined` returns the binding to
   * the template's. Service-binding `props` are given again: Cloudflare doesn't
   * return them, so without them the script gets the template's.
   */
  bindings?: ScriptBindings<Template>;
}

/**
 * `create`'s options for a client over `Templates`: one shape per template,
 * its `bindings` typed by that template's `env`. `template` is required when
 * the client binds more than one.
 */
type CreateOptionsOf<Templates extends Record<string, ScriptTemplate>> = {
  [K in TemplateKey<Templates>]: ManyTemplates<Templates> extends true
    ? CreateScriptOptions<Templates[K], K> & { template: K }
    : CreateScriptOptions<Templates[K], K>;
}[TemplateKey<Templates>];

/**
 * `update`'s options for a client over `Templates`: naming a template types
 * `bindings` by its `env`; without one, by the union of the templates'.
 */
type UpdateOptionsOf<Templates extends Record<string, ScriptTemplate>> =
  | {
      [K in TemplateKey<Templates>]: UpdateScriptOptions<Templates[K], K> & { template: K };
    }[TemplateKey<Templates>]
  | (UpdateScriptOptions<Templates[TemplateKey<Templates>], never> & { template?: undefined });

/** Options for {@link ManageScriptsClient.list}. */
export interface ListScriptsOptions<Key extends string = string> {
  /** Only the copies of this template. */
  template?: Key;
  /** Only the scripts with this tag. */
  tag?: string;
  /**
   * Only the scripts not on this template version: the copies a rollout of
   * a template at that version would update.
   */
  notOnVersion?: string;
}

/**
 * The typed errors of the `WriteScripts` operations the client calls. A
 * dispatch-namespace upload can fail on a binding the template declares
 * (a missing KV namespace, R2 bucket, D1 database or secret store). With
 * {@link ManageScriptsOptions.token}, reading the token can fail with
 * `SecretError`.
 */
export type ManageScriptsError = {
  [K in keyof WriteScriptsClient]: Effect.Error<ReturnType<WriteScriptsClient[K]>>;
}[keyof WriteScriptsClient];

/**
 * `create` was called with a name the namespace already holds, or one that a
 * script in another dispatch namespace of the account holds with one of the
 * template's Durable Object classes: Cloudflare names a Durable Object
 * namespace after its script and class, across the account.
 */
export class ScriptAlreadyExists extends Data.TaggedError("ScriptAlreadyExists")<{
  scriptName: string;
  message: string;
}> {}

/**
 * A name `create` refuses: empty, `.` or `..`, or containing `%`, `?`, `/` or
 * a control character. Cloudflare decodes a script's path twice, so `%41`
 * reaches the script `A`, `a?b` reaches `a`, and a script named `a/b` can be
 * uploaded but has no secrets or tags route; a URL resolves `.` and `..`
 * away. Every other method treats such a name as one the binding never
 * created, without a call.
 */
export class InvalidScriptName extends Data.TaggedError("InvalidScriptName")<{
  scriptName: string;
  message: string;
}> {}

/**
 * `update` can't read back the values a script was given for its own bindings:
 * its record of them is unreadable, or a binding it recorded, which the
 * template still declares, is gone from its settings. `update` refuses rather
 * than give the script the template's bucket, index or database. Give the
 * script's values again in `bindings`, or `delete` and `create` it.
 */
export class ScriptBindingsUnreadable extends Data.TaggedError("ScriptBindingsUnreadable")<{
  scriptName: string;
  message: string;
}> {}

/** The namespace holds no script of that name that this binding created. */
export class ScriptNotFound extends Data.TaggedError("ScriptNotFound")<{
  scriptName: string;
  message: string;
}> {}

/**
 * `update` was asked to move a copy to another template, and the two
 * templates' Durable Object classes differ by a class change the copy can't
 * cross: `classNames`, sorted, are classes `from` hosts that `to` neither
 * hosts nor renamed to a class it hosts, whose data the move would delete
 * (inferred: Cloudflare accepted such an upload, and the data's loss wasn't
 * observed), and classes `to` hosts that `from` deleted or renamed, which the
 * copy already dropped. `from` and `to` are template keys. Nothing is uploaded.
 * Move the copy once the templates agree on those classes, or keep it on its
 * template.
 *
 * The check compares the two templates' records, not the copy. A copy that
 * lags its template, still hosting a class the template has since renamed,
 * passes it, and the upload is refused by Cloudflare instead
 * (`DurableObjectExportsOrphaned`, a `ManageScriptsError`): the copy's data
 * stays. Update the copy on its own template first, then move it.
 */
export class MoveCrossesClassChange extends Data.TaggedError("MoveCrossesClassChange")<{
  scriptName: string;
  from: string;
  to: string;
  classNames: string[];
  message: string;
}> {}

/** Tags a script can't carry. See {@link CreateScriptOptions.tags}. */
export class InvalidTags extends Data.TaggedError("InvalidTags")<{
  tags: string[];
  message: string;
}> {}

/**
 * A `ManageScripts` client over the templates in
 * {@link ManageScriptsOptions.templates}, each named by its key.
 */
export interface ManageScriptsClient<
  Templates extends Record<string, ScriptTemplate> = Record<string, ScriptTemplate>,
> {
  /**
   * The version `create` and `update` give a copy of `template`: a hash of
   * the template's code and shape as this Worker's deploy recorded them, the
   * value {@link ManagedScript.templateVersion} carries. A rollout updates
   * the copies whose version differs from it, and nothing between deploys.
   * For a few seconds after a deploy, a request can still reach this Worker's
   * previous version, which answers the previous version: roll out again
   * once the deploy settles. A key `templates` doesn't hold is a defect.
   */
  templateVersion(template: TemplateKey<Templates>): Effect.Effect<string, never, RuntimeContext>;
  /**
   * The plain-text vars of `template` as this Worker's deploy recorded them,
   * by binding name, apart from `ALCHEMY_WORKER_NAME`, which each copy has
   * its own of. A key `templates` doesn't hold is a defect. Before the
   * deploy that records the template completes, it fails with
   * {@link TemplateChanged}.
   */
  templateVars(
    template: TemplateKey<Templates>,
  ): Effect.Effect<Record<string, string>, TemplateChanged, RuntimeContext>;
  /**
   * Create a script from a template: the one `options.template` names, which
   * a client over more than one template requires. Cloudflare's upload replaces an
   * existing script, so `create` checks first and fails with
   * {@link ScriptAlreadyExists}. Two concurrent `create`s of one name can both
   * pass that check, and the second upload wins. When the template declares
   * Durable Objects, a name is taken across the account's dispatch
   * namespaces, not only this one: `create` fails with
   * {@link ScriptAlreadyExists} if a script of that name elsewhere declares one
   * of its classes.
   *
   * `create` returns before the script's Durable Objects answer: the script
   * serves requests at once, but for up to about 25 seconds a call on one of
   * its objects can throw `internal error; reference = …`, through `env` or
   * `exports` alike, and Cloudflare's API shows nothing that predicts when it
   * will answer (measured). Before a first call that isn't safe to repeat,
   * poll a call into the script that has no side effects until it answers.
   */
  create(
    name: string,
    ...options: ManyTemplates<Templates> extends true
      ? [options: CreateOptionsOf<Templates>]
      : [options?: CreateOptionsOf<Templates>]
  ): Effect.Effect<
    ManagedScript,
    ScriptAlreadyExists | InvalidScriptName | InvalidTags | TemplateChanged | ManageScriptsError,
    RuntimeContext
  >;
  /**
   * Upload its template's code and shape to a script, with any secrets given
   * to set ({@link UpdateScriptOptions.secrets}). Its other secrets and its
   * tags stay; its Durable Objects keep their data. For a few seconds after a
   * deploy that changed the template, a request can still reach this Worker's
   * previous version. An isolate of it that already copied the template
   * uploads the previous template whole, code and shape; one that hasn't
   * downloads the new code and, if the code changed, fails with
   * {@link TemplateChanged} rather than pair it with the previous shape. The
   * returned `templateVersion` says which template the script got; retry a
   * refusal, or a script still on the previous version, in a new request.
   *
   * Kept: the values the script was given for its storage and plain-text
   * bindings ({@link UpdateScriptOptions.bindings}), while the template still
   * declares them; a value that can't be read back fails with
   * {@link ScriptBindingsUnreadable}, never falls back to the template's;
   * give those values again in `bindings` and the update goes ahead. For a
   * moment after `create`, reading them back can fail with
   * `WorkerHasNoVersions` (measured): retry it. Not kept: service-binding props, unless given again, and
   * anything changed on the script outside this binding (a binding, a
   * setting, a dashboard edit), since the upload gives the script the
   * template's shape. A Durable Object class the template has dropped is
   * deleted on the script, with its data, and one it has renamed keeps its
   * data under the new name. If the template's deploy that dropped or renamed
   * the class failed after uploading, the template keeps no record of it, and
   * a script still hosting the class fails `DurableObjectExportsOrphaned`:
   * deploy the template with the class back, then without it again. A class
   * name the template has dropped stays dropped while it has copies or a
   * promoted template holds it: copies follow a drop only when each is
   * updated, so a template deploy that hosts the name again, or renames a
   * class into it, fails with `DurableObjectClassReused`, and the template
   * keeps its previous record. It writes back the tags it read, so a
   * {@link setTags} on the same script while it runs can be undone.
   *
   * With `template` naming another of the client's templates, it moves the
   * script to that template in the same calls, refusing first with
   * {@link MoveCrossesClassChange} a move whose templates differ by a class
   * change: one the source hosts and the target dropped, or one the source
   * dropped and the target hosts.
   */
  update(
    name: string,
    options?: UpdateOptionsOf<Templates>,
  ): Effect.Effect<
    ManagedScript,
    | ScriptNotFound
    | TemplateChanged
    | ScriptBindingsUnreadable
    | MoveCrossesClassChange
    | ManageScriptsError,
    RuntimeContext
  >;
  /**
   * Look up a script by name; `undefined` when it isn't a copy of one of the
   * client's templates.
   */
  get(name: string): Effect.Effect<ManagedScript | undefined, ManageScriptsError, RuntimeContext>;
  /**
   * List the copies of the client's templates, or of `template` only, with
   * `tag`, and not on `notOnVersion`, when given. One Cloudflare call per
   * template listed.
   */
  list(
    options?: ListScriptsOptions<TemplateKey<Templates>>,
  ): Effect.Effect<ManagedScript[], ManageScriptsError, RuntimeContext>;
  /**
   * Delete a script and its Durable Objects' data. Deleting a missing script
   * succeeds. A dispatch to a just-deleted script fails with
   * `Network connection lost.` or `this worker has been deleted via a
   * force-delete` (both measured), not `Worker not found.`, for some minutes.
   */
  delete(name: string): Effect.Effect<void, ManageScriptsError, RuntimeContext>;
  /** Set a secret in the script's `env`. */
  putSecret(
    name: string,
    key: string,
    value: Redacted.Redacted<string>,
  ): Effect.Effect<void, ScriptNotFound | ManageScriptsError, RuntimeContext>;
  /** Remove a secret from the script's `env`. A missing script or secret succeeds. */
  deleteSecret(name: string, key: string): Effect.Effect<void, ManageScriptsError, RuntimeContext>;
  /**
   * Replace the script's tags. It writes back the binding's own tags as it
   * read them, so an {@link update} of the same script that runs at the same
   * time can lose its new version tag: the script then looks behind the
   * template, and the next rollout updates it again.
   */
  setTags(
    name: string,
    tags: string[],
  ): Effect.Effect<void, ScriptNotFound | InvalidTags | ManageScriptsError, RuntimeContext>;
}

/** Options for {@link ManageScripts}. */
export interface ManageScriptsOptions<
  Templates extends Record<string, ScriptTemplate> = Record<string, ScriptTemplate>,
> {
  /**
   * The templates scripts are copies of, by a key the client's methods name
   * them by: each a {@link Template}, recording a Worker with `namespace` set
   * that the stack deploys like any user Worker, or a {@link PromotedScript}
   * holding a build of one. Two keys can't name one template, and a client
   * binds at least one. A template can live in the namespace its copies go to
   * or in another. Copies carry a tag made from their template's namespace and
   * name, so renaming a template or moving it to another namespace leaves
   * its copies behind: `list` no longer finds them, and `update` and
   * `delete` answer as for a missing script. Delete the copies first, or keep
   * the template's name. The keys are the client's own: a client whose keys
   * change still finds a template's copies by its name. A copy of a template
   * the client doesn't bind is a script it didn't create: `update`, `delete`
   * and the rest answer for it as for a missing script, while a dispatcher
   * still routes to it by name. A template can't carry static assets: Cloudflare keeps a
   * script's assets per script, so each copy's upload would need the files
   * themselves, and the binding has only the template's code. `create` and
   * `update` refuse a template whose deploy uploaded asset files; an
   * `assets` config that only routes uploads none, and is fine.
   */
  templates: Templates;
  /**
   * A Secrets Store secret holding an API token granted `Workers Scripts
   * Write` on the account, for the Worker to call the Cloudflare API with.
   * Bind one made outside the stack with `Cloudflare.SecretsStore.Secret.lookup`:
   * its value never leaves Cloudflare, and the deploy creates no token.
   *
   * Without it, the deploy creates an account API token for the Worker. That
   * needs a deploy credential that can create API tokens (`API Tokens: Write`),
   * which a wrangler login and Alchemy's OAuth "Basic" scopes can't, and the
   * token's value is kept in the stack's state, as every `AccountApiToken`'s
   * is.
   */
  token?: Secret;
}

/**
 * Let a Worker create, update, list and delete user Workers in a Workers for
 * Platforms {@link DispatchNamespace} at runtime, each a copy of one of the
 * client's template Workers. Use it to give each customer their own Worker,
 * with its own Durable Objects, secrets and tags.
 *
 * A template is a {@link Template} recording a user Worker the stack deploys
 * into a dispatch namespace, this one or another, or a {@link PromotedScript}
 * holding a build of one.
 * A client binds one or more, each by a key its methods name it by. Each
 * script the binding creates runs its template's code, read from the
 * template's deployed content, with the shape the stack declared for it:
 * bindings, Durable Object classes, compatibility date and flags, limits,
 * observability and code update strategy. Alchemy doesn't manage these
 * scripts, so deploying or destroying the platform stack leaves them alone,
 * apart from destroying the namespace, which deletes every script in it.
 *
 * The client's methods run inside an Effect-native Worker, and so inside an
 * `Activity` of an Effect workflow it runs. A plain async Worker calls an
 * Effect-native one's RPC members instead.
 *
 * Each Worker isolate downloads a template's code once and checks it
 * against the template's `etag`: a template whose code changed since this
 * Worker was deployed is refused with {@link TemplateChanged}, never copied.
 *
 * Each script gets its own Durable Objects and its own identity
 * (`ALCHEMY_WORKER_NAME`, and service bindings the template made to itself).
 * `bindings` gives a script its own value for a binding the template
 * declares: an R2 bucket, Vectorize index, D1 database, KV namespace or
 * Artifacts namespace, a plain-text var, or a service binding's props. Every
 * other binding, and one a script has no value for, is the template's, shared
 * by every such script.
 * The names a script has values for are recorded on it, in
 * `ALCHEMY_SCRIPT_BINDINGS`, so `update` keeps them. The template's
 * `secret_text` values aren't copied: give each script its own with `secrets`
 * in `create` or `update`, or with `putSecret`, which is a version of its own.
 *
 * The Worker calls the Cloudflare API through Alchemy's
 * `Cloudflare.WorkersForPlatforms.WriteScripts` binding, with a token granted
 * `Workers Scripts Write` on the account. It never reaches a script the
 * binding creates, nor a Worker calling this one's RPC members, which can't
 * read its `env`, where the token is bound. By default the deploy creates the
 * token as an `AccountApiToken`: the deploy credential then needs `API
 * Tokens: Write`, and the token's value is kept in the stack's state. Pass
 * `token`, a Secrets Store secret, to use a token made outside the stack
 * instead.
 *
 * Under `alchemy dev`, a dispatch namespace that the run emulates locally is
 * refused at bind ({@link DispatchNamespaceEmulatedLocally}): the client calls
 * Cloudflare's API, which can't reach it.
 *
 * ### Script per tenant
 * **Example:** Create a tenant's Worker and roll out a new template
 * ```typescript
 * const Tenant = yield* WfpTemplates.Template("Tenant", {
 *   from: yield* Cloudflare.Worker("TenantWorker", {
 *     namespace,
 *     main: "./src/tenant.ts",
 *     env: {
 *       CONTROL: Cloudflare.WorkerEntrypoint(control, { entrypoint: "TenantControl" }),
 *       STORE: Cloudflare.DurableObject<TenantStore>("TenantStore", { className: "TenantStore" }),
 *     },
 *   }),
 * });
 *
 * // in the platform Worker
 * Effect.gen(function* () {
 *   const tenants = yield* WfpTemplates.ManageScripts(namespace, {
 *     templates: { tenant: Tenant },
 *   });
 *   return {
 *     fetch: Effect.gen(function* () {
 *       const acme = yield* tenants.create("acme", {
 *         tags: ["plan:pro"],
 *         secrets: { STRIPE_KEY: Redacted.make(key) },
 *         bindings: { CONTROL: { props: { tenant: "acme" } } },
 *       });
 *       // after a deploy that changed the template, update the copies on another one
 *       const current = yield* tenants.templateVersion("tenant");
 *       for (const script of yield* tenants.list({ notOnVersion: current })) {
 *         yield* tenants.update(script.name, {
 *           bindings: { CONTROL: { props: { tenant: script.name } } },
 *         });
 *       }
 *       return yield* HttpServerResponse.json(acme);
 *     }),
 *   };
 * }).pipe(Effect.provide(WfpTemplates.ManageScriptsHttp));
 * ```
 *
 * ### A Token Made Outside the Stack
 * **Example:** Read a `Workers Scripts Write` token from the Secrets Store
 * ```typescript
 * // A token made by hand, kept in the account's Secrets Store: the deploy
 * // needs no right to create tokens, and the value stays in Cloudflare.
 * const store = Cloudflare.SecretsStore.Store.lookup({ name: "default_secrets_store" });
 * const tenants = yield* WfpTemplates.ManageScripts(namespace, {
 *   templates: { tenant: Tenant },
 *   token: Cloudflare.SecretsStore.Secret.lookup({
 *     storeId: store.storeId,
 *     name: "WFP_SCRIPTS_TOKEN",
 *   }),
 * });
 * ```
 *
 * ### A Script's Own Storage
 * **Example:** Give each script its own bucket, index and var
 * ```typescript
 * const Tenant = yield* WfpTemplates.Template("Tenant", {
 *   from: yield* Cloudflare.Worker("TenantWorker", {
 *     namespace,
 *     main: "./src/tenant.ts",
 *     env: {
 *       VAULT: yield* SharedVault, // the template's: a script without its own shares it
 *       INDEX: yield* SharedIndex,
 *       JURISDICTION: "default",
 *     },
 *   }),
 * });
 *
 * // in the platform Worker: names and types come from the template's env
 * yield* tenants.create("acme", {
 *   bindings: {
 *     VAULT: { bucketName: "acme-vault", jurisdiction: "eu" },
 *     INDEX: { indexName: "acme-notes" },
 *     JURISDICTION: { text: "eu" },
 *   },
 * });
 * yield* tenants.update("acme"); // keeps acme's bucket, index and var
 * ```
 *
 * ### A Template That Calls Its Platform Worker
 * **Example:** Bind the Worker that holds ManageScripts from its template
 * ```typescript
 * // The template binds the platform Worker and the platform Worker copies
 * // the template, so declare the platform Worker as a tag the template can
 * // name, and implement it with `make`.
 * export class Platform extends Cloudflare.Worker<Platform, {}>()("Platform") {}
 *
 * export const TenantWorker = Cloudflare.Worker(
 *   "TenantWorker",
 *   Effect.gen(function* () {
 *     return {
 *       namespace: yield* Tenants,
 *       main: "./src/tenant.ts",
 *       env: {
 *         PLATFORM: Effect.map(Platform, (platform) =>
 *           Cloudflare.WorkerEntrypoint(platform, { props: { tenant: "template" } }),
 *         ),
 *       },
 *     };
 *   }),
 * );
 * export const Tenant = WfpTemplates.Template(
 *   "Tenant",
 *   Effect.map(TenantWorker, (from) => ({ from })),
 * );
 *
 * export default Platform.make(
 *   { main: import.meta.filename },
 *   Effect.gen(function* () {
 *     const tenants = yield* WfpTemplates.ManageScripts(yield* Tenants, {
 *       templates: { tenant: yield* Tenant },
 *     });
 *     const ctx = yield* Cloudflare.WorkerExecutionContext;
 *     return {
 *       fetch: Effect.gen(function* () {
 *         // a tenant's call carries the props it was created with
 *         return yield* HttpServerResponse.json(yield* ctx.props);
 *       }),
 *     };
 *   }).pipe(Effect.provide(WfpTemplates.ManageScriptsHttp)),
 * );
 *
 * // alchemy.run.ts: the stack names the tag and provides its implementation.
 * import PlatformLive, { Platform } from "./src/Platform.ts";
 *
 * export default Alchemy.Stack(
 *   "Platform",
 *   { providers: Cloudflare.providers(), state: Cloudflare.state() },
 *   Effect.gen(function* () {
 *     const platform = yield* Platform;
 *     return { url: platform.url.as<string>() };
 *   }).pipe(Effect.provide(PlatformLive)),
 * );
 * ```
 *
 * @binding
 */
export interface ManageScripts extends Binding.Service<
  ManageScripts,
  "WfpTemplates.ManageScripts",
  <Templates extends Record<string, ScriptTemplate>>(
    namespace: DispatchNamespace,
    options: ManageScriptsOptions<Templates>,
  ) => Effect.Effect<ManageScriptsClient<Templates>>
> {
  // `Binding.Service`'s own call signature reads its shape through
  // `Parameters`/`ReturnType`, which erase `Templates`; this one keeps it, so
  // template keys are checked and a copy's `bindings` are typed by its
  // template's `env`.
  <Templates extends Record<string, ScriptTemplate>>(
    namespace: DispatchNamespace,
    options: ManageScriptsOptions<Templates>,
  ): Effect.Effect<ManageScriptsClient<Templates>, never, ManageScripts>;
}

export const ManageScripts = Binding.Service<ManageScripts>("WfpTemplates.ManageScripts");

/**
 * Under `alchemy dev`, the dispatch namespace a `ManageScripts` binding names
 * is emulated locally. The client calls Cloudflare's API, which can't reach a
 * local namespace, so the bind fails rather than every call at runtime. Pipe
 * the namespace through `Alchemy.remote()` to use the real one in dev.
 */
export class DispatchNamespaceEmulatedLocally extends Data.TaggedError(
  "WfpTemplates.DispatchNamespaceEmulatedLocally",
)<{
  logicalId: string;
  message: string;
}> {}
