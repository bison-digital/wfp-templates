import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as WfpTemplates from "../../src/index.ts";
import { testName } from "../names.ts";

/** The namespace the template and its copies live in. */
export const ClassesNs = Cloudflare.WorkersForPlatforms.DispatchNamespace(
  "ManageScriptsClassesNs",
  {
    name: testName("alchemy-wfp-ms-classes"),
  },
);

/**
 * The template's revision, each a change to its Durable Object classes:
 * - `v1`: `A` (binding `STORE`) and `B` (binding `EXTRA`);
 * - `v2`: `B` dropped;
 * - `v3`: `A` renamed to `C` (same binding, new class);
 * - `v4`: `C` renamed to `D`;
 * - `v5`: `D` renamed to `E` under a new binding, `GAUGE`, with `renamedFrom`.
 */
export type ClassesRevisionName = "v1" | "v2" | "v3" | "v4" | "v5";
export const ClassesRevision = Context.Reference<ClassesRevisionName>(
  "ManageScriptsClassesRevision",
  {
    defaultValue: () => "v1",
  },
);

const storeClass: Record<ClassesRevisionName, string> = {
  v1: "A",
  v2: "A",
  v3: "C",
  v4: "D",
  v5: "E",
};

/** The template's code at a revision: a store class per binding, and routes that report the revision. */
const templateScript = (revision: ClassesRevisionName) => {
  const classes = revision === "v1" ? ["A", "B"] : [storeClass[revision]];
  return `import { DurableObject } from "cloudflare:workers";
class Store extends DurableObject {
  async put(value) { await this.ctx.storage.put("v", value); return value; }
  async read() { return (await this.ctx.storage.get("v")) ?? null; }
}
${classes.map((c) => `export class ${c} extends Store {}`).join("\n")}
export default {
  async fetch(request, env) {
    const [, op, binding, value] = new URL(request.url).pathname.split("/");
    const ns = env[binding];
    const revision = ${JSON.stringify(revision)};
    if (!ns) return Response.json({ revision, value: null, missing: binding });
    const stub = ns.getByName("probe");
    return Response.json({ revision, value: op === "put" ? await stub.put(value) : await stub.read() });
  },
};
`;
};

/** The template Worker at the revision {@link ClassesRevision} provides. */
export const ClassesTemplateWorker = Cloudflare.Worker(
  "ManageScriptsClassesTemplateWorker",
  Effect.gen(function* () {
    const revision = yield* ClassesRevision;
    return {
      namespace: yield* ClassesNs,
      script: templateScript(revision),
      env: {
        ...(revision === "v5"
          ? { GAUGE: Cloudflare.DurableObject("Gauge", { className: "E", renamedFrom: "D" }) }
          : { STORE: Cloudflare.DurableObject("Store", { className: storeClass[revision] }) }),
        ...(revision === "v1"
          ? { EXTRA: Cloudflare.DurableObject("Extra", { className: "B" }) }
          : {}),
      },
    };
  }),
);

/** {@link ClassesTemplateWorker}, recorded for copying with its class history. */
export const ClassesTemplate = WfpTemplates.Template(
  "ManageScriptsClassesTemplate",
  Effect.gen(function* () {
    return { from: yield* ClassesTemplateWorker };
  }),
);

/**
 * The platform Worker.
 *
 * - `GET /template-version`: the template version `create` and `update` give a script.
 * - `POST /scripts/:name`: `create`.
 * - `POST /scripts/:name/update`: `update`.
 * - `DELETE /scripts/:name`: `delete`.
 * - `GET /dispatch/:name/*`: forwards to the script.
 */
export default class ClassesPlatform extends Cloudflare.Worker<ClassesPlatform>()(
  "ManageScriptsClassesPlatform",
  { main: import.meta.filename, workersDev: true },
  Effect.gen(function* () {
    const namespace = yield* ClassesNs;
    const scripts = yield* WfpTemplates.ManageScripts(namespace, {
      templates: { main: yield* ClassesTemplate },
    });
    const dispatch = yield* Cloudflare.WorkersForPlatforms.Get(namespace);

    const route = Effect.gen(function* () {
      const request = yield* HttpServerRequest;
      const parts = new URL(request.url, "http://placeholder").pathname.split("/").filter(Boolean);
      if (parts[0] === "template-version") {
        return yield* HttpServerResponse.json({
          templateVersion: yield* scripts.templateVersion("main"),
        });
      }
      if (parts[0] === "dispatch" && parts[1]) {
        const script = yield* dispatch.get(parts[1]).pipe(Effect.orDie);
        const response = yield* Effect.promise(() =>
          script.fetch(new Request(`https://script/${parts.slice(2).join("/")}`)),
        );
        return HttpServerResponse.fromWeb(response);
      }
      if (parts[0] === "scripts" && parts[1] && parts[2] === "update") {
        return yield* HttpServerResponse.json(yield* scripts.update(parts[1]));
      }
      if (parts[0] === "scripts" && parts[1] && request.method === "POST") {
        return yield* HttpServerResponse.json(yield* scripts.create(parts[1]));
      }
      if (parts[0] === "scripts" && parts[1] && request.method === "DELETE") {
        yield* scripts.delete(parts[1]);
        return yield* HttpServerResponse.json({ deleted: parts[1] });
      }
      return HttpServerResponse.text("not found", { status: 404 });
    });

    return {
      fetch: route.pipe(
        Effect.catch((error: { _tag: string; message?: string }) =>
          HttpServerResponse.json({ _tag: error._tag, message: error.message }, { status: 500 }),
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
  ),
) {}
