import * as Cloudflare from "@alchemy.run/cloudflare";
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as durableObjects from "@distilled.cloud/cloudflare/durable-objects";
import * as wfp from "@distilled.cloud/cloudflare/workers-for-platforms";
import { State } from "alchemy/State";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as WfpTemplates from "../src/index.ts";
import { templateTag } from "../src/internal/templateTag.ts";
import ClassesPlatform, {
  ClassesNs,
  ClassesRevision,
  type ClassesRevisionName,
} from "./fixtures/manage-scripts-classes.ts";
import { testName } from "./names.ts";
import { isNotServing as notServing } from "./notServing.ts";
import { testProviders, testState } from "./providers.ts";

/**
 * Live test for a template whose Durable Object classes change: a class the
 * template drops, or renames, reaches every copy `ManageScripts` updates, and a
 * copy that never hosted it is unaffected. Cloudflare refuses an upload that
 * drops or renames a class the script hosts unless it carries the tombstone.
 * Set `CLOUDFLARE_TEST_WFP=0` to skip on an account without Workers for
 * Platforms.
 */
const WFP_ENABLED = process.env.CLOUDFLARE_TEST_WFP !== "0";

/**
 * A platform Worker's previous version answers for up to 115 s after a
 * redeploy (measured), past the speed doctrine's bound, so the cases that
 * redeploy it and wait that out run when `CLOUDFLARE_TEST_WFP_REDEPLOY=1`.
 */
const REDEPLOY_ENABLED = !!process.env.CLOUDFLARE_TEST_WFP_REDEPLOY;

const { test } = Test.make({ providers: testProviders(), state: testState() });

const tags = [
  "provider:cloudflare",
  "provider:cloudflare:worker",
  "provider:cloudflare:workersforplatforms",
  "live",
];

/** A call that didn't answer as expected yet; its message carries the last answer. */
class NotYet extends Data.TaggedError("NotYet")<{
  status: number;
  body: string;
  message: string;
}> {}
const notYet = (status: number, body: string) =>
  new NotYet({ status, body, message: `${status} ${body.slice(0, 400)}` });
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
const isNotServing = notServing;
/** A dispatch to a copy just created or updated answers 500 until its code is ready. */
const isScriptNotReady = (e: { status: number; body: string }) =>
  e.status === 500 && e.body.includes('"Defect"') && e.body.includes("internal error; reference");

const atRevision = (revision: ClassesRevisionName) =>
  Effect.gen(function* () {
    const platform = yield* ClassesPlatform;
    const namespace = yield* ClassesNs;
    return { url: platform.url.as<string>(), namespace: namespace.name };
  }).pipe(Effect.provideService(ClassesRevision, revision));

/**
 * One call to the platform within 10 s (twice the longest answer measured):
 * its JSON body on 200, `Unexpected` with the answer otherwise, unretried.
 */
const call = (method: "GET" | "POST" | "DELETE", url: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const res = yield* client.execute(HttpClientRequest.make(method)(url));
    const text = yield* res.text;
    if (isNotServing(res.status, text)) return yield* new NotServing({ url });
    if (res.status !== 200) return yield* new Unexpected({ status: res.status, body: text });
    return JSON.parse(text) as any;
  }).pipe(Effect.timeout("10 seconds"), Effect.retry(whileNotServing));

/** A dispatch through the platform: only the 500 of a copy whose code isn't ready is retried. */
const dispatch = (url: string) =>
  call("GET", url).pipe(
    Effect.retry({
      while: (e) => e._tag === "Unexpected" && isScriptNotReady(e),
      schedule: Schedule.max([Schedule.spaced("3 seconds"), Schedule.recurs(10)]),
    }),
  );

/**
 * Read a copy's binding once it answers from `revision`: after an upload a
 * request can reach the script's previous version (measured up to 66 s: wait
 * 84 s).
 */
const readAt = (url: string, name: string, binding: string, revision: ClassesRevisionName) =>
  dispatch(`${url}/dispatch/${name}/read/${binding}`).pipe(
    Effect.flatMap((body: { revision: string; value: string | null; missing?: string }) =>
      body.revision === revision
        ? Effect.succeed(body)
        : Effect.fail(notYet(200, JSON.stringify(body))),
    ),
    Effect.retry({
      while: (e) => e._tag === "NotYet",
      schedule: Schedule.max([Schedule.spaced("3 seconds"), Schedule.recurs(28)]),
    }),
  );

/**
 * The template version the platform's current deploy gives a script. After a
 * deploy a request can reach the previous version (measured up to 115 s: wait
 * 144 s), so wait for the answer to differ from the one before.
 */
