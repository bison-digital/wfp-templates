import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as pathe from "pathe";
import * as WfpTemplates from "../../src/index.ts";
import { testName } from "../names.ts";
import type { Counter } from "./manage-scripts-template.ts";

/** The dispatch namespace the template and every runtime-created script live in. */
export const ManageScriptsNs = Cloudflare.WorkersForPlatforms.DispatchNamespace("ManageScriptsNs", {
  name: testName("alchemy-wfp-manage-scripts"),
});

/**
 * A second dispatch namespace, for scripts copied from a template that lives
 * in {@link ManageScriptsNs}.
 */
export const ManageScriptsOtherNs = Cloudflare.WorkersForPlatforms.DispatchNamespace(
  "ManageScriptsOtherNs",
  { name: testName("alchemy-wfp-manage-scripts-other") },
);

/**
 * The template's revision. A redeploy that provides a new value changes the
 * template's shape, so its `templateVersion` changes and `update` has
 * something to roll out.
 */
export const TemplateRevision = Context.Reference<string>("ManageScriptsTemplateRevision", {
  defaultValue: () => "1",
});

/**
 * The template's code. `"next"` deploys a second main module, so the
 * template's etag changes, where a new {@link TemplateRevision} changes only
 * its shape.
 */
export const TemplateCode = Context.Reference<"first" | "next">("ManageScriptsTemplateCode", {
  defaultValue: () => "first",
});

/**
 * The platform side a script calls back into: `PropsEcho` returns the props
 * its caller's service binding carries, so a test can see which props a
 * script was created with.
 */
export const PropsEchoWorker = Cloudflare.Worker("ManageScriptsPropsEcho", {
  main: pathe.resolve(import.meta.dirname, "manage-scripts-echo.ts"),
});

/** The template's name, which {@link TwinTemplate} shares in the other namespace. */
const TemplateName = testName("alchemy-wfp-ms-template");

/**
 * The template's Worker: a plain user Worker in the namespace, with a SQLite
 * Durable Object and a service binding with deploy-time props.
 */
export const TemplateWorker = Cloudflare.Worker(
  "ManageScriptsTemplateWorker",
  Effect.gen(function* () {
    const namespace = yield* ManageScriptsNs;
    const echo = yield* PropsEchoWorker;
    const revision = yield* TemplateRevision;
    const code = yield* TemplateCode;
    return {
      name: TemplateName,
      namespace,
      main: pathe.resolve(
        import.meta.dirname,
        code === "next" ? "manage-scripts-template-next.ts" : "manage-scripts-template.ts",
      ),
      env: {
        REVISION: revision,
        ECHO: Cloudflare.WorkerEntrypoint(echo, {
          entrypoint: "PropsEcho",
          props: { tenant: "template" },
        }),
        COUNTER: Cloudflare.DurableObject<Counter>("Counter", { className: "Counter" }),
      },
    };
  }),
);

/**
 * The template: {@link TemplateWorker}, recorded for copying. `ManageScripts`
 * copies its code and declared shape into each script it creates.
 */
export const Template = WfpTemplates.Template(
  "ManageScriptsTemplate",
  Effect.gen(function* () {
    return { from: yield* TemplateWorker };
  }),
);

/**
 * A second template of the same name as {@link Template}, in
 * {@link ManageScriptsOtherNs}. A `ManageScripts` that copies it into
 * {@link ManageScriptsNs} creates scripts beside {@link Template}'s copies,
 * which aren't its own. It declares no Durable Object: Cloudflare names a
 * Durable Object namespace after its script and class, across the account, so
 * two scripts of one name can't both declare `Counter`.
 */
export const TwinTemplateWorker = Cloudflare.Worker(
  "ManageScriptsTwinTemplateWorker",
  Effect.gen(function* () {
    const namespace = yield* ManageScriptsOtherNs;
    const echo = yield* PropsEchoWorker;
    return {
      name: TemplateName,
      namespace,
      main: pathe.resolve(import.meta.dirname, "manage-scripts-template.ts"),
      env: {
        REVISION: "twin",
        ECHO: Cloudflare.WorkerEntrypoint(echo, {
          entrypoint: "PropsEcho",
          props: { tenant: "twin" },
        }),
      },
    };
  }),
);

/** {@link TwinTemplateWorker}, recorded for copying. */
export const TwinTemplate = WfpTemplates.Template(
  "ManageScriptsTwinTemplate",
  Effect.gen(function* () {
    return { from: yield* TwinTemplateWorker };
  }),
);

/**
 * The account's Secrets Store. Cloudflare allows one per account, so the
 * resource adopts it, and destroying it is a no-op.
 */
export const ScriptsStore = Cloudflare.SecretsStore.Store("ManageScriptsStore");

/**
 * The name the operator's `Workers Scripts Write` token is kept under in
 * {@link ScriptsStore}, per stage. Derived from the stack's stage, which is the
 * same at deploy and in the deployed Worker: a looked-up resource's logical id
 * comes from its lookup values, so the name must not differ between the two.
 */
export const operatorTokenSecretName = Effect.map(
  Alchemy.Stage,
  (stage) => `WFP_SCRIPTS_TOKEN_${stage.replace(/[^A-Za-z0-9]/g, "_")}`,
);

/**
 * The operator's token, found in the Secrets Store the way a platform finds
 * one made outside its stack: `Secret.lookup`.
 */
export const OperatorToken = Effect.gen(function* () {
  const store = yield* ScriptsStore;
  return Cloudflare.SecretsStore.Secret.lookup({
    storeId: store.storeId,
    name: yield* operatorTokenSecretName,
  });
});
