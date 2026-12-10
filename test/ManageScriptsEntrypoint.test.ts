import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as workers from "@distilled.cloud/cloudflare/workers";
import * as wfp from "@distilled.cloud/cloudflare/workers-for-platforms";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schedule from "effect/Schedule";
import EntrypointPlatform, {
  EntrypointNs,
  outsideWorkerName,
  outsideWorkerSource,
} from "./fixtures/manage-scripts-entrypoint.ts";
import { testName } from "./names.ts";
import { isNotServing as notServing } from "./notServing.ts";
import { testProviders, testState } from "./providers.ts";

/**
 * Live test for a `ManageScripts` template whose service binding targets a
 * named entrypoint of a Worker no stack deploys, found with `Worker.lookup`:
 * each script's own props reach that entrypoint's `ctx.props` from the
 * script's `fetch`, from its Durable Object, and from that object's alarm.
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

/** Poll a Durable Object's alarm: the fixture answers 404 `{"props":null}` until it has fired. */
const alarmed = (url: string) =>
  call("GET", url).pipe(
    Effect.retry({
      while: (e) => e._tag === "Unexpected" && e.status === 404 && e.body === '{"props":null}',
      schedule: Schedule.max([Schedule.spaced("2 seconds"), Schedule.recurs(10)]),
    }),
  );
const program = Effect.gen(function* () {
  const platform = yield* EntrypointPlatform;
  const namespace = yield* EntrypointNs;
  return { url: platform.url.as<string>(), namespace: namespace.name };
});

/** Upload the outside Worker through the Cloudflare API, or delete it. */
const outsideWorker = {
  upload: Effect.gen(function* () {
    const { accountId } = yield* yield* CloudflareEnvironment;
    yield* workers.putScript({
      accountId,
      scriptName: yield* outsideWorkerName,
      metadata: { mainModule: "outside.mjs", compatibilityDate: "2026-08-31" },
      files: [
        new File([outsideWorkerSource], "outside.mjs", { type: "application/javascript+module" }),
      ],
    });
  }),
  delete: Effect.gen(function* () {
    const { accountId } = yield* yield* CloudflareEnvironment;
    yield* workers
      .deleteScript({ accountId, scriptName: yield* outsideWorkerName, force: true })
      .pipe(Effect.catchTag("WorkerNotFound", () => Effect.void));
  }),
};

test.provider.skipIf(!WFP_ENABLED)(
  "per-script props reach a named entrypoint outside the stack, from fetch, a Durable Object and its alarm",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      yield* outsideWorker.upload;
      // The outside Worker is no stack's: deleted whether the case passes or not.
      const namespace = yield* Effect.gen(function* () {
        const { url, namespace } = yield* stack.deploy(program);
        const name = testName("ms-entrypoint");
        const expected = { props: { tenant: name } };

        yield* call("DELETE", `${url}/scripts/${name}`);
        expect((yield* call("POST", `${url}/scripts/${name}`)).name).toBe(name);

        expect(yield* firstDispatch(`${url}/dispatch/${name}/whoami`)).toEqual(expected);
        // The copy's Durable Object answers its first call 500 until it is ready, as its fetch did.
        expect(yield* firstDispatch(`${url}/dispatch/${name}/do/whoami`)).toEqual(expected);
        yield* call("GET", `${url}/dispatch/${name}/do/arm`);
        expect(yield* alarmed(`${url}/dispatch/${name}/do/alarmed`)).toEqual(expected);

        yield* call("DELETE", `${url}/scripts/${name}`);
        yield* stack.destroy();
        return namespace;
      }).pipe(Effect.ensuring(Effect.orDie(outsideWorker.delete)));

      const { accountId } = yield* yield* CloudflareEnvironment;
      const gone = yield* wfp
        .getDispatchNamespace({ accountId, dispatchNamespace: namespace })
        .pipe(
          Effect.map(() => false),
          Effect.catchTag("DispatchNamespaceNotFound", () => Effect.succeed(true)),
        );
      expect(gone).toBe(true);
    }),
  { tags, timeout: 400_000 },
);