const versionAfter = (url: string, previous: string | undefined) =>
  call("GET", `${url}/template-version`).pipe(
    Effect.flatMap(({ templateVersion }: { templateVersion: string }) =>
      templateVersion === previous
        ? Effect.fail(notYet(200, templateVersion))
        : Effect.succeed(templateVersion),
    ),
    Effect.retry({
      while: (e) => e._tag === "NotYet",
      schedule: Schedule.max([Schedule.spaced("3 seconds"), Schedule.recurs(48)]),
    }),
  );

/** A script `update` that failed outright: not a request on the previous deploy. */
class UpdateFailed extends Data.TaggedError("UpdateFailed")<{ message: string }> {}

/**
 * `update` a script until it gets `version`. A request still on the previous
 * deploy uploads that deploy's template, or answers `TemplateChanged` (measured
 * up to 88 s: wait 110 s). Any other failure is reported at once.
 */
const updateTo = (url: string, name: string, version: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const res = yield* client.execute(HttpClientRequest.post(`${url}/scripts/${name}/update`));
    const text = yield* res.text;
    if (isNotServing(res.status, text)) return yield* new NotServing({ url });
    const body = JSON.parse(text) as { templateVersion?: string; _tag?: string };
    if (res.status === 200 && body.templateVersion === version) return body;
    if (res.status === 200 || body._tag === "TemplateChanged")
      return yield* notYet(res.status, text);
    return yield* new UpdateFailed({ message: `${res.status} ${text.slice(0, 600)}` });
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.retry(whileNotServing),
    Effect.retry({
      while: (e) => e._tag === "NotYet",
      schedule: Schedule.max([Schedule.spaced("2 seconds"), Schedule.recurs(55)]),
    }),
  );

const put = (url: string, name: string, binding: string, value: string) =>
  dispatch(`${url}/dispatch/${name}/put/${binding}/${value}`);

/** The account's Durable Object namespaces for a script: `class` → namespace id. */
const namespacesOf = (namespace: string, script: string) =>
  Effect.gen(function* () {
    const { accountId } = yield* yield* CloudflareEnvironment;
    const all = yield* durableObjects.listNamespaces
      .items({ accountId, perPage: 1000 })
      .pipe(Stream.runCollect);
    return Object.fromEntries(
      Array.from(all)
        .filter((ns) => ns.script === script && ns.dispatchNamespace === namespace)
        .map((ns) => [ns.class ?? "", ns.id ?? ""]),
    ) as Record<string, string>;
  });

/** A script's namespaces once they match `expected`: the listing can lag an update (round 3). */
const namespacesSettled = (
  namespace: string,
  script: string,
  expected: (ns: Record<string, string>) => boolean,
) =>
  namespacesOf(namespace, script).pipe(
    Effect.repeat({ schedule: Schedule.spaced("3 seconds"), until: expected, times: 10 }),
  );

test.provider.skipIf(!WFP_ENABLED || !REDEPLOY_ENABLED)(
  "update carries a template's dropped and renamed Durable Object classes to its copies, renamedFrom included",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { url, namespace } = yield* stack.deploy(atRevision("v1"));
      const v1 = yield* versionAfter(url, undefined);
      const x = testName("ms-classes-x");
      const z = testName("ms-classes-z");
      const y = testName("ms-classes-y");

      // v1: x and z host A and B, with a value in each.
      yield* call("POST", `${url}/scripts/${x}`);
      yield* call("POST", `${url}/scripts/${z}`);
      yield* put(url, x, "STORE", "x-store");
      yield* put(url, x, "EXTRA", "x-extra");
      yield* put(url, z, "STORE", "z-store");
      const xAt1 = yield* namespacesOf(namespace, x);
      expect(Object.keys(xAt1).sort()).toEqual(["A", "B"]);

      // v2 drops B: x follows, keeping A; a copy made now never hosted B.
      yield* stack.deploy(atRevision("v2"));
      const v2 = yield* versionAfter(url, v1);
      yield* updateTo(url, x, v2);
      expect((yield* readAt(url, x, "STORE", "v2")).value).toBe("x-store");
      expect(yield* readAt(url, x, "EXTRA", "v2")).toEqual({
        revision: "v2",
        value: null,
        missing: "EXTRA",
      });
      expect(yield* namespacesSettled(namespace, x, (ns) => !("B" in ns))).toEqual({ A: xAt1.A });
      yield* call("POST", `${url}/scripts/${y}`);
      expect((yield* readAt(url, y, "STORE", "v2")).value).toBeNull();

      // v3 renames A to C: x's value moves with its namespace.
      yield* stack.deploy(atRevision("v3"));
      const v3 = yield* versionAfter(url, v2);
      yield* updateTo(url, x, v3);
      expect((yield* readAt(url, x, "STORE", "v3")).value).toBe("x-store");
      expect(yield* namespacesSettled(namespace, x, (ns) => "C" in ns)).toEqual({ C: xAt1.A });

      // v4 renames C to D: z, still on v1 (A and B), takes the whole chain.
      yield* stack.deploy(atRevision("v4"));
      const v4 = yield* versionAfter(url, v3);
      yield* updateTo(url, z, v4);
      expect((yield* readAt(url, z, "STORE", "v4")).value).toBe("z-store");
      expect(Object.keys(yield* namespacesSettled(namespace, z, (ns) => "D" in ns))).toEqual(["D"]);
      yield* updateTo(url, x, v4);
      expect((yield* readAt(url, x, "STORE", "v4")).value).toBe("x-store");

      // v5 renames D to E under a new binding with `renamedFrom`: x's value
      // moves with its namespace, and y, still on v2 (A), takes A → C → D → E.
      const yAt2 = yield* namespacesOf(namespace, y);
      expect(Object.keys(yAt2)).toEqual(["A"]);
      yield* stack.deploy(atRevision("v5"));
      const v5 = yield* versionAfter(url, v4);
      yield* updateTo(url, x, v5);
      expect((yield* readAt(url, x, "GAUGE", "v5")).value).toBe("x-store");
      expect(yield* namespacesSettled(namespace, x, (ns) => "E" in ns)).toEqual({ E: xAt1.A });
      yield* updateTo(url, y, v5);
      expect((yield* readAt(url, y, "GAUGE", "v5")).value).toBeNull();
      expect(yield* namespacesSettled(namespace, y, (ns) => "E" in ns)).toEqual({ E: yAt2.A });

      yield* stack.destroy();
    }),
  { tags, timeout: 1_200_000 },
);

