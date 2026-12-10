import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as pathe from "pathe";
import * as WfpTemplates from "../../src/index.ts";
import { testName } from "../names.ts";

/** The namespace the template and its copies live in. */
export const EntrypointNs = Cloudflare.WorkersForPlatforms.DispatchNamespace(
  "ManageScriptsEntrypointNs",
  { name: testName("alchemy-wfp-ms-entrypoint") },
);

/**
 * The name of a Worker that no stack deploys: the test uploads it through the
 * Cloudflare API, as a platform's dispatcher deployed with wrangler would be.
 * Derived from the stage, which is the same at deploy and in the deployed
 * Worker: a looked-up Worker's logical id comes from its lookup values.
 */
export const outsideWorkerName = Effect.map(
  Alchemy.Stage,
  (stage) => `wfpt-ms-outside-${stage.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`,
);

/** The outside Worker's code: a named `Control` entrypoint that answers its caller's props. */
export const outsideWorkerSource = `
import { WorkerEntrypoint } from "cloudflare:workers";
export class Control extends WorkerEntrypoint {
  whoami() {
    return this.ctx.props;
  }
}
export default { fetch: () => new Response("outside") };
`;

/**
 * The template: binds the outside Worker's `Control` entrypoint, found with
 * `Worker.lookup`, with template props each copy replaces, and hosts the
 * `Probe` Durable Object that asks it who it is.
 */
export const EntrypointTemplateWorker = Cloudflare.Worker(
  "ManageScriptsEntrypointTemplateWorker",
  Effect.gen(function* () {
    const namespace = yield* EntrypointNs;
    const outside = yield* outsideWorkerName;
    return {
      namespace,
      main: pathe.resolve(import.meta.dirname, "manage-scripts-entrypoint-template.ts"),
      env: {
        CONTROL: Cloudflare.WorkerEntrypoint(Cloudflare.Worker.lookup({ name: outside }), {
          entrypoint: "Control",
          props: { tenant: "template" },
        }),
        PROBE: Cloudflare.DurableObject("Probe", { className: "Probe" }),
      },
    };
  }),
);

/** {@link EntrypointTemplateWorker}, recorded for copying. */
export const EntrypointTemplate = WfpTemplates.Template(
  "ManageScriptsEntrypointTemplate",
  Effect.gen(function* () {
    return { from: yield* EntrypointTemplateWorker };
  }),
);

/**
 * The platform Worker: copies {@link EntrypointTemplate} and dispatches to the copies.
 *
 * - `POST /scripts/:name`: `create`, with `bindings: { CONTROL: { props: { tenant: name } } }`.
 * - `DELETE /scripts/:name`: `delete`.
 * - `GET /dispatch/:name/*`: forwards to the script.
 */
export default class EntrypointPlatform extends Cloudflare.Worker<EntrypointPlatform>()(
  "ManageScriptsEntrypointPlatform",
  { main: import.meta.filename, workersDev: true },
  Effect.gen(function* () {
    const namespace = yield* EntrypointNs;
    const template = yield* EntrypointTemplate;
    const scripts = yield* WfpTemplates.ManageScripts(namespace, {
      templates: { main: template },
    });
    const dispatch = yield* Cloudflare.WorkersForPlatforms.Get(namespace);

    const route = Effect.gen(function* () {
      const request = yield* HttpServerRequest;
      const parts = new URL(request.url, "http://placeholder").pathname.split("/").filter(Boolean);
      if (parts[0] === "dispatch" && parts[1]) {
        const script = yield* dispatch.get(parts[1]).pipe(Effect.orDie);
        const response = yield* Effect.promise(() =>
          script.fetch(new Request(`https://script/${parts.slice(2).join("/")}`)),
        );
        return HttpServerResponse.fromWeb(response);
      }
      if (parts[0] === "scripts" && parts[1] && request.method === "POST") {
        const created = yield* scripts.create(parts[1], {
          bindings: { CONTROL: { props: { tenant: parts[1] } } },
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
) {}
