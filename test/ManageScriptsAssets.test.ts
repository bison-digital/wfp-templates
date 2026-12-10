import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schedule from "effect/Schedule";
import ManageScriptsAssetsPlatform from "./fixtures/manage-scripts-assets.ts";
import { testName } from "./names.ts";
import { isNotServing as notServing } from "./notServing.ts";
import { testProviders, testState } from "./providers.ts";

/**
 * Live test for which templates `ManageScripts` copies: Cloudflare keeps a
 * script's static assets per script, so a template whose deploy uploads
 * asset files can't be copied, while one whose assets config only routes
 * uploads none and can. Set `CLOUDFLARE_TEST_WFP=0` to skip on an account
 * without Workers for Platforms.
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

const program = Effect.gen(function* () {
  const platform = yield* ManageScriptsAssetsPlatform;
  return { url: platform.url.as<string>() };
});

test.provider.skipIf(!WFP_ENABLED)(
  "a template whose assets config only routes is copied; one whose deploy uploads asset files is refused",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { url } = yield* stack.deploy(program);
      const routed = testName("ms-assets-routing");
      const filed = testName("ms-assets-files");

      yield* call("DELETE", `${url}/routing/scripts/${routed}`);
      expect((yield* call("POST", `${url}/routing/scripts/${routed}`)).name).toBe(routed);
      expect(yield* firstDispatch(`${url}/dispatch/${routed}`)).toEqual({ template: "routing" });

      // The deploy uploaded files: a copy would need them, and has only the code.
      const refused = yield* Effect.flip(call("POST", `${url}/files/scripts/${filed}`));
      expect(refused._tag === "Unexpected" && refused.body).toContain("carries static assets");

      yield* call("DELETE", `${url}/routing/scripts/${routed}`);
      yield* stack.destroy();
    }),
  { tags, timeout: 300_000 },
);