/** A namespace of its own, for the raw upload below. */
const OrphanNs = Cloudflare.WorkersForPlatforms.DispatchNamespace("ManageScriptsOrphanNs", {
  name: testName("alchemy-wfp-ms-orphan"),
});

/** A script hosting a SQLite Durable Object class per name. */
const orphanScript = (classes: string[]) =>
  `import { DurableObject } from "cloudflare:workers";\n${classes
    .map((c) => `export class ${c} extends DurableObject {}`)
    .join("\n")}\nexport default { fetch: () => new Response("ok") };\n`;

test.provider.skipIf(!WFP_ENABLED)(
  "an upload that drops a hosted class without its tombstone fails with DurableObjectExportsOrphaned",
  (scratch) =>
    Effect.gen(function* () {
      yield* scratch.destroy();
      const { namespace } = yield* scratch.deploy(
        Effect.gen(function* () {
          return { namespace: (yield* OrphanNs).name };
        }),
      );
      const { accountId } = yield* yield* CloudflareEnvironment;
      const upload = (classes: string[]) =>
        wfp.putDispatchNamespaceScript({
          accountId,
          dispatchNamespace: namespace,
          scriptName: testName("ms-orphan"),
          metadata: {
            mainModule: "index.mjs",
            compatibilityDate: "2026-08-31",
            exports: Object.fromEntries(
              classes.map((c) => [
                c,
                { type: "durable-object" as const, storage: "sqlite" as const },
              ]),
            ),
          },
          files: [
            new File([orphanScript(classes)], "index.mjs", {
              type: "application/javascript+module",
            }),
          ],
        });
      yield* upload(["A", "B"]);
      const refused = yield* upload(["A"]).pipe(Effect.flip);
      expect(refused._tag).toBe("DurableObjectExportsOrphaned");
      yield* scratch.destroy();
    }),
  { tags, timeout: 180_000 },
);

/** A namespace of its own for a template whose dropped classes come back. */
const ReuseNs = Cloudflare.WorkersForPlatforms.DispatchNamespace("ManageScriptsReuseNs", {
  name: testName("alchemy-wfp-ms-reuse"),
});

/**
 * A template hosting `classes`, and `renamed` taking over its `renamedFrom`
 * class: its Worker, and the `Template` recording it.
 */
const reuseTemplate = (classes: string[], renamed?: { className: string; renamedFrom: string }) =>
  Effect.gen(function* () {
    const namespace = yield* ReuseNs;
    const worker = yield* Cloudflare.Worker("ManageScriptsReuseTemplateWorker", {
      namespace,
      script: orphanScript([...classes, ...(renamed ? [renamed.className] : [])]),
      env: {
        ...Object.fromEntries(classes.map((c) => [c, Cloudflare.DurableObject(c)])),
        ...(renamed
          ? {
              [renamed.className]: Cloudflare.DurableObject(renamed.className, {
                renamedFrom: renamed.renamedFrom,
              }),
            }
          : {}),
      },
    });
    yield* WfpTemplates.Template("ManageScriptsReuseTemplate", { from: worker });
    return { workerName: worker.workerName, namespace: namespace.name };
  });

