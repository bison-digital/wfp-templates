import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Output from "alchemy/Output";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as WfpTemplates from "../../src/index.ts";
import { testName } from "../names.ts";

/** The namespace the templates and their copies live in. */
export const ChannelsNs = Cloudflare.WorkersForPlatforms.DispatchNamespace(
  "ManageScriptsChannelsNs",
  { name: testName("channels") },
);

/**
 * The canary's revision, each a build of its own:
 * - `v1`: Durable Object classes `Store` (binding `STORE`) and `Extra`
 *   (binding `EXTRA`);
 * - `v2`: the same classes, other code;
 * - `v3`: `Extra` dropped.
 *
 * Its `CHANNEL` var is the revision, so a template's vars say which build it
 * holds.
 */
export type ChannelsRevisionName = "v1" | "v2" | "v3";
export const ChannelsRevision = Context.Reference<ChannelsRevisionName>(
  "ManageScriptsChannelsRevision",
  { defaultValue: () => "v1" },
);

/**
 * The canary's code at a revision. `GET /revision` reports the revision and
 * the script's vars; `/put/:binding/:value` and `/read/:binding` use that
 * binding's Durable Object, and report the revision too.
 */
const canaryScript = (revision: ChannelsRevisionName) => {
  const classes = revision === "v3" ? ["Store"] : ["Store", "Extra"];
  return `import { DurableObject } from "cloudflare:workers";
class Kept extends DurableObject {
  async put(value) { await this.ctx.storage.put("v", value); return value; }
  async read() { return (await this.ctx.storage.get("v")) ?? null; }
}
${classes.map((c) => `export class ${c} extends Kept {}`).join("\n")}
export default {
  async fetch(request, env) {
    const [, op, binding, value] = new URL(request.url).pathname.split("/");
    const revision = ${JSON.stringify(revision)};
    if (op === "revision") return Response.json({ revision, channel: env.CHANNEL });
    const ns = env[binding];
    if (!ns) return Response.json({ revision, value: null, missing: binding });
    const stub = ns.getByName("probe");
    return Response.json({ revision, value: op === "put" ? await stub.put(value) : await stub.read() });
  },
};
`;
};

/** The canary's script name. */
export const channelsCanaryName = testName("channels-canary");

/** The canary template's Worker, at the revision {@link ChannelsRevision} provides. */
export const ChannelsCanaryWorker = Cloudflare.Worker(
  "ManageScriptsChannelsCanaryWorker",
  Effect.gen(function* () {
    const revision = yield* ChannelsRevision;
    return {
      name: channelsCanaryName,
      namespace: yield* ChannelsNs,
      script: canaryScript(revision),
      env: {
        CHANNEL: revision,
        STORE: Cloudflare.DurableObject("Store", { className: "Store" }),
        ...(revision === "v3"
          ? {}
          : { EXTRA: Cloudflare.DurableObject("Extra", { className: "Extra" }) }),
      },
    };
  }),
);

/** The canary template: {@link ChannelsCanaryWorker}, recorded for copying. */
export const ChannelsCanary = WfpTemplates.Template(
  "ManageScriptsChannelsCanary",
  Effect.gen(function* () {
    return { from: yield* ChannelsCanaryWorker };
  }),
);

/** The stable template, promoted from the canary, holding the build it has. */
export const ChannelsStable = WfpTemplates.PromotedScript(
  "ManageScriptsChannelsStable",
  Effect.gen(function* () {
    return { name: testName("channels-stable"), from: yield* ChannelsCanary };
  }),
);

/** A template the platform can bind. */
export type ChannelsTemplateName = "stable" | "canary";

/**
 * The templates the platform binds, by key: `{ stable, canary }` unless a
 * case provides others, such as `{ main: "canary" }`.
 */
export const ChannelsTemplates = Context.Reference<Record<string, ChannelsTemplateName>>(
  "ManageScriptsChannelsTemplates",
  { defaultValue: () => ({ stable: "stable", canary: "canary" }) },
);

const templateOf = {
  stable: ChannelsStable,
  canary: ChannelsCanary,
} satisfies Record<ChannelsTemplateName, unknown>;

/**
 * The templates the platform binds. A deploy reads {@link ChannelsTemplates};
 * the deployed Worker, where nothing provides it, reads the choice its deploy
 * bound into its `env`, so both bind the same keys.
 */
