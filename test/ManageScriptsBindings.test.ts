import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import { describe, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as d1 from "@distilled.cloud/cloudflare/d1";
import * as r2 from "@distilled.cloud/cloudflare/r2";
import * as wfp from "@distilled.cloud/cloudflare/workers-for-platforms";
import * as Alchemy from "alchemy";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import BindingsPlatform, {
  BindingsNs,
  DbA,
  IndexA,
  KvA,
  ReposA,
  TemplateRepos,
  VaultA,
  VaultB,
} from "./fixtures/manage-scripts-bindings.ts";
import { testName } from "./names.ts";
import { isNotServing as notServing } from "./notServing.ts";
import { testProviders, testState } from "./providers.ts";

/**
 * Live tests for per-script binding values: a script `ManageScripts` creates
 * can have its own bucket, index and plain-text var in place of the template's,
 * keeps them through an `update`, and can't name a binding the template
 * doesn't declare. Set `CLOUDFLARE_TEST_WFP=0` to skip on an account without
 * Workers for Platforms.
 */
const WFP_ENABLED = process.env.CLOUDFLARE_TEST_WFP !== "0";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: testProviders(),
  state: testState(),
});

const tags = [
  "provider:cloudflare",
  "provider:cloudflare:worker",
  "provider:cloudflare:workersforplatforms",
  "provider:cloudflare:r2",
  "provider:cloudflare:vectorize",
  "provider:cloudflare:d1",
  "provider:cloudflare:kv",
  "provider:cloudflare:artifacts",
  "live",
];

const Stack = Alchemy.Stack(
  "wfpt-tpl-manage-scripts-bindings",
  { providers: testProviders(), state: testState() },
  Effect.gen(function* () {
    const platform = yield* BindingsPlatform;
    const namespace = yield* BindingsNs;
    const vaultA = yield* VaultA;
    const vaultB = yield* VaultB;
    const indexA = yield* IndexA;
    const dbA = yield* DbA;
    const kvA = yield* KvA;
    const reposTemplate = yield* TemplateRepos;
    const reposA = yield* ReposA;
    return {
      url: platform.url.as<string>(),
      namespace: namespace.name.as<string>(),
      vaultA: vaultA.bucketName.as<string>(),
      vaultAJurisdiction: vaultA.jurisdiction.as<string>(),
      vaultB: vaultB.bucketName.as<string>(),
      indexA: indexA.indexName.as<string>(),
      dbA: dbA.databaseId.as<string>(),
      kvA: kvA.namespaceId.as<string>(),
      reposTemplate: reposTemplate.namespace,
      reposA: reposA.namespace,
    };
  }),
);

const stack = beforeAll(
  WFP_ENABLED
    ? deploy(Stack)
    : Effect.succeed({
        url: "",
        namespace: "",
        vaultA: "",
        vaultAJurisdiction: "",
        vaultB: "",
        indexA: "",
        dbA: "",
        kvA: "",
        reposTemplate: "",
        reposA: "",
      }),
  { timeout: 400_000 },
);
afterAll.skipIf(!WFP_ENABLED || !!process.env.NO_DESTROY)(destroy(Stack), { timeout: 400_000 });

// What each wait below retries was measured.
/** One of Cloudflare's pages for a workers.dev URL that doesn't serve yet (notServing.ts). */
const isNotServing = (res: { status: number; body: unknown }) => notServing(res.status, res.body);
/** After a delete, a re-created name can still reach the deleted script. */
const isScriptDeleted = (res: { status: number; body: unknown }) =>
  res.status === 500 &&
  (res.body as { _tag?: string })?._tag === "Defect" &&
  String((res.body as { message?: string }).message).includes(
    "has been deleted via a force-delete",
  );
/** A dispatch to a script just created answers 500 until its code is ready. */
const isScriptNotReady = (res: { status: number; body: unknown }) =>
  res.status === 500 &&
  (res.body as { _tag?: string })?._tag === "Defect" &&
  String((res.body as { message?: string }).message).includes("internal error; reference");