/** The template's recorded classes: its state row's `uploadMetadata.exports`. */
const recordOf = (stack: Test.ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State;
    const row = yield* state.get({
      stack: stack.name,
      stage: stack.stage,
      fqn: "ManageScriptsReuseTemplate",
    });
    return (row as { attr?: WfpTemplates.TemplateAttributes } | undefined)?.attr?.uploadMetadata
      ?.exports;
  }).pipe(Effect.provide(stack.state));

/**
 * A script in `namespace` carrying `template`'s copy tag, as
 * `ManageScripts.create` tags its copies: the tag is a hash of the template's
 * namespace and name.
 */
const copyOf = (namespace: string, template: string, scriptName: string) =>
  Effect.gen(function* () {
    const { accountId } = yield* yield* CloudflareEnvironment;
    yield* wfp.putDispatchNamespaceScript({
      accountId,
      dispatchNamespace: namespace,
      scriptName,
      metadata: {
        mainModule: "index.mjs",
        compatibilityDate: "2026-08-31",
        tags: [yield* templateTag(namespace, template)],
      },
      files: [
        new File(['export default { fetch: () => new Response("copy") };'], "index.mjs", {
          type: "application/javascript+module",
        }),
      ],
    });
    return {
      delete: wfp.deleteDispatchNamespaceScript({
        accountId,
        dispatchNamespace: namespace,
        scriptName,
        force: true,
      }),
    };
  });

test.provider.skipIf(!WFP_ENABLED)(
  "a template with copies can't bring back a Durable Object class an earlier deploy dropped; without copies it can",
  (scratch) =>
    Effect.gen(function* () {
      yield* scratch.destroy();
      yield* scratch.deploy(reuseTemplate(["Keep", "Foo", "Bar"]));
      // Bar dropped: the template records its tombstone, and copies follow it.
      const { workerName, namespace } = yield* scratch.deploy(reuseTemplate(["Keep", "Foo"]));
      const before = yield* namespacesOf(namespace, workerName);
      expect(Object.keys(before).sort()).toEqual(["Foo", "Keep"]);
      const dropped = yield* recordOf(scratch);
      expect(dropped?.Bar).toEqual({ type: "durable-object", state: "deleted" });
      const copy = yield* copyOf(namespace, workerName, testName("ms-reuse-copy"));

      // A copy that followed the drop would start Bar empty, one that didn't
      // would keep its old objects (measured): the template refuses to
      // record it, so no copy is given it. Its Worker, a script of its own,
      // has deployed.
      const readded = yield* scratch
        .deploy(reuseTemplate(["Keep", "Foo", "Bar"]))
        .pipe(Effect.flip);
      expect(readded._tag).toBe("DurableObjectClassReused");
      expect(readded.message).toContain("'Bar'");
      expect(yield* recordOf(scratch)).toEqual(dropped);

      // With no copy left nothing can come apart: Bar comes back, empty, as
      // Cloudflare allows, and the record hosts it.
      yield* copy.delete;
      yield* scratch.deploy(reuseTemplate(["Keep", "Foo", "Bar"]));
      const after = yield* namespacesOf(namespace, workerName);
      expect(Object.keys(after).sort()).toEqual(["Bar", "Foo", "Keep"]);
      expect({ Foo: after.Foo, Keep: after.Keep }).toEqual(before);
      expect((yield* recordOf(scratch))?.Bar).toEqual({
        type: "durable-object",
        storage: "sqlite",
      });

      // Bar dropped again, with a copy. A copy that followed the drop would
      // take Foo's objects into Bar, one that didn't would refuse the rename
      // (measured): refused the same way.
      yield* scratch.deploy(reuseTemplate(["Keep", "Foo"]));
      const droppedAgain = yield* recordOf(scratch);
      expect(droppedAgain?.Bar).toEqual({ type: "durable-object", state: "deleted" });
      const second = yield* copyOf(namespace, workerName, testName("ms-reuse-copy-2"));
      const renamedInto = yield* scratch
        .deploy(reuseTemplate(["Keep"], { className: "Bar", renamedFrom: "Foo" }))
        .pipe(Effect.flip);
      expect(renamedInto._tag).toBe("DurableObjectClassReused");
      expect(renamedInto.message).toContain("'Bar'");
      expect(yield* recordOf(scratch)).toEqual(droppedAgain);

      yield* second.delete;
      yield* scratch.destroy();
    }),
  { tags, timeout: 600_000 },
);
