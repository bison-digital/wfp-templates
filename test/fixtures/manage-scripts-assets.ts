import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as pathe from "pathe";
import * as WfpTemplates from "../../src/index.ts";
import { testName } from "../names.ts";

/** The namespace both templates and their copies live in. */
export const AssetsNs = Cloudflare.WorkersForPlatforms.DispatchNamespace("ManageScriptsAssetsNs", {
  name: testName("alchemy-wfp-ms-assets"),
});

const templateScript = (template: string) =>
  `export default { fetch: () => Response.json({ template: "${template}" }) };\n`;

/** A template Worker whose assets config only routes: its deploy uploads no files. */
const RoutingWorker = Cloudflare.Worker(
  "ManageScriptsRoutingWorker",
  Effect.gen(function* () {
    return {
      namespace: yield* AssetsNs,
      script: templateScript("routing"),
      assets: { notFoundHandling: "single-page-application" as const },
    };
  }),
);

/** A template Worker whose deploy uploads asset files. */
const FilesWorker = Cloudflare.Worker(
  "ManageScriptsFilesWorker",
  Effect.gen(function* () {
    return {
      namespace: yield* AssetsNs,
      script: templateScript("files"),
      assets: pathe.resolve(import.meta.dirname, "assets-config"),
    };
  }),
);

/** {@link RoutingWorker}, recorded for copying. */
export const RoutingTemplate = WfpTemplates.Template(
  "ManageScriptsRoutingTemplate",
  Effect.gen(function* () {
    return { from: yield* RoutingWorker };
  }),
);

/** {@link FilesWorker}, recorded for copying. */
export const FilesTemplate = WfpTemplates.Template(
  "ManageScriptsFilesTemplate",
  Effect.gen(function* () {
    return { from: yield* FilesWorker };
  }),
);

/**
 * A platform Worker with a `ManageScripts` client per template.
 *
 * - `POST /routing/scripts/:name`, `DELETE …`: copy {@link RoutingTemplate}, or delete the copy.
 * - `POST /files/scripts/:name`, `DELETE …`: the same for {@link FilesTemplate}.
 * - `GET /dispatch/:name`: forwards to the script through the namespace's `Get` binding.
 *
 * A failure answers 500 with its `_tag` and `message`, a defect as `Defect`.
 */
export default class ManageScriptsAssetsPlatform extends Cloudflare.Worker<ManageScriptsAssetsPlatform>()(
  "ManageScriptsAssetsPlatform",
  { main: import.meta.filename, workersDev: true },
  Effect.gen(function* () {
    const namespace = yield* AssetsNs;
    const clients = {
      routing: yield* WfpTemplates.ManageScripts(namespace, {
        templates: { routing: yield* RoutingTemplate },
      }),
      files: yield* WfpTemplates.ManageScripts(namespace, {
        templates: { files: yield* FilesTemplate },
      }),
    };
    const dispatch = yield* Cloudflare.WorkersForPlatforms.Get(namespace);

    const route = Effect.gen(function* () {
      const request = yield* HttpServerRequest;
      const parts = new URL(request.url, "http://placeholder").pathname.split("/").filter(Boolean);
      if (parts[0] === "dispatch" && parts[1]) {
        const script = yield* dispatch.get(parts[1]).pipe(Effect.orDie);
        const response = yield* Effect.promise(() => script.fetch(new Request("https://script/")));
        return HttpServerResponse.fromWeb(response);
      }
      const client =
        parts[0] === "routing" ? clients.routing : parts[0] === "files" ? clients.files : undefined;
      if (client === undefined || parts[1] !== "scripts" || !parts[2]) {
        return HttpServerResponse.text("not found", { status: 404 });
      }
      if (request.method === "POST")
        return yield* HttpServerResponse.json(yield* client.create(parts[2]));
      if (request.method === "DELETE") {
        yield* client.delete(parts[2]);
        return yield* HttpServerResponse.json({ deleted: parts[2] });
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
