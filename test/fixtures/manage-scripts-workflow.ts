import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Workflows from "alchemy/Workflows";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Activity, Workflow } from "effect/workflow";
import * as pathe from "pathe";
import * as WfpTemplates from "../../src/index.ts";
import { testName } from "../names.ts";

/** The namespace the template and its copies live in. */
export const WorkflowNs = Cloudflare.WorkersForPlatforms.DispatchNamespace(
  "ManageScriptsWorkflowNs",
  { name: testName("alchemy-wfp-ms-workflow") },
);

/** The template Worker the workflows copy. */
export const WorkflowTemplateWorker = Cloudflare.Worker(
  "ManageScriptsWorkflowTemplateWorker",
  Effect.gen(function* () {
    return {
      namespace: yield* WorkflowNs,
      main: pathe.resolve(import.meta.dirname, "manage-scripts-workflow-template.ts"),
    };
  }),
);

/** {@link WorkflowTemplateWorker}, recorded for copying. */
export const WorkflowTemplate = WfpTemplates.Template(
  "ManageScriptsWorkflowTemplate",
  Effect.gen(function* () {
    return { from: yield* WorkflowTemplateWorker };
  }),
);

/** Creates a script from the template; a run for a script that exists ends with it. */
export const Provision = Workflow.make("Provision", {
  payload: { id: Schema.String, name: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
});

/** Deletes a script. */
export const Teardown = Workflow.make("Teardown", {
  payload: { id: Schema.String, name: Schema.String },
  success: Schema.String,
  idempotencyKey: ({ id }) => id,
});

/**
 * `ManageScripts` is resolved once, when the Worker starts, and used inside an
 * `Activity`. A step can run again after a crash, so `create` of a script that
 * already exists recovers through `get`.
 */
export const ProvisionLive = Workflows.layer(
  Provision,
  Effect.gen(function* () {
    const scripts = yield* WfpTemplates.ManageScripts(yield* WorkflowNs, {
      templates: { main: yield* WorkflowTemplate },
    });
    return Effect.fn(function* ({ name }) {
      return yield* Activity.make({
        name: "create",
        success: Schema.String,
        execute: scripts.create(name).pipe(
          Effect.catchTag("ScriptAlreadyExists", () =>
            scripts
              .get(name)
              .pipe(
                Effect.flatMap((script) =>
                  script ? Effect.succeed(script) : Effect.die(new Error(`${name} vanished`)),
                ),
              ),
          ),
          Effect.map((script) => script.name),
          Effect.orDie,
        ),
      });
    });
  }),
);

export const TeardownLive = Workflows.layer(
  Teardown,
  Effect.gen(function* () {
    const scripts = yield* WfpTemplates.ManageScripts(yield* WorkflowNs, {
      templates: { main: yield* WorkflowTemplate },
    });
    return Effect.fn(function* ({ name }) {
      yield* Activity.make({ name: "delete", execute: scripts.delete(name).pipe(Effect.orDie) });
      return name;
    });
  }),
);

/**
 * The platform Worker: runs the two workflows on Cloudflare Workflows.
 *
 * - `GET /start/:workflow/:id?name=…`: starts a run, answers its `executionId`.
 * - `GET /status/:workflow/:executionId`: the run's status.
 */
export default class WorkflowPlatform extends Cloudflare.Worker<WorkflowPlatform>()(
  "ManageScriptsWorkflowPlatform",
  { main: import.meta.filename, workersDev: true },
  Effect.gen(function* () {
    const workflows = {
      Provision: yield* Workflows.RunWorkflow(Provision),
      Teardown: yield* Workflows.RunWorkflow(Teardown),
    };
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.originalUrl, "http://platform");
        const [, operation, name, id] = url.pathname.split("/");
        const workflow = workflows[name as keyof typeof workflows];
        if (!workflow || !id) return HttpServerResponse.text("not found", { status: 404 });
        if (operation === "start") {
          const started = yield* workflow.start({ id, name: url.searchParams.get("name") ?? "" });
          return yield* HttpServerResponse.json({ executionId: started.executionId });
        }
        if (operation === "status") {
          const status = yield* workflow.get(id).status;
          return yield* HttpServerResponse.json(
            status._tag === "Died" ? { _tag: "Died", defect: String(status.defect) } : status,
          );
        }
        return HttpServerResponse.text("not found", { status: 404 });
      }),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(ProvisionLive, TeardownLive).pipe(
        Layer.provideMerge(Cloudflare.Workflows.NativeEngine),
        Layer.provide(WfpTemplates.ManageScriptsHttp),
      ),
    ),
  ),
) {}
