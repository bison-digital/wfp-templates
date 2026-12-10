import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as wfp from "@distilled.cloud/cloudflare/workers-for-platforms";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schedule from "effect/Schedule";
import * as WfpTemplates from "../src/index.ts";
import { templateVersionOf } from "../src/internal/templateVersion.ts";
import CyclePlatformLive, {
  CycleMain,
  CycleNs,
  CyclePlatform,
  CycleTemplate,
} from "./fixtures/manage-scripts-cycle.ts";
import { testName } from "./names.ts";
import { isNotServing as notServing } from "./notServing.ts";
import { testProviders, testState } from "./providers.ts";

/**
 * Live test for a `ManageScripts` template that binds the Worker holding
 * the binding, as the binding's own example does: the template and the
 * platform Worker depend on each other, so the stack deploys them as a cycle.
 * Set `CLOUDFLARE_TEST_WFP=0` to skip on an account without Workers for
 * Platforms.
 */
const WFP_ENABLED = process.env.CLOUDFLARE_TEST_WFP !== "0";

const { test } = Test.make({ providers: testProviders(), state: testState() });

const tags = [
  "provider:cloudflare",
  "provider:cloudflare:worker",
  "provider:cloudflare:workersforplatforms",
  "live",
];

/** An answer the call didn't expect. Nothing retries it but the waits below, each for what it met. */
class Unexpected extends Data.TaggedError("Unexpected")<{ status: number; body: string }> {
  override get message() {
    return `${this.status} ${this.body.slice(0, 400)}`;
  }
}

/** One of Cloudflare's pages from a workers.dev URL not yet served everywhere (notServing.ts). */
class NotServing extends Data.TaggedError("NotServing")<{ url: string }> {}
/** Any request can meet that page for a while after a deploy: up to 90 s (Alchemy's test/Cloudflare/Utils/Http.ts). */
const whileNotServing = {
  while: (e: { _tag: string }) => e._tag === "NotServing",
  schedule: Schedule.max([Schedule.spaced("3 seconds"), Schedule.recurs(30)]),
};

// What each wait below retries was measured.
/** One of Cloudflare's pages for a workers.dev URL that doesn't serve yet (notServing.ts). */
const isNotServing = (e: { status: number; body: string }) => notServing(e.status, e.body);
/** A dispatch to a script just created answers 500 until its code is ready. */
const isScriptNotReady = (e: { status: number; body: string }) =>
  e.status === 500 && e.body.includes('"Defect"') && e.body.includes("internal error; reference");

/**
 * One call within 10 s (twice the longest answer measured): its JSON body on
 * 200, `Unexpected` with the answer otherwise, unretried.
 */
const call = (method: "GET" | "POST" | "DELETE", url: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const res = yield* client.execute(HttpClientRequest.make(method)(url));
    const text = yield* res.text;
    if (isNotServing({ status: res.status, body: text })) return yield* new NotServing({ url });
    if (res.status !== 200) return yield* new Unexpected({ status: res.status, body: text });
    return JSON.parse(text) as any;
  }).pipe(Effect.timeout("10 seconds"), Effect.retry(whileNotServing));

/** A first dispatch to a script just created: only the 500 of code not yet ready is retried. */
const firstDispatch = (url: string) =>
  call("GET", url).pipe(
    Effect.retry({
      while: (e) => e._tag === "Unexpected" && isScriptNotReady(e),
      schedule: Schedule.max([Schedule.spaced("3 seconds"), Schedule.recurs(10)]),
    }),
  );

/**
 * A call right after the deploy: only a refusal from the platform Worker's
 * provisional version is retried. A cycle's first deploy deploys that Worker
 * twice, first with the template's provisional record, and a request can
 * reach the first version for a while (TemplateChanged, ~32 s measured).
 */
const afterDeploy = <A, E extends { _tag: string }, R>(eff: Effect.Effect<A, E, R>) =>
  eff.pipe(
    Effect.retry({
      while: (e) => e instanceof Unexpected && e.body.includes('"_tag":"TemplateChanged"'),
      schedule: Schedule.max([Schedule.spaced("2 seconds"), Schedule.recurs(20)]),
    }),
  );

const program = Effect.gen(function* () {
  const platform = yield* CyclePlatform;
  const namespace = yield* CycleNs;
  const canary = yield* CycleTemplate;
  const main = yield* CycleMain;
  return {
    url: platform.url.as<string>(),
    namespace: namespace.name,
    canaryVersion: WfpTemplates.templateVersion(canary),
    main: main.workerName,
    mainVersion: main.templateVersion,
  };
}).pipe(Effect.provide(CyclePlatformLive));

/** A script in a dispatch namespace, as Cloudflare reads it back. */
const readScript = (namespace: string, name: string) =>
  Effect.gen(function* () {
    const { accountId } = yield* yield* CloudflareEnvironment;
    const { script } = yield* wfp.getDispatchNamespaceScript({
      accountId,
      dispatchNamespace: namespace,
      scriptName: name,
    });
    return script ?? undefined;
  }).pipe(Effect.catchTag("DispatchNamespaceScriptNotFound", () => Effect.undefined));

test.provider.skipIf(!WFP_ENABLED)(
  "a template that binds the Worker holding ManageScripts deploys and serves, promoted in the same deploy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const deployed = yield* stack.deploy(program);
      const { url, namespace } = deployed;
      const name = testName("ms-cycle");

      // The promoted template, made in the cycle's first deploy, holds its
      // source's build, not the version of the source's provisional record.
      expect(deployed.mainVersion).toBe(deployed.canaryVersion);
      expect(deployed.canaryVersion).not.toBe(yield* templateVersionOf(undefined));
      expect((yield* readScript(namespace, deployed.main))?.tags).toEqual(
        expect.arrayContaining([`wfp-templates:template-version:${deployed.canaryVersion}`]),
      );

      for (const template of ["canary", "main"]) {
        const copy = `${name}-${template}`;
        yield* call("DELETE", `${url}/scripts/${copy}`);
        const created = yield* afterDeploy(
          call("POST", `${url}/scripts/${copy}?template=${template}`),
        );
        expect(created.name).toBe(copy);
        expect(created.templateVersion).toBe(deployed.canaryVersion);
        expect(yield* firstDispatch(`${url}/dispatch/${copy}/whoami`)).toEqual({ tenant: copy });
        yield* call("DELETE", `${url}/scripts/${copy}`);
      }

      // The next deploy, with nothing provisional, keeps what the first one
      // recorded.
      const again = yield* stack.deploy(program);
      expect(again.mainVersion).toBe(deployed.canaryVersion);

      yield* stack.destroy();
      const { accountId } = yield* yield* CloudflareEnvironment;
      const gone = yield* wfp
        .getDispatchNamespace({ accountId, dispatchNamespace: namespace })
        .pipe(
          Effect.map(() => false),
          Effect.catchTag("DispatchNamespaceNotFound", () => Effect.succeed(true)),
        );
      expect(gone).toBe(true);
    }),
  { tags, timeout: 300_000 },
);
