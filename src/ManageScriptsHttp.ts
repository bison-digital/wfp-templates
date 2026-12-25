import type { WorkerUploadMetadata } from "@alchemy.run/cloudflare/Workers/Worker";
import type { DispatchNamespace } from "@alchemy.run/cloudflare/WorkersForPlatforms/DispatchNamespace";
import {
  WriteScripts,
  type ScriptContent,
  type ScriptInfo,
  type ScriptSettings,
  type WriteScriptsClient,
} from "@alchemy.run/cloudflare/WorkersForPlatforms/WriteScripts";
import { WriteScriptsHttp } from "@alchemy.run/cloudflare/WorkersForPlatforms/WriteScriptsHttp";
import { describeDataPlane } from "alchemy/Provider";
import type { ProviderMode } from "alchemy/ProviderMode";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { TemplateChanged } from "./errors.ts";
import { classChangesCrossed } from "./internal/classes.ts";
import { copyShape } from "./internal/copyShape.ts";
import { RESERVED_TAG_PREFIXES } from "./internal/tagPrefix.ts";
import { invalidTemplateKeys } from "./internal/templateKeys.ts";
import { templateTag as templateTagOf } from "./internal/templateTag.ts";
import { VERSION_TAG_PREFIX, versionTag } from "./internal/templateVersion.ts";
import {
  DispatchNamespaceEmulatedLocally,
  InvalidScriptName,
  InvalidTags,
  ManageScripts,
  MoveCrossesClassChange,
  ScriptAlreadyExists,
  ScriptBindingsUnreadable,
  ScriptNotFound,
  type ManagedScript,
  type ManageScriptsClient,
  type ManageScriptsOptions,
  type ScriptTemplate,
} from "./ManageScripts.ts";

/** Cloudflare allows ten tags per script (measured on dispatch-namespace scripts); the binding keeps two. */
const MAX_SCRIPT_TAGS = 10;
/** A tag the library or Alchemy writes, which callers neither set nor see. */
const isReserved = (tag: string) => RESERVED_TAG_PREFIXES.some((prefix) => tag.startsWith(prefix));

/**
 * A `ManageScripts` call that can't work with a template: the key names no
 * template the client binds, the template isn't in a dispatch namespace, or
 * `bindings` name a binding it doesn't have.
 */
class InvalidScriptTemplate extends Data.TaggedError("InvalidScriptTemplate")<{
  message: string;
}> {}

type UploadBinding = NonNullable<WorkerUploadMetadata["bindings"]>[number];

/** A script's own value for one of its template's bindings, in Cloudflare's upload fields. */
type ScriptValue = Record<string, unknown>;

/**
 * The upload fields a script's own value sets, by binding type, the first
 * required: what `ScriptBindingValue` allows, checked at runtime too.
 */
const VALUE_FIELDS: Record<string, readonly string[]> = {
  service: ["props"],
  r2_bucket: ["bucketName", "jurisdiction"],
  vectorize: ["indexName"],
  d1: ["id"],
  kv_namespace: ["namespaceId"],
  artifacts: ["namespace"],
  plain_text: ["text"],
};

/**
 * The plain-text binding a script records, as a JSON array, the names of the
 * storage and var bindings it has its own values for, so `update` keeps those
 * and nothing else: a binding with the template's value follows the template.
 */
const SCRIPT_BINDINGS = "ALCHEMY_SCRIPT_BINDINGS";

/** A binding as Cloudflare's settings read returns it. */
type ObservedBinding = NonNullable<ScriptSettings["bindings"]>[number];

/** A binding's value as Cloudflare's settings read returns it, or `undefined` for a kind with none to keep. */
const observedValue = (binding: ObservedBinding): ScriptValue | undefined => {
  switch (binding.type) {
    case "r2_bucket":
      // A bucket in no jurisdiction reads back without one (measured, 2026-11-13).
      return {
        bucketName: binding.bucketName,
        ...(binding.jurisdiction ? { jurisdiction: binding.jurisdiction } : {}),
      };
    case "vectorize":
      return { indexName: binding.indexName };
    case "d1":
      // The settings read returns the database as both `id` and `databaseId`
      // (measured, 2026-11-13); without it the value can't be read back.
      return binding.id ? { id: binding.id } : undefined;
    case "kv_namespace":
      return { namespaceId: binding.namespaceId };
    case "artifacts":
      // The settings read returns the namespace as `namespace`, the upload's
      // field (measured, 2026-12-01).
      return { namespace: binding.namespace };
    case "plain_text":
      return { text: binding.text };
    default:
      return undefined;
  }
};

