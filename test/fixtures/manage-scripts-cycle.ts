import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as pathe from "pathe";
import * as WfpTemplates from "../../src/index.ts";
import { testName } from "../names.ts";

/** The namespace the cycle template and its copies live in. */
export const CycleNs = Cloudflare.WorkersForPlatforms.DispatchNamespace("ManageScriptsCycleNs", {
  name: testName("alchemy-wfp-manage-scripts-cycle"),
});

/**
 * The platform Worker's identity. The template binds it and the platform
 * Worker copies the template, so the two depend on each other: declaring the
 * platform Worker as a tag, implemented below with `make`, lets the template
 * name it before either is built.
 */
export class CyclePlatform extends Cloudflare.Worker<CyclePlatform, {}>()(
  "ManageScriptsCyclePlatform",
) {}

/**
 * A template that binds the Worker holding `ManageScripts` for it. The
 * binding resolves once the stack has both Workers.
 */
export const CycleTemplateWorker = Cloudflare.Worker(
  "ManageScriptsCycleTemplateWorker",
  Effect.gen(function* () {
    const namespace = yield* CycleNs;
    return {
      namespace,
      main: pathe.resolve(import.meta.dirname, "manage-scripts-cycle-template.ts"),
      env: {
        PLATFORM: Effect.map(CyclePlatform, (platform) =>
          Cloudflare.WorkerEntrypoint(platform, { props: { tenant: "template" } }),
        ),
      },
    };
  }),
);

/** {@link CycleTemplateWorker}, recorded for copying. */
export const CycleTemplate = WfpTemplates.Template(
  "ManageScriptsCycleTemplate",
  Effect.gen(function* () {
    return { from: yield* CycleTemplateWorker };
  }),
);

/**
 * {@link CycleTemplate}, promoted. Made in the deploy that makes its source,
 * it meets the source's provisional record in the cycle's first pass, and
 * holds the source's build once the cycle converges.
 */
export const CycleMain = WfpTemplates.PromotedScript(
  "ManageScriptsCycleMain",
  Effect.gen(function* () {
    return { from: yield* CycleTemplate };
  }),
);

/**
 * The platform Worker: creates copies of {@link CycleTemplate} (`canary`) and
 * {@link CycleMain} (`main`), which call back into it.
 *
 * - `POST /scripts/:name?template=`: `create` from `template`, with
 *   `bindings: { PLATFORM: { props: { tenant: name } } }`.
 * - `DELETE /scripts/:name`: `delete`.
 * - `GET /dispatch/:name/*`: forwards to the script.
 * - `GET /whoami`: the `ctx.props` its caller's binding carries.
 */
export default CyclePlatform.make(
  { main: import.meta.filename, workersDev: true },
  Effect.gen(function* () {
    const namespace = yield* CycleNs;
    const templates: Record<string, WfpTemplates.ScriptTemplate> = {
      canary: yield* CycleTemplate,
      main: yield* CycleMain,
    };
    const scripts = yield* WfpTemplates.ManageScripts(namespace, { templates });
    const dispatch = yield* Cloudflare.WorkersForPlatforms.Get(namespace);
    const ctx = yield* Cloudflare.WorkerExecutionContext;

    const route = Effect.gen(function* () {
      const request = yield* HttpServerRequest;
      const url = new URL(request.url, "http://placeholder");
      const parts = url.pathname.split("/").filter(Boolean);
      const template = url.searchParams.get("template") ?? undefined;
      if (parts[0] === "whoami") return yield* HttpServerResponse.json(yield* ctx.props);
      if (parts[0] === "dispatch" && parts[1]) {
        const script = yield* dispatch.get(parts[1]).pipe(Effect.orDie);
        const response = yield* Effect.promise(() =>
          script.fetch(new Request(`https://script/${parts.slice(2).join("/")}`)),
        );
        return HttpServerResponse.fromWeb(response);
      }
      if (parts[0] === "scripts" && parts[1] && request.method === "POST") {
        const created = yield* scripts.create(parts[1], {
          template,
          bindings: { PLATFORM: { props: { tenant: parts[1] } } },
        });
        return yield* HttpServerResponse.json(created);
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
        // A dispatch whose script throws (not ready yet, or missing) answers
        // its message, so a test can tell the two apart.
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
);