const boundTemplates = Effect.gen(function* () {
  const chosen = yield* ChannelsTemplates;
  const recorded = yield* Output.named(Output.literal(chosen), "CHANNELS_TEMPLATES");
  const bound = globalThis.__ALCHEMY_RUNTIME__ ? yield* recorded : chosen;
  const templates: Record<string, WfpTemplates.ScriptTemplate> = {};
  for (const [key, name] of Object.entries(bound)) {
    templates[key] = yield* templateOf[name];
  }
  return templates;
});

/**
 * The platform Worker's implementation, one `ManageScripts` client over the
 * bound templates.
 *
 * - `GET /template-version/:t`, `GET /template-vars/:t`: that template's version and vars.
 * - `POST /scripts/:name?template=&tag=`: `create`, with `tag` as the script's one tag.
 * - `POST /scripts/:name/update?template=`: `update`, a move when `template` is another.
 * - `GET /scripts/:name`: `get`, `null` for a script the client doesn't see.
 * - `GET /scripts?template=&tag=&notOnVersion=`: `list`.
 * - `DELETE /scripts/:name`: `delete`.
 * - `GET /dispatch/:name/*`: forwards to the script.
 *
 * A failure answers 500 with its `_tag`, `message` and fields, a defect as `Defect`.
 */
export const channelsPlatform = Effect.gen(function* () {
  const namespace = yield* ChannelsNs;
  const scripts = yield* WfpTemplates.ManageScripts(namespace, {
    templates: yield* boundTemplates,
  });
  const dispatch = yield* Cloudflare.WorkersForPlatforms.Get(namespace);

  const route = Effect.gen(function* () {
    const request = yield* HttpServerRequest;
    const url = new URL(request.url, "http://placeholder");
    const parts = url.pathname.split("/").filter(Boolean);
    const query = (key: string) => url.searchParams.get(key) ?? undefined;
    const template = query("template");
    if (parts[0] === "template-version" && parts[1]) {
      return yield* HttpServerResponse.json({
        templateVersion: yield* scripts.templateVersion(parts[1]),
      });
    }
    if (parts[0] === "template-vars" && parts[1]) {
      return yield* HttpServerResponse.json(yield* scripts.templateVars(parts[1]));
    }
    if (parts[0] === "dispatch" && parts[1]) {
      const script = yield* dispatch.get(parts[1]).pipe(Effect.orDie);
      const response = yield* Effect.promise(() =>
        script.fetch(new Request(`https://script/${parts.slice(2).join("/")}`)),
      );
      return HttpServerResponse.fromWeb(response);
    }
    if (parts[0] !== "scripts") return HttpServerResponse.text("not found", { status: 404 });
    const name = parts[1];
    const method = request.method;
    if (!name && method === "GET") {
      return yield* HttpServerResponse.json(
        yield* scripts.list({ template, tag: query("tag"), notOnVersion: query("notOnVersion") }),
      );
    }
    if (name && parts[2] === "update" && method === "POST") {
      return yield* HttpServerResponse.json(
        yield* scripts.update(name, template === undefined ? undefined : { template }),
      );
    }
    if (name && parts.length === 2 && method === "POST") {
      const tag = query("tag");
      return yield* HttpServerResponse.json(
        yield* scripts.create(name, { template, tags: tag === undefined ? undefined : [tag] }),
      );
    }
    if (name && parts.length === 2 && method === "GET") {
      return yield* HttpServerResponse.json((yield* scripts.get(name)) ?? null);
    }
    if (name && parts.length === 2 && method === "DELETE") {
      yield* scripts.delete(name);
      return yield* HttpServerResponse.json({ deleted: name });
    }
    return HttpServerResponse.text("not found", { status: 404 });
  });

  return {
    fetch: route.pipe(
      Effect.catch(
        (error: {
          _tag: string;
          message?: string;
          scriptName?: string;
          templateName?: string;
          from?: string;
          to?: string;
          classNames?: string[];
        }) =>
          HttpServerResponse.json(
            {
              _tag: error._tag,
              message: error.message,
              scriptName: error.scriptName,
              templateName: error.templateName,
              from: error.from,
              to: error.to,
              classNames: error.classNames,
            },
            { status: 500 },
          ),
      ),
      Effect.catchDefect((defect) =>
        HttpServerResponse.json({ _tag: "Defect", message: String(defect) }, { status: 500 }),
      ),
    ),
  };
}).pipe(
  Effect.provide(
    Layer.mergeAll(WfpTemplates.ManageScriptsHttp, Cloudflare.WorkersForPlatforms.GetBinding),
  ),
);