/** One of Cloudflare's pages from a workers.dev URL not yet served everywhere (notServing.ts). */
class NotServing extends Data.TaggedError("NotServing")<{ url: string }> {}

/**
 * A call's status and JSON body, within 10 s (twice the longest answer
 * measured, so a request that never answers fails). For a while after a deploy
 * any request can meet Cloudflare's 404 page (over 20 s measured on a
 * re-created URL), so that page alone is retried, for up to 90 s, as Alchemy's
 * test/Cloudflare/Utils/Http.ts allows for it.
 */
const send = (method: "GET" | "POST" | "DELETE", url: string, json?: unknown) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.make(method)(url);
    const res = yield* client.execute(
      json === undefined ? request : request.pipe(HttpClientRequest.bodyJsonUnsafe(json)),
    );
    const text = yield* res.text;
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: res.status, body };
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.flatMap((res) =>
      isNotServing(res) ? Effect.fail(new NotServing({ url })) : Effect.succeed(res),
    ),
    Effect.retry({
      while: (e) => e._tag === "NotServing",
      schedule: Schedule.max([Schedule.spaced("3 seconds"), Schedule.recurs(30)]),
    }),
  );

/** An answer the call didn't expect. Nothing retries it but the waits below, each for what it met. */
class Unexpected extends Data.TaggedError("Unexpected")<{ status: number; body: unknown }> {
  override get message() {
    return `${this.status} ${JSON.stringify(this.body)?.slice(0, 400)}`;
  }
}
/** A script that still answers with its previous upload's props. */
class StaleProps extends Data.TaggedError("StaleProps")<{ body: string }> {
  override get message() {
    return this.body.slice(0, 400);
  }
}

/** The body of a call that answered 200; any other answer fails, unretried. */
const ok = (method: "GET" | "POST" | "DELETE", url: string, json?: unknown) =>
  send(method, url, json).pipe(
    Effect.flatMap((res) =>
      res.status === 200 ? Effect.succeed(res.body) : Effect.fail(new Unexpected(res)),
    ),
  );

/**
 * Wait until a script answers with the props marker its latest upload set:
 * after an upload a request can reach the previous version, and a
 * just-created script's first dispatch can answer 500. The previous version
 * answered for 79 s here, and for 115 s in ManageScriptsClasses (the waits
 * evidence's longest); a full concurrent run went past 99 s here once
 * (2026-12-07). Wait 135 s: the longest measured, plus 20 s.
 */
const reach = (url: string, name: string, marker: string) =>
  ok("GET", `${url}/dispatch/${name}/props`).pipe(
    Effect.flatMap((body: { props: { upload?: string } }) =>
      body.props.upload === marker
        ? Effect.succeed(body)
        : Effect.fail(new StaleProps({ body: JSON.stringify(body) })),
    ),
    Effect.retry({
      while: (e) =>
        e._tag === "StaleProps" ||
        (e._tag === "Unexpected" && (isScriptNotReady(e) || isScriptDeleted(e))),
      schedule: Schedule.max([Schedule.spaced("3 seconds"), Schedule.recurs(45)]),
    }),
  );

const control = (name: string, marker: string) => ({ props: { tenant: name, upload: marker } });

const a = testName("ms-b-a");
const b = testName("ms-b-b");
const c = testName("ms-b-c");

