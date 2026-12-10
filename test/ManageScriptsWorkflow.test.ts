import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as wfp from "@distilled.cloud/cloudflare/workers-for-platforms";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schedule from "effect/Schedule";
import WorkflowPlatform, { WorkflowNs } from "./fixtures/manage-scripts-workflow.ts";
import { testName } from "./names.ts";
import { isNotServing as notServing } from "./notServing.ts";
import { testProviders, testState } from "./providers.ts";

/**
 * Live test for `ManageScripts` in an Effect workflow's steps, on Cloudflare
 * Workflows: the binding is resolved when the Worker starts and called inside
 * an `Activity`, and a run whose `create` meets an existing script recovers
 * through `get`. Set `CLOUDFLARE_TEST_WFP=0` to skip on an account without
 * Workers for Platforms.
 */
const WFP_ENABLED = process.env.CLOUDFLARE_TEST_WFP !== "0";

const { test } = Test.make({ providers: testProviders(), state: testState() });

const tags = [
  "provider:cloudflare",
  "provider:cloudflare:worker",
  "provider:cloudflare:workersforplatforms",
  "provider:cloudflare:workflows",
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

/** Start a run and wait for it to finish; returns its final status. */
const run = (url: string, workflow: "Provision" | "Teardown", id: string, name: string) =>
  Effect.gen(function* () {
    const { executionId } = yield* call("GET", `${url}/start/${workflow}/${id}?name=${name}`);
    return yield* call("GET", `${url}/status/${workflow}/${executionId}`).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("2 seconds"),
        until: (status: { _tag: string }) =>
          status._tag !== "NotStarted" && status._tag !== "Running",
        times: 45,
      }),
    );
  });

/** A run that reached the platform's previous version, which has no `run` yet. */
class RanOnPreviousVersion extends Data.TaggedError("RanOnPreviousVersion")<{ defect: string }> {}

/**
 * The first run after a deploy: it can reach the platform Worker's previous
 * version and die "does not implement the method run" (round 3). Only that is
 * retried, as a new run.
 */
const firstRun = (url: string, workflow: "Provision" | "Teardown", id: string, name: string) =>
  Effect.gen(function* () {
    const suffix = yield* Effect.sync(() => crypto.randomUUID().slice(0, 8));
    const status = yield* run(url, workflow, `${id}-${suffix}`, name);
    const defect = String((status as { defect?: unknown }).defect ?? "");
    if (status._tag === "Died" && defect.includes('does not implement the method "run"')) {
      return yield* new RanOnPreviousVersion({ defect });
    }
    return status;
  }).pipe(
    Effect.retry({
      while: (e) => e._tag === "RanOnPreviousVersion",
      schedule: Schedule.max([Schedule.spaced("3 seconds"), Schedule.recurs(10)]),
    }),
  );

const program = Effect.gen(function* () {
  const platform = yield* WorkflowPlatform;
  const namespace = yield* WorkflowNs;
  return { url: platform.url.as<string>(), namespace: namespace.name };
});

test.provider.skipIf(!WFP_ENABLED)(
  "ManageScripts runs in a workflow's steps, and a run that meets an existing script recovers through get",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { url, namespace } = yield* stack.deploy(program);
      const { accountId } = yield* yield* CloudflareEnvironment;
      const name = testName("ms-wf");
      const exists = wfp
        .getDispatchNamespaceScript({ accountId, dispatchNamespace: namespace, scriptName: name })
        .pipe(
          Effect.map((found) => !!found.script),
          Effect.catchTag("DispatchNamespaceScriptNotFound", () => Effect.succeed(false)),
        );

      expect(yield* firstRun(url, "Provision", "first", name)).toEqual({
        _tag: "Completed",
        result: name,
      });
      expect(yield* exists).toBe(true);

      // A second run for the same script: its `create` meets the first run's script.
      expect(yield* run(url, "Provision", "again", name)).toEqual({
        _tag: "Completed",
        result: name,
      });

      expect(yield* run(url, "Teardown", "gone", name)).toEqual({
        _tag: "Completed",
        result: name,
      });
      expect(yield* exists).toBe(false);

      yield* stack.destroy();
    }),
  { tags, timeout: 400_000 },
);