/** The names a script recorded in {@link SCRIPT_BINDINGS}; `undefined` when the record can't be read. */
const recordedNames = (text: string | undefined): string[] | undefined => {
  try {
    const names: unknown = JSON.parse(text ?? "");
    return Array.isArray(names) && names.every((n) => typeof n === "string") ? names : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Whether Cloudflare would address a script by `name` (measured on dispatch
 * namespaces): it decodes the path twice, so `%` is decoded again and `?`
 * starts a query; an empty name, NUL or a newline has no route; a URL
 * resolves `.` and `..` away; and a script named with `/` is uploaded, read
 * and deleted, but its secrets and tags routes answer that it doesn't exist.
 */
const isAddressable = (name: string) =>
  name.length > 0 &&
  name !== "." &&
  name !== ".." &&
  // oxlint-disable-next-line no-control-regex -- refuses control characters on purpose
  !/[%?/\u0000-\u001f\u007f]/.test(name);

/**
 * Fail the bind when `alchemy dev` emulates the namespace locally: the client
 * calls Cloudflare's API, which can't reach it. A namespace with no local
 * provider, or piped through `Alchemy.remote()`, is live and binds.
 */
const requireLiveNamespace = Effect.fn(function* (namespace: {
  readonly Type: string;
  readonly LogicalId: string;
  readonly Mode?: ProviderMode | undefined;
}) {
  const plane = yield* describeDataPlane(namespace);
  if (plane.kind === "local" || plane.kind === "undeclared") {
    return yield* Effect.die(
      new DispatchNamespaceEmulatedLocally({
        logicalId: namespace.LogicalId,
        message:
          `Dispatch namespace "${namespace.LogicalId}" is emulated locally in this alchemy dev run, and ManageScripts ` +
          "calls Cloudflare's API, which can't reach it. Pipe the namespace through `Alchemy.remote()` to use the real one in alchemy dev.",
      }),
    );
  }
});

/**
 * Implementation over Alchemy's `Cloudflare.WorkersForPlatforms.WriteScripts`
 * binding, usable from any Worker. Each host gets one account API token
 * granted `Workers Scripts Write`, unless a binding passes `token`, a Secrets
 * Store secret holding one; then it reads that secret and the deploy creates
 * no token.
 *
 * @layer
 * @provides WfpTemplates.ManageScripts
 */
export const ManageScriptsHttp = Layer.effect(
  ManageScripts,
  Effect.gen(function* () {
    // The host's `WriteScripts`, which each bind calls for its client.
    const writeScripts = yield* Effect.context<WriteScripts>();

    /** A template's recorded attributes, bound into the Worker's `env`. */
    const templateScope = Effect.fn(function* (template: ScriptTemplate) {
      return {
        name: yield* template.workerName,
        namespace: yield* template.namespace,
        uploadMetadata: yield* template.uploadMetadata,
        hash: yield* template.hash,
        etag: yield* template.etag,
        templateVersion: yield* template.templateVersion,
      } satisfies TemplateScope;
    });

    return Effect.fn(function* (namespace: DispatchNamespace, options: ManageScriptsOptions) {
      if (!globalThis.__ALCHEMY_RUNTIME__) {
        yield* requireLiveNamespace(namespace);
        const invalid = invalidTemplateKeys(options.templates);
        if (invalid !== undefined) {
          return yield* Effect.die(new InvalidScriptTemplate({ message: invalid }));
        }
      }
      const scripts = yield* WriteScripts(
        options.token ? { token: options.token } : undefined,
      ).pipe(Effect.provide(writeScripts));
      const templates = new Map<string, TemplateScope>();
      for (const [key, template] of Object.entries(options.templates)) {
        templates.set(key, yield* templateScope(template));
      }
      return makeManageScriptsClient({
        scripts,
        namespace: yield* namespace.name,
        templates,
      });
    });
  }),
).pipe(Layer.provide(WriteScriptsHttp));

/** A template's attributes as the platform Worker's deploy recorded them. */
interface TemplateScope {
  name: Effect.Effect<string>;
  namespace: Effect.Effect<string>;
  uploadMetadata: Effect.Effect<WorkerUploadMetadata | undefined>;
  hash: Effect.Effect<{ assets?: string; bundle?: string; metadata?: string } | undefined>;
  etag: Effect.Effect<string | undefined>;
  templateVersion: Effect.Effect<string>;
}

interface ClientScope {
  scripts: WriteScriptsClient;
  namespace: Effect.Effect<string>;
  /** The client's templates, by key. */
  templates: ReadonlyMap<string, TemplateScope>;
}

const makeManageScriptsClient = (scope: ClientScope): ManageScriptsClient => {
  const { scripts } = scope;
  const keys = [...scope.templates.keys()];
  // Each template's verified code, by key, kept for this isolate. Only a
  // download that matched the template's etag lands here, as plain bytes: no
  // request's I/O object or pending download is shared with another request.
  const verified = new Map<string, ScriptContent>();

  /** The template bound under `key`; a key the client doesn't bind is a defect. */
  const templateOf = (key: string) => {
    const template = scope.templates.get(key);
    return template !== undefined
      ? Effect.succeed(template)
      : Effect.die(
          new InvalidScriptTemplate({
            message: `ManageScripts binds no template ${JSON.stringify(key)}: its templates are ${keys.map((k) => JSON.stringify(k)).join(", ")}.`,
          }),
        );
  };

  /**
   * The key of the template `create` copies: the one named, or the client's
   * only template. A client over several templates must name one.
   */
  const createKey = (key: string | undefined) => {
    if (key !== undefined) return Effect.as(templateOf(key), key);
    if (keys.length === 1) return Effect.succeed(keys[0]!);
    return Effect.die(
      new InvalidScriptTemplate({
        message: `ManageScripts binds ${keys.length} templates (${keys.map((k) => JSON.stringify(k)).join(", ")}): \`create\` must name one in \`template\`.`,
      }),
    );
  };

  /** The tag that marks a script as a copy of a template ({@link templateTagOf}). */
  const templateTag = (template: TemplateScope) =>
    Effect.gen(function* () {
      return yield* templateTagOf(yield* template.namespace, yield* template.name);
    });

  /** A hash of a template's code and shape, as its deploy recorded them. */
  const templateVersion = (template: TemplateScope) => template.templateVersion;

  /**
   * A template's record is provisional until its Worker has uploaded: the
   * first deploy of a dependency cycle binds this Worker to the template
   * before the template's Worker uploads, and deploys it again, in the same
   * deploy, once the record is complete. Until then a request can reach the
   * provisional version: a deploy is in progress.
   */
  const provisional = (templateName: string) =>
    new TemplateChanged({
      templateName,
      message: `ManageScripts template "${templateName}" has no complete record in this Worker's version: a deploy is in progress (retry in a new request in a few seconds: this one stays on this Worker's version), or the deploy that records it stopped (deploy the stack).`,
    });

  /** A template's recorded upload shape, which its copies are uploaded with. */
  const recordedShape = (template: TemplateScope) =>
    Effect.gen(function* () {
      const shape = yield* template.uploadMetadata;
      if (shape === undefined) return yield* provisional(yield* template.name);
      return shape;
    });

  const validateTags = (tags: string[]) => {
    const limit = MAX_SCRIPT_TAGS - 2;
    const invalid = tags.find(
      (tag) => tag.length === 0 || isReserved(tag) || tag.includes(",") || tag.includes("&"),
    );
    if (invalid !== undefined) {
      return Effect.fail(
        new InvalidTags({
          tags,
          message: `Tag ${JSON.stringify(invalid)} is not allowed: a tag can't be empty, start with ${RESERVED_TAG_PREFIXES.map((prefix) => `"${prefix}"`).join(" or ")}, or contain "," or "&".`,
        }),
      );
    }
    if (tags.length > limit) {
      return Effect.fail(
        new InvalidTags({
          tags,
          message: `A script can carry at most ${limit} tags of its own (Cloudflare allows ${MAX_SCRIPT_TAGS}, and ManageScripts keeps 2); got ${tags.length}.`,
        }),
      );
    }
    return Effect.void;
  };

  const toManaged = (script: ScriptInfo, template: string): ManagedScript => ({
    name: script.name,
    template,
    templateVersion:
      script.tags
        .find((tag) => tag.startsWith(VERSION_TAG_PREFIX))
        ?.slice(VERSION_TAG_PREFIX.length) ?? "",
    tags: script.tags.filter((tag) => !isReserved(tag)),
    createdOn: script.createdOn,
    modifiedOn: script.modifiedOn,
  });

  /** The script, if the namespace holds one of that name at all. */
  const findScript = (name: string) =>
    Effect.flatMap(scope.namespace, (namespace) => scripts.getScript(namespace, name));

  /**
   * The script and its template's key, if it is a copy of one of the client's
   * templates: the template whose tag it carries. A copy of a template the
   * client doesn't bind isn't one. `create` refuses a name Cloudflare would
   * address as another script, so such a name is never one, and isn't sent.
   */
  const findManaged = (name: string) =>
    Effect.gen(function* () {
      if (!isAddressable(name)) return undefined;
      const script = yield* findScript(name);
      if (script === undefined) return undefined;
      for (const [key, template] of scope.templates) {
        if (script.tags.includes(yield* templateTag(template))) return { script, template: key };
      }
      return undefined;
    });

  /**
   * The values a script was given for its storage and var bindings, read back
   * from its settings (Cloudflare returns those, not a service binding's
   * props): only the names it recorded in {@link SCRIPT_BINDINGS}, and only
   * while `shape`, the template it is updated from, declares a binding of
   * that name and type. A name
   * the caller gives again isn't read back: its new value replaces it. With
   * the record itself unreadable, the values the caller gives are the
   * script's own from now on.
   */
  const keptValues = (name: string, given: ReadonlySet<string>, shape: WorkerUploadMetadata) =>
    Effect.gen(function* () {
      const settings = yield* scripts.getScriptSettings(yield* scope.namespace, name);
      // Gone since `update` found it.
      if (settings === undefined) return yield* notFound(name);
      const observed = settings.bindings ?? [];
      const unreadable = (why: string) =>
        new ScriptBindingsUnreadable({
          scriptName: name,
          message: `Script "${name}"'s own binding values can't be read back: ${why}. Give them again in \`bindings\`, or delete and create it.`,
        });
      const record = observed.find(
        (b): b is Extract<ObservedBinding, { type: "plain_text" }> =>
          b.type === "plain_text" && b.name === SCRIPT_BINDINGS,
      );
      // No record: a script given no values of its own.
      const names = record === undefined ? [] : recordedNames(record.text);
      if (names === undefined) {
        if (given.size > 0) return {};
        return yield* unreadable(`its ${SCRIPT_BINDINGS} record isn't a list of names`);
      }
      const kept: Record<string, ScriptValue> = {};
      for (const key of names) {
        if (given.has(key)) continue;
        const declared = shape.bindings?.find((b) => b.name === key);
        // The template dropped the binding: the script's value goes with it.
        if (declared === undefined) continue;
        const live = observed.find((b) => b.name === key);
        if (live === undefined) {
          return yield* unreadable(`its "${key}" binding is gone from its settings`);
        }
        // The template changed the binding's kind: the old value doesn't fit it.
        if (declared.type !== live.type) continue;
        const value = observedValue(live);
        if (value === undefined) {
          return yield* unreadable(`its "${key}" binding has no value it can keep`);
        }
        kept[key] = value;
      }
      return kept;
    });

  const notFound = (name: string) =>
    new ScriptNotFound({
      scriptName: name,
      message: `The namespace holds no script named "${name}" created by this ManageScripts binding.`,
    });

  /**
   * The template's modules, typed for upload, and its main module: the code
   * this Worker was deployed with, by the template's etag.
   */
  const templateCode = (key: string, template: TemplateScope, templateNamespace: string) =>
    Effect.gen(function* () {
      const templateName = yield* template.name;
      const expected = yield* template.etag;
      if (expected === undefined) return yield* provisional(templateName);
      const cached = verified.get(key);
      return cached?.etag === expected
        ? cached
        : yield* downloadTemplate(key, templateName, templateNamespace, expected);
    });

  /** Download a template's modules, and keep them if they are the expected code. */
  const downloadTemplate = (
    key: string,
    templateName: string,
    templateNamespace: string,
    expected: string,
  ) =>
    Effect.gen(function* () {
      const code = yield* scripts.getScriptContent(templateNamespace, templateName);
      if (code === undefined) {
        return yield* new TemplateChanged({
          templateName,
          message: `ManageScripts template "${templateName}" is missing from dispatch namespace "${templateNamespace}": a deploy is in progress (retry in a new request in a few seconds: this one stays on this Worker's version), or it was deleted outside Alchemy (deploy the stack).`,
        });
      }
      if (code.etag !== expected) {
        return yield* new TemplateChanged({
          templateName,
          message: `ManageScripts template "${templateName}" isn't the code this Worker was deployed with: a deploy is in progress (retry in a new request in a few seconds: this one stays on this Worker's version), its code was changed outside Alchemy (\`alchemy drift --repair\` uploads the template's code from this checkout again, and if that isn't the code this Worker was deployed with, deploy the stack), or its Template refused the deploy that uploaded it.`,
        });
      }
      yield* Effect.sync(() => {
        verified.set(key, code);
      });
      return code;
    });

  /** Upload the code and shape of the template bound under `key` as `name`. */
  const upload = (
    name: string,
    key: string,
    params: {
      tags: string[];
      bindings: Record<string, ScriptValue> | undefined;
      secrets: Record<string, Redacted.Redacted<string>> | undefined;
      keepSecrets: boolean;
    },
  ) =>
    Effect.gen(function* () {
      const template = yield* templateOf(key);
      const templateName = yield* template.name;
      const templateNamespace = yield* template.namespace;
      // The template's deploy uploaded asset files (a routing-only assets
      // config uploads none). Measured: a second script's assets session asks
      // for every file again, which a copy made from the code alone doesn't have.
      if ((yield* template.hash)?.assets !== undefined) {
        return yield* Effect.die(
          new InvalidScriptTemplate({
            message: `ManageScripts template "${templateName}" carries static assets, which its scripts can't: Cloudflare keeps a script's assets per script, so each script's upload would need the files themselves, and ManageScripts has only the template's code. Serve the assets from another Worker.`,
          }),
        );
      }
      const shape = yield* recordedShape(template);
      const templateBindings = shape.bindings ?? [];
      // A value left `undefined` is no value of the script's own, so the binding
      // takes the template's, as a Worker's `env` skips an `undefined` value.
      const own = Object.fromEntries(
        Object.entries(params.bindings ?? {}).filter(([, value]) => value !== undefined),
      );
      for (const [key, value] of Object.entries(own)) {
        const binding = templateBindings.find((b) => b.name === key);
        const fields =
          binding && key !== "ALCHEMY_WORKER_NAME" && key !== SCRIPT_BINDINGS
            ? VALUE_FIELDS[binding.type]
            : undefined;
        if (binding === undefined || fields === undefined) {
          return yield* Effect.die(
            new InvalidScriptTemplate({
              message: `ManageScripts bindings name "${key}", which is not a binding of template "${templateName}" that a script can give its own value: an R2 bucket, Vectorize index, D1 database, KV namespace, Artifacts namespace, plain-text var or service binding.`,
            }),
          );
        }
        const given = Object.keys(value ?? {});
        if (!given.includes(fields[0]!) || given.some((field) => !fields.includes(field))) {
          return yield* Effect.die(
            new InvalidScriptTemplate({
              message: `ManageScripts bindings give "${key}" ${given.join(" and ") || "nothing"}, but it is a ${binding.type} binding of template "${templateName}", which takes ${fields.join(" and ")}.`,
            }),
          );
        }
      }
      // The copy's identity first ({@link copyShape}), then its own values.
      const bindings: UploadBinding[] = (copyShape(shape, templateName, name).bindings ?? []).map(
        (binding): UploadBinding => {
          const value = own[binding.name];
          if (binding.type === "service") {
            return {
              ...binding,
              ...(value !== undefined && { props: value.props as Record<string, unknown> }),
            };
          }
          if (value === undefined) return binding;
          if (binding.type === "r2_bucket") {
            // A bucket of the script's own: its jurisdiction, never the template's.
            // Cloudflare's upload names a jurisdiction only when it isn't the
            // default, and refuses `"default"` (measured).
            const { jurisdiction: _jurisdiction, ...rest } = binding;
            const { jurisdiction, ...given } = value as { jurisdiction?: string };
            return {
              ...rest,
              ...given,
              ...(jurisdiction && jurisdiction !== "default" ? { jurisdiction } : {}),
            } as UploadBinding;
          }
          if (binding.type === "d1") {
            // The script's own database replaces the template's. The upload's
            // `id` is the deprecated field, and Cloudflare takes `database_id`
            // over it (measured: a script given only `id` wrote to the
            // template's database).
            const {
              id: _id,
              databaseId: _databaseId,
              ...rest
            } = binding as UploadBinding & {
              id?: string;
              databaseId?: string;
            };
            return { ...rest, databaseId: (value as { id: string }).id } as UploadBinding;
          }
          return { ...binding, ...value } as UploadBinding;
        },
      );
      const recorded = Object.keys(own)
        .filter((key) => templateBindings.find((b) => b.name === key)?.type !== "service")
        .sort();
      if (recorded.length > 0) {
        bindings.push({
          type: "plain_text",
          name: SCRIPT_BINDINGS,
          text: JSON.stringify(recorded),
        });
      }
      for (const [key, value] of Object.entries(params.secrets ?? {})) {
        bindings.push({ type: "secret_text", name: key, text: Redacted.value(value) });
      }
      const { modules, mainModule } = yield* templateCode(key, template, templateNamespace);
      const tags = [
        ...params.tags,
        yield* templateTag(template),
        versionTag(yield* templateVersion(template)),
      ];
      const uploaded = yield* scripts.putScript(yield* scope.namespace, name, {
        metadata: {
          ...shape,
          bindings,
          tags,
          keepBindings: params.keepSecrets ? ["secret_text", "secret_key"] : undefined,
        },
        modules,
        mainModule,
      });
      return toManaged(uploaded, key);
    });

  return {
    templateVersion: (key) => Effect.flatMap(templateOf(key), templateVersion),
    templateVars: (key) =>
      Effect.gen(function* () {
        const shape = yield* recordedShape(yield* templateOf(key));
        const vars: Record<string, string> = {};
        for (const binding of shape.bindings ?? []) {
          // Each copy has its own name, never the template's.
          if (binding.type === "plain_text" && binding.name !== "ALCHEMY_WORKER_NAME") {
            vars[binding.name] = binding.text;
          }
        }
        return vars;
      }),
    create: (name, options) =>
      Effect.gen(function* () {
        const key = yield* createKey(options?.template);
        if (!isAddressable(name)) {
          return yield* new InvalidScriptName({
            scriptName: name,
            message: `Script name ${JSON.stringify(name)} is not allowed: a name can't be empty, "." or "..", or contain "%", "?", "/" or a control character (Cloudflare decodes a script's path twice, so these reach another script, or none, or a script without secrets or tags).`,
          });
        }
        const tags = options?.tags ?? [];
        yield* validateTags(tags);
        if ((yield* findScript(name)) !== undefined) {
          return yield* new ScriptAlreadyExists({
            scriptName: name,
            message: `The namespace already holds a script named "${name}".`,
          });
        }
        return yield* upload(name, key, {
          tags,
          bindings: options?.bindings as Record<string, ScriptValue> | undefined,
          secrets: options?.secrets,
          keepSecrets: false,
        }).pipe(
          Effect.catchTag("DurableObjectNamespaceNameInUse", () =>
            Effect.fail(
              new ScriptAlreadyExists({
                scriptName: name,
                message: `A script named "${name}" in another dispatch namespace of this account declares a Durable Object class of the template: Cloudflare names a Durable Object namespace after its script and class, across the account.`,
              }),
            ),
          ),
        );
      }),
    update: (name, options) =>
      Effect.gen(function* () {
        if (options?.template !== undefined) yield* templateOf(options.template);
        const found = yield* findManaged(name);
        if (found === undefined) return yield* notFound(name);
        // Omitted, the copy stays on its template; another is a move.
        const key = options?.template ?? found.template;
        const shape = yield* recordedShape(yield* templateOf(key));
        if (key !== found.template) {
          const from = yield* recordedShape(yield* templateOf(found.template));
          const classNames = classChangesCrossed(from.exports, shape.exports);
          if (classNames.length > 0) {
            return yield* new MoveCrossesClassChange({
              scriptName: name,
              from: found.template,
              to: key,
              classNames,
              message: `Script "${name}" can't move from template "${found.template}" to "${key}": their Durable Object classes differ by a class change it can't cross (${classNames.join(", ")}). A move doesn't delete a class's data or host a class its copy dropped. Nothing was uploaded.`,
            });
          }
        }
        return yield* upload(name, key, {
          tags: toManaged(found.script, found.template).tags,
          bindings: {
            ...(yield* keptValues(name, new Set(Object.keys(options?.bindings ?? {})), shape)),
            ...(options?.bindings as Record<string, ScriptValue> | undefined),
          },
          secrets: options?.secrets,
          keepSecrets: true,
        });
      }),
    get: (name) =>
      Effect.map(findManaged(name), (found) => found && toManaged(found.script, found.template)),
    list: (options) =>
      Effect.gen(function* () {
        const listed = options?.template !== undefined ? [options.template] : keys;
        const managed: ManagedScript[] = [];
        // One call per template: Cloudflare ANDs tag filters, so a copy of
        // either of two templates can't be one filter.
        for (const key of listed) {
          const template = yield* templateOf(key);
          const filters = [
            `${yield* templateTag(template)}:yes`,
            ...(options?.tag ? [`${options.tag}:yes`] : []),
            ...(options?.notOnVersion ? [`${versionTag(options.notOnVersion)}:no`] : []),
          ];
          const listed = yield* scripts.listScripts(yield* scope.namespace, {
            tags: filters.join(","),
          });
          for (const script of listed) managed.push(toManaged(script, key));
        }
        return managed;
      }),
    delete: (name) =>
      Effect.gen(function* () {
        if ((yield* findManaged(name)) === undefined) return;
        // The script's Durable Object namespaces go with it (with or without
        // `force`); `force` matches Alchemy's own Worker delete. A script
        // already gone succeeds.
        yield* scripts.deleteScript(yield* scope.namespace, name, { force: true });
      }),
    putSecret: (name, key, value) =>
      Effect.gen(function* () {
        if ((yield* findManaged(name)) === undefined) return yield* notFound(name);
        yield* scripts
          .putScriptSecret(yield* scope.namespace, name, { name: key, text: Redacted.value(value) })
          .pipe(
            Effect.catchTag("DispatchNamespaceScriptNotFound", () => Effect.fail(notFound(name))),
          );
      }),
    deleteSecret: (name, key) =>
      Effect.gen(function* () {
        if ((yield* findManaged(name)) === undefined) return;
        // A missing script or secret succeeds.
        yield* scripts.deleteScriptSecret(yield* scope.namespace, name, key);
      }),
    setTags: (name, tags) =>
      Effect.gen(function* () {
        yield* validateTags(tags);
        const found = yield* findManaged(name);
        if (found === undefined) return yield* notFound(name);
        const reserved = found.script.tags.filter(isReserved);
        yield* scripts
          .putScriptTags(yield* scope.namespace, name, [...tags, ...reserved])
          .pipe(
            Effect.catchTag("DispatchNamespaceScriptNotFound", () => Effect.fail(notFound(name))),
          );
      }),
  };
};