describe.sequential("ManageScripts per-script bindings", () => {
  test.skipIf(!WFP_ENABLED)(
    "create with bindings binds each script to its own bucket, index and var",
    Effect.gen(function* () {
      const { url, vaultA, vaultAJurisdiction, vaultB, indexA } = yield* stack;
      for (const name of [a, b, c]) yield* ok("DELETE", `${url}/scripts/${name}`);

      yield* ok("POST", `${url}/scripts/${a}`, {
        bindings: {
          VAULT: { bucketName: vaultA, jurisdiction: vaultAJurisdiction },
          INDEX: { indexName: indexA },
          JURISDICTION: { text: "eu" },
          CONTROL: control(a, "a1"),
        },
      });
      yield* ok("POST", `${url}/scripts/${b}`, {
        bindings: { VAULT: { bucketName: vaultB }, CONTROL: control(b, "b1") },
      });
      yield* ok("POST", `${url}/scripts/${c}`, { bindings: { CONTROL: control(c, "c1") } });
      for (const [name, marker] of [
        [a, "a1"],
        [b, "b1"],
        [c, "c1"],
      ] as const) {
        yield* reach(url, name, marker);
      }

      // A's bucket is its own: neither B (its own bucket) nor C (the template's) sees A's key.
      yield* ok("GET", `${url}/dispatch/${a}/vault/put/key-a`);
      expect(yield* ok("GET", `${url}/dispatch/${a}/vault/get/key-a`)).toEqual({ found: true });
      expect(yield* ok("GET", `${url}/dispatch/${b}/vault/get/key-a`)).toEqual({ found: false });
      expect(yield* ok("GET", `${url}/dispatch/${c}/vault/get/key-a`)).toEqual({ found: false });
      yield* ok("GET", `${url}/dispatch/${c}/vault/put/key-c`);
      expect(yield* ok("GET", `${url}/dispatch/${a}/vault/get/key-c`)).toEqual({ found: false });

      expect(yield* ok("GET", `${url}/dispatch/${a}/index`)).toEqual({ dimensions: 64 });
      expect(yield* ok("GET", `${url}/dispatch/${b}/index`)).toEqual({ dimensions: 32 });
      expect(yield* ok("GET", `${url}/dispatch/${a}/var`)).toEqual({ jurisdiction: "eu" });
      expect(yield* ok("GET", `${url}/dispatch/${b}/var`)).toEqual({ jurisdiction: "default" });
    }),
    { tags, timeout: 400_000 },
  );

  test.skipIf(!WFP_ENABLED)(
    "update without bindings keeps each script's own, never the template's",
    Effect.gen(function* () {
      const { url } = yield* stack;
      yield* ok("POST", `${url}/scripts/${a}/update`, { bindings: { CONTROL: control(a, "a2") } });
      yield* reach(url, a, "a2");
      expect(yield* ok("GET", `${url}/dispatch/${a}/vault/get/key-a`)).toEqual({ found: true });
      expect(yield* ok("GET", `${url}/dispatch/${a}/index`)).toEqual({ dimensions: 64 });
      expect(yield* ok("GET", `${url}/dispatch/${a}/var`)).toEqual({ jurisdiction: "eu" });

      // C was given none of its own, so it stays on the template's.
      yield* ok("POST", `${url}/scripts/${c}/update`, { bindings: { CONTROL: control(c, "c2") } });
      yield* reach(url, c, "c2");
      expect(yield* ok("GET", `${url}/dispatch/${c}/vault/get/key-c`)).toEqual({ found: true });
      expect(yield* ok("GET", `${url}/dispatch/${c}/var`)).toEqual({ jurisdiction: "default" });
    }),
    { tags, timeout: 400_000 },
  );

  test.provider.skipIf(!WFP_ENABLED)(
    "update with a binding's value left undefined returns the script to the template's",
    () =>
      Effect.gen(function* () {
        const { url, vaultB } = yield* stack;
        const { accountId } = yield* yield* CloudflareEnvironment;
        // B's bucket is its own: C's key, in the template's bucket, isn't in it.
        yield* ok("GET", `${url}/dispatch/${b}/vault/put/key-b`);
        expect(yield* ok("GET", `${url}/dispatch/${b}/vault/get/key-c`)).toEqual({ found: false });

        // JSON has no `undefined`; the platform Worker reads a `null` value as it.
        yield* ok("POST", `${url}/scripts/${b}/update`, {
          bindings: { VAULT: null, CONTROL: control(b, "b2") },
        });
        yield* reach(url, b, "b2");
        // On the template's bucket now: C's key is there, B's isn't.
        expect(yield* ok("GET", `${url}/dispatch/${b}/vault/get/key-c`)).toEqual({ found: true });
        expect(yield* ok("GET", `${url}/dispatch/${b}/vault/get/key-b`)).toEqual({ found: false });
        // Its own bucket is untouched, read out of band.
        const keys = Array.from(
          yield* Stream.runCollect(r2.listObjects.items({ accountId, bucketName: vaultB })),
          (o) => o.key,
        );
        expect(keys).toContain("key-b");
      }),
    { tags, timeout: 400_000 },
  );

  test.skipIf(!WFP_ENABLED)(
    "a binding value for a name the template doesn't declare, or of another kind, is refused",
    Effect.gen(function* () {
      const { url } = yield* stack;
      const undeclared = yield* send("POST", `${url}/scripts/${testName("ms-b-x")}`, {
        bindings: { NOPE: { text: "x" } },
      });
      expect(undeclared.status).toBe(500);
      expect(undeclared.body.message).toContain('"NOPE"');
      const wrongKind = yield* send("POST", `${url}/scripts/${testName("ms-b-y")}`, {
        bindings: { VAULT: { indexName: "x" } },
      });
      expect(wrongKind.status).toBe(500);
      expect(wrongKind.body.message).toContain('"VAULT"');
    }),
    { tags, timeout: 120_000 },
  );

  test.provider.skipIf(!WFP_ENABLED)(
    "a script's own D1 database and KV namespace take its writes, and update keeps them",
    () =>
      Effect.gen(function* () {
        const { url, dbA, kvA } = yield* stack;
        const { accountId } = yield* yield* CloudflareEnvironment;
        const e = testName("ms-b-e");
        const f = testName("ms-b-f");
        for (const name of [e, f]) yield* ok("DELETE", `${url}/scripts/${name}`);
        yield* ok("POST", `${url}/scripts/${e}`, {
          bindings: { DB: { id: dbA }, KV: { namespaceId: kvA }, CONTROL: control(e, "e1") },
        });
        yield* ok("POST", `${url}/scripts/${f}`, { bindings: { CONTROL: control(f, "f1") } });
        yield* reach(url, e, "e1");
        yield* reach(url, f, "f1");
        // A fresh key each run: a write that reached the template's storage must not linger.
        const key = `k${crypto.randomUUID().replaceAll("-", "")}`;
        yield* ok("GET", `${url}/dispatch/${e}/db/put/${key}`);
        yield* ok("GET", `${url}/dispatch/${e}/kv/put/${key}`);
        // Out of band: the write is in e's own database.
        const rows = (yield* d1.queryDatabase({
          accountId,
          databaseId: dbA,
          sql: `SELECT k FROM seen WHERE k = '${key}'`,
        })).result[0]?.results;
        expect(rows).toEqual([{ k: key }]);
        // f binds the template's database and namespace: e's writes never reach them.
        expect(yield* ok("GET", `${url}/dispatch/${f}/db/get/${key}`)).toEqual({ found: false });
        expect(yield* ok("GET", `${url}/dispatch/${f}/kv/get/${key}`)).toEqual({ found: false });
        // An update that gives no DB or KV keeps e's own.
        yield* ok("POST", `${url}/scripts/${e}/update`, {
          bindings: { CONTROL: control(e, "e2") },
        });
        yield* reach(url, e, "e2");
        expect(yield* ok("GET", `${url}/dispatch/${e}/db/get/${key}`)).toEqual({ found: true });
        // KV is eventually consistent (Cloudflare's KV docs): a read may lag a
        // write. Not met in the measured runs; kept for what KV promises.
        const kvFound = yield* ok("GET", `${url}/dispatch/${e}/kv/get/${key}`).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("2 seconds"),
            until: (body: { found: boolean }) => body.found,
            times: 15,
          }),
        );
        expect(kvFound).toEqual({ found: true });
        for (const name of [e, f]) yield* ok("DELETE", `${url}/scripts/${name}`);
      }),
    { tags, timeout: 400_000 },
  );

  test.provider.skipIf(!WFP_ENABLED)(
    "a script's own Artifacts namespace is bound in place of the template's, and update keeps it",
    () =>
      Effect.gen(function* () {
        const { url, namespace, reposTemplate, reposA } = yield* stack;
        const { accountId } = yield* yield* CloudflareEnvironment;
        const r = testName("ms-b-r");
        const s = testName("ms-b-s");
        /**
         * The Artifacts binding a script's settings read returns. Binding a
         * namespace doesn't make it: Cloudflare makes one with its first repo,
         * keeps it after its last, and refuses a deleted one's name minutes
         * later (`Namespace is not active`; measured, 2026-12-01), so the test
         * writes no repo and leaves no namespace.
         */
        const bound = (name: string) =>
          Effect.map(
            wfp.getDispatchNamespaceScriptSetting({
              accountId,
              dispatchNamespace: namespace,
              scriptName: name,
            }),
            (settings) => (settings.bindings ?? []).find((b) => b.name === "REPOS"),
          );
        const own = { name: "REPOS", type: "artifacts", namespace: reposA };
        for (const name of [r, s]) yield* ok("DELETE", `${url}/scripts/${name}`);
        yield* ok("POST", `${url}/scripts/${r}`, {
          bindings: { REPOS: { namespace: reposA }, CONTROL: control(r, "r1") },
        });
        yield* ok("POST", `${url}/scripts/${s}`, { bindings: { CONTROL: control(s, "s1") } });
        yield* reach(url, r, "r1");
        yield* reach(url, s, "s1");
        expect(yield* bound(r)).toEqual(own);
        expect(yield* bound(s)).toEqual({
          name: "REPOS",
          type: "artifacts",
          namespace: reposTemplate,
        });
        // An update that gives no REPOS keeps r's own, and so does one that gives it again.
        yield* ok("POST", `${url}/scripts/${r}/update`, {
          bindings: { CONTROL: control(r, "r2") },
        });
        yield* reach(url, r, "r2");
        expect(yield* bound(r)).toEqual(own);
        yield* ok("POST", `${url}/scripts/${r}/update`, {
          bindings: { REPOS: { namespace: reposA }, CONTROL: control(r, "r3") },
        });
        yield* reach(url, r, "r3");
        expect(yield* bound(r)).toEqual(own);
        for (const name of [r, s]) yield* ok("DELETE", `${url}/scripts/${name}`);
      }),
    { tags, timeout: 400_000 },
  );

  test.provider.skipIf(!WFP_ENABLED)(
    "update refuses a script whose own values can't be read back, rather than give it the template's; given again, it updates",
    () =>
      Effect.gen(function* () {
        const { url, vaultB, namespace } = yield* stack;
        const { accountId } = yield* yield* CloudflareEnvironment;
        const g = testName("ms-b-g");
        yield* ok("DELETE", `${url}/scripts/${g}`);
        yield* ok("POST", `${url}/scripts/${g}`, {
          bindings: { VAULT: { bucketName: vaultB }, CONTROL: control(g, "g1") },
        });
        const where = { accountId, dispatchNamespace: namespace, scriptName: g };
        // A just-created script's settings can answer WorkerHasNoVersions for a moment.
        const settings = yield* wfp.getDispatchNamespaceScriptSetting(where).pipe(
          Effect.retry({
            while: (e) => e._tag === "WorkerHasNoVersions",
            schedule: Schedule.max([Schedule.spaced("2 seconds"), Schedule.recurs(10)]),
          }),
        );
        const original = (settings.bindings ?? []) as {
          name: string;
          type: string;
          text?: string;
        }[];
        // Out of band: rewrite the script's bindings, keeping every other one as it is.
        const rewrite = (
          bindings: { name: string; type: string; text?: string }[],
          change: (binding: { name: string; type: string; text?: string }) => object | undefined,
        ) =>
          wfp.patchDispatchNamespaceScriptSetting({
            ...where,
            settings: {
              bindings: bindings.flatMap((binding) => {
                const changed = change(binding);
                return changed === undefined ? [] : [changed];
              }) as never,
            },
          });
        const record = "ALCHEMY_SCRIPT_BINDINGS";

        // The record of its own values unreadable.
        yield* rewrite(original, (b) =>
          b.name === record
            ? { type: "plain_text", name: b.name, text: "{not json" }
            : { type: "inherit", name: b.name },
        );
        const unreadable = yield* send("POST", `${url}/scripts/${g}/update`, {});
        expect(unreadable.status).toBe(500);
        expect(unreadable.body._tag).toBe("ScriptBindingsUnreadable");
        // Its values given again, as the refusal says: the update goes ahead.
        const regiven = yield* send("POST", `${url}/scripts/${g}/update`, {
          bindings: { VAULT: { bucketName: vaultB }, CONTROL: control(g, "g2") },
        });
        expect(regiven.status).toBe(200);

        // The record intact, but its own VAULT gone from its settings.
        yield* rewrite(original, (b) =>
          b.name === "VAULT"
            ? undefined
            : b.name === record
              ? { type: "plain_text", name: b.name, text: b.text }
              : { type: "inherit", name: b.name },
        );
        const missing = yield* send("POST", `${url}/scripts/${g}/update`, {});
        expect(missing.status).toBe(500);
        expect(missing.body._tag).toBe("ScriptBindingsUnreadable");
        // VAULT given again: the update goes ahead.
        const vaultGiven = yield* send("POST", `${url}/scripts/${g}/update`, {
          bindings: { VAULT: { bucketName: vaultB } },
        });
        expect(vaultGiven.status).toBe(200);
        yield* ok("DELETE", `${url}/scripts/${g}`);
      }),
    { tags, timeout: 300_000 },
  );

  test.skipIf(!WFP_ENABLED)(
    "one Worker makes a tenant's bucket and database with one token",
    Effect.gen(function* () {
      const { url } = yield* stack;
      const h = testName("ms-b-h");
      // Each binding's grant on the Worker's one token is its own.
      const bucket = yield* ok("POST", `${url}/vaults/${h}`);
      const database = yield* ok("POST", `${url}/databases/${h}`);
      expect(bucket.name).toBe(h);
      expect(database.name).toBe(h);
      yield* ok("DELETE", `${url}/databases/${h}`);
      yield* ok("DELETE", `${url}/vaults/${h}`);
    }),
    { tags, timeout: 300_000 },
  );

  test.provider.skipIf(!WFP_ENABLED)(
    "a script bound to a bucket R2.WriteStorage made at runtime writes there and only there",
    () =>
      Effect.gen(function* () {
        const { url } = yield* stack;
        const { accountId } = yield* yield* CloudflareEnvironment;
        const d = testName("ms-b-d");
        yield* ok("DELETE", `${url}/scripts/${d}`);
        const bucket = yield* ok("POST", `${url}/vaults/${d}`);
        yield* ok("POST", `${url}/scripts/${d}`, {
          bindings: {
            VAULT: { bucketName: bucket.name, jurisdiction: bucket.jurisdiction },
            CONTROL: control(d, "d1"),
          },
        });
        yield* reach(url, d, "d1");
        yield* ok("GET", `${url}/dispatch/${d}/vault/put/key-d`);
        // The write is in the runtime bucket, read out of band; no other script sees it.
        const keys = Array.from(
          yield* Stream.runCollect(
            r2.listObjects.items({
              accountId,
              bucketName: bucket.name,
              jurisdiction: bucket.jurisdiction,
            }),
          ),
          (o) => o.key,
        );
        expect(keys).toEqual(["key-d"]);
        expect(yield* ok("GET", `${url}/dispatch/${c}/vault/get/key-d`)).toEqual({ found: false });
        yield* ok("DELETE", `${url}/scripts/${d}`);
        // R2 deletes only an empty bucket.
        yield* r2.deleteObject({
          accountId,
          bucketName: bucket.name,
          jurisdiction: bucket.jurisdiction,
          objectName: "key-d",
        });
        yield* ok("DELETE", `${url}/vaults/${d}`);
      }),
    { tags, timeout: 400_000 },
  );
});
