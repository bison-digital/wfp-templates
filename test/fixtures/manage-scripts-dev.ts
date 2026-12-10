import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as WfpTemplates from "../../src/index.ts";
import { testName } from "../names.ts";

/** The namespace `alchemy dev` is asked to run the template and its copies in. */
export const DevNs = Cloudflare.WorkersForPlatforms.DispatchNamespace("ManageScriptsDevNs", {
  name: testName("ms-dev"),
});

/** The template's Worker. */
export const DevTemplateWorker = Cloudflare.Worker(
  "ManageScriptsDevTemplateWorker",
  Effect.gen(function* () {
    return {
      namespace: yield* DevNs,
      script: 'export default { fetch: () => new Response("copy") };\n',
    };
  }),
);

/** The template. */
export const DevTemplate = WfpTemplates.Template(
  "ManageScriptsDevTemplate",
  Effect.gen(function* () {
    return { from: yield* DevTemplateWorker };
  }),
);

/** A platform Worker with a `ManageScripts` client over {@link DevNs}. */
export default class DevPlatform extends Cloudflare.Worker<DevPlatform>()(
  "ManageScriptsDevPlatform",
  { main: import.meta.filename },
  Effect.gen(function* () {
    const scripts = yield* WfpTemplates.ManageScripts(yield* DevNs, {
      templates: { main: yield* DevTemplate },
    });
    return {
      fetch: Effect.gen(function* () {
        return yield* HttpServerResponse.json({
          templateVersion: yield* scripts.templateVersion("main"),
        });
      }).pipe(Effect.orDie),
    };
  }).pipe(Effect.provide(WfpTemplates.ManageScriptsHttp)),
) {}
