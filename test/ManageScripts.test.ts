import * as Cloudflare from "@alchemy.run/cloudflare";
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import { describe, expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as accounts from "@distilled.cloud/cloudflare/accounts";
import * as durableObjects from "@distilled.cloud/cloudflare/durable-objects";
import * as wfp from "@distilled.cloud/cloudflare/workers-for-platforms";
import * as Alchemy from "alchemy";
import * as Drift from "alchemy/Drift";
import { isResourceState, State, type ResourceState } from "alchemy/State";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import { MinimumLogLevel } from "effect/References";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as pathe from "pathe";
import ManageScriptsColdWorker from "./fixtures/manage-scripts-cold-worker.ts";
import {
  ManageScriptsNs,
  ManageScriptsOtherNs,
  operatorTokenSecretName,
  ScriptsStore,
  Template,
  TemplateCode,
  TemplateRevision,
} from "./fixtures/manage-scripts-shared.ts";
import ManageScriptsTokenWorker from "./fixtures/manage-scripts-token-worker.ts";
import ManageScriptsTwinWorker from "./fixtures/manage-scripts-twin-worker.ts";
import ManageScriptsWorker from "./fixtures/manage-scripts-worker.ts";
import { testName } from "./names.ts";
import { isNotServing as notServing } from "./notServing.ts";
import { testProviders, testState } from "./providers.ts";

/**
 * Live test for `ManageScripts`: a platform Worker creates, updates, lists
 * and deletes user Workers in a dispatch namespace at runtime, from a
 * template Worker the stack deploys into it and records with `Template`.
 * The fixture exposes every client method over HTTP and dispatches to the
 * scripts it creates through the namespace's `Get` binding.
 *
 * Workers for Platforms is a paid add-on. The standing test account is
 * entitled, so this runs live by default; set `CLOUDFLARE_TEST_WFP=0` to skip
 * the suite skip-clean on a non-entitled account.
 */
const WFP_ENABLED = process.env.CLOUDFLARE_TEST_WFP !== "0";

/**
 * A platform Worker's previous version answers for up to 115 s after a
 * redeploy (measured), past the speed doctrine's bound, so the cases that
 * redeploy it and wait that out run when `CLOUDFLARE_TEST_WFP_REDEPLOY=1`.
 */
const REDEPLOY_ENABLED = !!process.env.CLOUDFLARE_TEST_WFP_REDEPLOY;

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: testProviders(),
  state: testState(),
});

const HOOK_TIMEOUT = 300_000;
const TEST_TIMEOUT = 180_000;
const REDEPLOY_TIMEOUT = 300_000;

const tags = [
  "provider:cloudflare",
  "provider:cloudflare:worker",
  "provider:cloudflare:workersforplatforms",
  "live",
];

const logLevel = Effect.provideService(MinimumLogLevel, process.env.DEBUG ? "Debug" : "Info");

const Stack = Alchemy.Stack(
  "wfpt-tpl-manage-scripts",
  { providers: testProviders(), state: testState() },
  Effect.gen(function* () {
    const namespace = yield* ManageScriptsNs;
    const otherNamespace = yield* ManageScriptsOtherNs;
    const template = yield* Template;
    const platform = yield* ManageScriptsWorker;
    const cold = yield* ManageScriptsColdWorker;
    const twin = yield* ManageScriptsTwinWorker;
    const withToken = yield* ManageScriptsTokenWorker;
    return {
      url: platform.url.as<string>(),
      tokenUrl: withToken.url.as<string>(),
      coldUrl: cold.url.as<string>(),
      twinUrl: twin.url.as<string>(),
      namespace: namespace.name,
      otherNamespace: otherNamespace.name,
      templateName: template.workerName.as<string>(),
      templateEtag: template.etag.as<string>(),
    };
  }),
);

/**
 * The operator's side, deployed first and destroyed last: a `Workers Scripts
 * Write` token, kept in the account's Secrets Store, standing in for one made
 * by hand. {@link ManageScriptsTokenWorker} finds it with `Secret.lookup`.
 */
const OperatorStack = Alchemy.Stack(
  "wfpt-tpl-manage-scripts-operator",
  { providers: testProviders(), state: testState() },
  Effect.gen(function* () {
    const { accountId } = yield* yield* CloudflareEnvironment;
    const token = yield* Cloudflare.ApiToken.AccountApiToken("OperatorScriptsToken", {
      accountId,
      policies: [
        {
          effect: "allow",
          permissionGroups: ["Workers Scripts Write"],
          resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
        },
      ],
    });
    const store = yield* ScriptsStore;
    yield* Cloudflare.SecretsStore.Secret("OperatorScriptsTokenSecret", {
      store,
      name: yield* operatorTokenSecretName,
      value: token.value,
    });
    return {};
  }),
);

/** The stack redeployed with the template at another revision. */
const atRevision = (revision: string) =>
  Stack.pipe(Effect.provideService(TemplateRevision, revision));

/** The stack redeployed with the template at revision 3, running the given code. */
const atCode = (code: "first" | "next") =>
  Stack.pipe(
    Effect.provideService(TemplateRevision, "3"),
    Effect.provideService(TemplateCode, code),
  );

const stack = beforeAll(
  WFP_ENABLED
    ? deploy(OperatorStack).pipe(Effect.andThen(deploy(Stack)))
    : Effect.succeed({
        url: "",
        tokenUrl: "",
        coldUrl: "",
        twinUrl: "",
        namespace: "",
        otherNamespace: "",
        templateName: "",
        templateEtag: "",
      }),
  { timeout: HOOK_TIMEOUT },
);
afterAll.skipIf(!WFP_ENABLED || !!process.env.NO_DESTROY)(
  destroy(Stack).pipe(Effect.andThen(destroy(OperatorStack))),
  { timeout: HOOK_TIMEOUT },
);

/** A deterministic script name, distinct per user and worktree. */
const scriptName = (base: string) => testName(`ms-${base}`);

interface ManagedScript {
  name: string;
  templateVersion: string;
  tags: string[];
  createdOn: string;
  modifiedOn: string;
}

/** An answer the call didn't expect. Nothing retries it but the waits below, each for what it met. */
class Unexpected extends Data.TaggedError("Unexpected")<{ status: number; body: unknown }> {
  override get message() {
    return `${this.status} ${JSON.stringify(this.body)?.slice(0, 400)}`;
  }
}
/** A dispatch that still reaches an earlier upload of the same name. */
class StaleScript extends Data.TaggedError("StaleScript")<{ body: string }> {}

// What each wait below retries was measured.
/** One of Cloudflare's pages for a workers.dev URL that doesn't serve yet (notServing.ts). */
const isNotServing = (res: { status: number; body: unknown }) => notServing(res.status, res.body);
/** A dispatch to a script just created answers 500 until its code is ready. */
const isScriptNotReady = (e: { status: number; body: unknown }) =>
  e.status === 500 &&
  (e.body as { _tag?: string })?._tag === "Defect" &&
  String((e.body as { message?: string }).message).includes("internal error; reference");
/** After a delete, a re-created name can still reach the deleted script. */
const isScriptDeleted = (e: { status: number; body: unknown }) =>
  e.status === 500 &&
  (e.body as { _tag?: string })?._tag === "Defect" &&
  String((e.body as { message?: string }).message).includes("has been deleted via a force-delete");
/** Right after a deploy, a call can reach the platform Worker's previous version. */
const isTemplateChanged = (e: { status: number; body: unknown }) =>
  e.status === 409 && (e.body as { _tag?: string })?._tag === "TemplateChanged";
/** The previous version answers for up to 115 s after a deploy (measured): wait 144 s. */
const previousVersion = { schedule: Schedule.spaced("3 seconds"), times: 48 } as const;
/** An updated or re-created script answers from its previous upload for up to 79 s (measured): wait 100 s. */
const previousUpload = { schedule: Schedule.spaced("2 seconds"), times: 50 } as const;
/** A call that reached the platform Worker's previous version. */
class PreviousVersion extends Data.TaggedError("PreviousVersion")<{ body: string }> {}

/**
 * Read a response's status and JSON body. Cloudflare's 404 page for a URL that
 * doesn't serve yet isn't JSON, so a body that isn't is kept as text.
 */
const readJson = (res: HttpClientResponse.HttpClientResponse) =>
  Effect.gen(function* () {
    const text = yield* res.text;
    const body = yield* Effect.try(() => (text.length > 0 ? JSON.parse(text) : null)).pipe(
      Effect.orElseSucceed(() => text),
    );
    return { status: res.status, body: body as any };
  });

/** One of Cloudflare's pages from a workers.dev URL not yet served everywhere (notServing.ts). */
class NotServing extends Data.TaggedError("NotServing")<{ url: string }> {}

/**
 * Send one request to a platform Worker and read its JSON answer, within 10 s
 * (twice the longest answer measured, so a request that never answers fails).
 * For a while after a deploy any request can meet Cloudflare's 404 page (over
 * 20 s measured on a re-created URL), so that page alone is retried, for up to
 * 90 s, as Alchemy's test/Cloudflare/Utils/Http.ts allows for it.
 */
const callWorker = (
  worker: "url" | "coldUrl" | "twinUrl" | "tokenUrl",
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: { json: unknown } | { text: string },
) =>
  Effect.gen(function* () {
    const url = (yield* stack)[worker];
    const client = yield* HttpClient.HttpClient;
    let request = HttpClientRequest.make(method)(`${url}${path}`);
    if (body && "json" in body) request = HttpClientRequest.bodyJsonUnsafe(request, body.json);
    if (body && "text" in body) request = HttpClientRequest.bodyText(request, body.text);
    return yield* client.execute(request).pipe(
      Effect.flatMap(readJson),
      Effect.timeout("10 seconds"),
      Effect.flatMap((res) =>
        isNotServing(res)
          ? Effect.fail(new NotServing({ url: `${url}${path}` }))
          : Effect.succeed(res),
      ),
      Effect.retry({
        while: (e) => e._tag === "NotServing",
        schedule: Schedule.max([Schedule.spaced("3 seconds"), Schedule.recurs(30)]),
      }),
    );
  });

/** Send one request to the platform Worker every test drives. */
const call = (
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: { json: unknown } | { text: string },
) => callWorker("url", method, path, body);

/** The body of a call that answered 200; any other answer fails, unretried. */
const ok = <E, R>(eff: Effect.Effect<{ status: number; body: any }, E, R>) =>
  eff.pipe(
    Effect.flatMap((res) =>
      res.status === 200
        ? Effect.succeed(res.body)
        : Effect.fail(new Unexpected({ status: res.status, body: res.body })),
    ),
  );

/** A call right after a deploy: only a refusal from the previous version is retried. */
const afterDeploy = <A, E extends { _tag: string }, R>(eff: Effect.Effect<A, E, R>) =>
  eff.pipe(
    Effect.retry({
      while: (e) => e instanceof Unexpected && isTemplateChanged(e),
      schedule: Schedule.max([Schedule.spaced("2 seconds"), Schedule.recurs(20)]),
    }),
  );

/** Dispatch through `prefix` to a script, retrying only the 500 a just-created script answers. */
const dispatchVia = (prefix: "" | "/other", name: string, path: string) =>
  ok(call("GET", `${prefix}/dispatch/${name}/${path}`)).pipe(
    Effect.retry({
      while: (e) => e instanceof Unexpected && isScriptNotReady(e),
      schedule: Schedule.max([Schedule.spaced("3 seconds"), Schedule.recurs(10)]),
    }),
  );

/** Dispatch to a script through the namespace. */
const dispatch = (name: string, path: string) => dispatchVia("", name, path);

const create = (name: string, body: Record<string, unknown> = {}) =>
  call("POST", `/scripts/${name}`, { json: body });

/** A value unique to one upload, to tell it from an earlier script of the same name. */
const uploadMarker = (label: string) => `${label}-${crypto.randomUUID()}`;

/**
 * Wait until a dispatch to `name` reaches the upload whose `TENANT_SECRET` is
 * `marker`. After a delete, a dispatch to the name can still reach the deleted
 * script and its Durable Objects, even once a new script of that name exists
 * (a stale answer, or its "deleted via a force-delete" 500): measured up to
 * 67 s, so wait 84 s.
 */
const reach = (name: string, marker: string) =>
  dispatch(name, "secret").pipe(
    Effect.flatMap((res) =>
      res.secret === marker
        ? Effect.succeed(res)
        : Effect.fail(new StaleScript({ body: JSON.stringify(res) })),
    ),
    Effect.retry({
      while: (e) => e instanceof StaleScript || (e instanceof Unexpected && isScriptDeleted(e)),
      schedule: Schedule.max([Schedule.spaced("2 seconds"), Schedule.recurs(42)]),
    }),
  );

/** Create a script marked with a unique `TENANT_SECRET`, and wait until dispatch reaches it. */
const createAndReach = (name: string, body: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const marker = uploadMarker(name);
    const created = (yield* ok(
      create(name, { ...body, secrets: { TENANT_SECRET: marker } }),
    )) as ManagedScript;
    yield* reach(name, marker);
    return { created, marker };
  });

/** Delete a script so a test starts from no script of that name. */
const ensureDeleted = (name: string) => ok(call("DELETE", `/scripts/${name}`));

/** The script as Cloudflare reports it, read out of band. */
const getScript = (name: string) =>
  Effect.gen(function* () {
    const { accountId } = yield* yield* CloudflareEnvironment;
    const { namespace } = yield* stack;
    const { script } = yield* wfp.getDispatchNamespaceScript({
      accountId,
      dispatchNamespace: namespace,
      scriptName: name,
    });
    return script ?? undefined;
  });

/** The Durable Object namespaces Cloudflare holds for a script in a dispatch namespace, read out of band. */
const durableObjectNamespacesOf = (name: string, inNamespace?: string) =>
  Effect.gen(function* () {
    const { accountId } = yield* yield* CloudflareEnvironment;
    const namespace = inNamespace ?? (yield* stack).namespace;
    const all = yield* Stream.runCollect(
      durableObjects.listNamespaces.items({ accountId, perPage: 1000 }),
    );
    return Array.from(all)
      .filter((ns) => ns.script === name && ns.dispatchNamespace === namespace)
      .map((ns) => ({ id: ns.id, class: ns.class }));
  });

// `ManageScripts` copies a template's `uploadMetadata` and checks its code
// against the template's `etag`, both of which a dispatch-namespace Worker
// records on deploy. A template deployed by an earlier Alchemy has neither,
// and an unchanged template would never redeploy, so the first plan after an
// upgrade updates it once. `read` observes the etag, so code changed outside
// Alchemy is drift, which `alchemy drift` repairs.
test.provider.skipIf(!WFP_ENABLED)(
  "a namespaced Worker records uploadMetadata and etag, and backfills them on the next deploy",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const program = Effect.gen(function* () {
        const namespace = yield* Cloudflare.WorkersForPlatforms.DispatchNamespace("BackfillNs", {
          name: testName("alchemy-wfp-backfill"),
        });
        return yield* Cloudflare.Worker("BackfillTemplate", {
          namespace,
          script: `export default { fetch: () => new Response("ok") };`,
        });
      });

      const first = yield* stack.deploy(program);
      expect(first.uploadMetadata).toMatchObject({
        mainModule: expect.stringMatching(/\.m?js$/),
        compatibilityDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      });
      expect(first.etag).toMatch(/^[0-9a-f]{64}$/);

      const { accountId } = yield* yield* CloudflareEnvironment;
      const at = {
        accountId,
        dispatchNamespace: first.namespace ?? "",
        scriptName: first.workerName,
      };
      const liveEtag = wfp
        .getDispatchNamespaceScript(at)
        .pipe(Effect.map(({ script }) => script?.etag ?? undefined));
      expect(yield* liveEtag).toBe(first.etag);

      // Rewrite the state row the way an earlier Alchemy wrote it.
      const state = yield* yield* State;
      const withAttrs = (attrs: Record<string, unknown>) =>
        Effect.gen(function* () {
          const fqns = yield* state.list({ stack: stack.name, stage: stack.stage });
          const rows = yield* Effect.forEach(fqns, (fqn) =>
            state
              .get({ stack: stack.name, stage: stack.stage, fqn })
              .pipe(Effect.map((row) => ({ fqn, row }))),
          );
          const template = rows.find(
            (r): r is { fqn: string; row: ResourceState } =>
              isResourceState(r.row) && r.row.logicalId === "BackfillTemplate",
          );
          expect(template?.row.logicalId).toBe("BackfillTemplate");
          if (!template) return;
          yield* state.set({
            stack: stack.name,
            stage: stack.stage,
            fqn: template.fqn,
            value: { ...template.row, attr: { ...template.row.attr, ...attrs } },
          });
        });
      const planned = Effect.map(
        stack.plan(program),
        (plan) =>
          Object.values(plan.resources).find(
            (node) => node.resource.LogicalId === "BackfillTemplate",
          )?.action,
      );

      // No uploadMetadata (an Alchemy before ManageScripts).
      yield* withAttrs({ uploadMetadata: undefined, etag: undefined });
      expect(yield* planned).toBe("update");
      const second = yield* stack.deploy(program);
      expect(second.uploadMetadata).toEqual(first.uploadMetadata);
      expect(second.etag).toBe(first.etag);

      // uploadMetadata but no etag.
      yield* withAttrs({ etag: undefined });
      expect(yield* planned).toBe("update");
      const third = yield* stack.deploy(program);
      expect(third.etag).toBe(first.etag);

      const templateDrift = Effect.map(
        Drift.detect({ name: stack.name, stage: stack.stage }),
        (result) => Object.values(result.resources).find((r) => r.logicalId === "BackfillTemplate"),
      );
      expect((yield* templateDrift)?.action).toBe("unchanged");

      // Code changed outside Alchemy: other code through the content upload,
      // which keeps the script's settings, bindings and tags.
      yield* wfp.putDispatchNamespaceScriptContent({
        ...at,
        metadata: { mainModule: first.uploadMetadata?.mainModule ?? "worker.js" },
        files: [
          new File(
            [`export default { fetch: () => new Response("changed") };`],
            first.uploadMetadata?.mainModule ?? "worker.js",
            { type: "application/javascript+module" },
          ),
        ],
      });
      // The live etag can lag the upload for a moment (round 3).
      const changed = yield* liveEtag.pipe(
        Effect.repeat({
          schedule: Schedule.spaced("2 seconds"),
          until: (etag) => etag !== first.etag,
          times: 10,
        }),
      );
      expect(changed).not.toBe(first.etag);
      const drifted = yield* templateDrift;
      expect(drifted?.action).toBe("drifted");
      expect(drifted?.attr?.etag).toBe(changed);

      yield* Drift.repair({ name: stack.name, stage: stack.stage });
      expect(
        yield* liveEtag.pipe(
          Effect.repeat({
            schedule: Schedule.spaced("2 seconds"),
            until: (etag) => etag === first.etag,
            times: 10,
          }),
        ),
      ).toBe(first.etag);

      yield* stack.destroy();
    }).pipe(logLevel),
  { tags, timeout: REDEPLOY_TIMEOUT },
);

// An assets-only Worker has no module of its own: whether Cloudflare gives it
// an etag decides whether its plans settle, since a namespaced Worker without
// one updates to record it.
test.provider.skipIf(!WFP_ENABLED)(
  "an assets-only Worker in a dispatch namespace settles to a noop plan",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const program = Effect.gen(function* () {
        const namespace = yield* Cloudflare.WorkersForPlatforms.DispatchNamespace("AssetsOnlyNs", {
          name: testName("alchemy-wfp-assets-only"),
        });
        return yield* Cloudflare.Worker("AssetsOnlyUser", {
          namespace,
          assets: { directory: pathe.resolve(import.meta.dirname, "fixtures/assets-config") },
        });
      });
      const deployed = yield* stack.deploy(program);
      // Measured: Cloudflare gives an assets-only upload an empty etag, not none.
      yield* Effect.logInfo(`assets-only Worker etag: ${JSON.stringify(deployed.etag)}`);
      const planned = yield* stack.plan(program);
      const action = Object.values(planned.resources).find(
        (node) => node.resource.LogicalId === "AssetsOnlyUser",
      )?.action;
      expect(action).toBe("noop");
      yield* stack.destroy();
    }).pipe(logLevel),
  { tags, timeout: REDEPLOY_TIMEOUT },
);

describe.sequential("ManageScripts", () => {
  test.provider.skipIf(!WFP_ENABLED)(
    "create serves requests and owns its DO",
    () =>
      Effect.gen(function* () {
        const a = scriptName("a");
        yield* ensureDeleted(a);

        const { created } = yield* createAndReach(a, {
          tags: ["plan:pro"],
          bindings: { ECHO: { props: { tenant: a } } },
        });
        expect(created.name).toBe(a);
        expect(created.tags).toEqual(["plan:pro"]);
        expect(created.templateVersion).toMatch(/^[0-9a-f]{16}$/);
        // The client answers the version it gives a copy.
        expect((yield* ok(call("GET", "/template-version"))).templateVersion).toBe(
          created.templateVersion,
        );

        expect((yield* dispatch(a, "revision")).revision).toBe("1");
        expect((yield* dispatch(a, "counter")).count).toBe(1);
        expect((yield* dispatch(a, "counter")).count).toBe(2);
        // Per-instance props replace the template's deploy-time props.
        expect((yield* dispatch(a, "props")).props).toEqual({ tenant: a });

        // Cloudflare holds a script of that name in the namespace, apart from the template.
        const script = yield* getScript(a);
        expect(script?.id).toBe(a);
      }).pipe(logLevel),
    { tags, timeout: REDEPLOY_TIMEOUT },
  );

  test.skipIf(!WFP_ENABLED)(
    "create of an existing name fails typed",
    Effect.gen(function* () {
      const a = scriptName("a");
      const again = yield* create(a);
      expect(again.status).toBe(409);
      expect(again.body._tag).toBe("ScriptAlreadyExists");

      // The template's own name is taken too.
      const { templateName } = yield* stack;
      const template = yield* create(templateName);
      expect(template.body._tag).toBe("ScriptAlreadyExists");
    }).pipe(logLevel),
    { tags, timeout: TEST_TIMEOUT },
  );

  test.skipIf(!WFP_ENABLED)(
    "get of a missing name is undefined",
    Effect.gen(function* () {
      expect(yield* ok(call("GET", `/scripts/${scriptName("missing")}`))).toBeNull();
      // The template isn't a script this client created.
      const { templateName } = yield* stack;
      expect(yield* ok(call("GET", `/scripts/${templateName}`))).toBeNull();

      const a = yield* ok(call("GET", `/scripts/${scriptName("a")}`));
      expect(a.name).toBe(scriptName("a"));
      expect(a.tags).toEqual(["plan:pro"]);
    }).pipe(logLevel),
    { tags, timeout: TEST_TIMEOUT },
  );

  test.provider.skipIf(!WFP_ENABLED)(
    "delete of a missing name succeeds",
    () =>
      Effect.gen(function* () {
        const res = yield* call("DELETE", `/scripts/${scriptName("missing")}`);
        expect(res.status).toBe(200);
        // Deleting the template's name leaves the template alone.
        const { templateName } = yield* stack;
        expect((yield* call("DELETE", `/scripts/${templateName}`)).status).toBe(200);
        expect((yield* getScript(templateName))?.id).toBe(templateName);
      }).pipe(logLevel),
    { tags, timeout: TEST_TIMEOUT },
  );

  test.skipIf(!WFP_ENABLED)(
    "setTags refuses more tags than a script can carry",
    Effect.gen(function* () {
      const a = scriptName("a");
      // Cloudflare allows 10 tags per script and the binding keeps 2, so 8
      // are the script's own and a 9th is refused before the API call.
      const eight = ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"];
      const accepted = yield* call("PUT", `/scripts/${a}/tags`, { json: eight });
      expect(accepted.status).toBe(200);
      expect((yield* ok(call("GET", `/scripts/${a}`))).tags).toEqual(eight);
      yield* ok(call("PUT", `/scripts/${a}/tags`, { json: ["plan:pro"] }));
      const tooMany = yield* call("PUT", `/scripts/${a}/tags`, {
        json: [...eight, "t9"],
      });
      expect(tooMany.status).toBe(400);
      expect(tooMany.body._tag).toBe("InvalidTags");
      // Alchemy's tags and the library's are its own: a caller can't set them.
      for (const reserved of ["alchemy:id:x", "wfp-templates:template-version:x"]) {
        const refused = yield* call("PUT", `/scripts/${a}/tags`, { json: [reserved] });
        expect(refused.status).toBe(400);
        expect(refused.body._tag).toBe("InvalidTags");
      }
      const missing = yield* call("PUT", `/scripts/${scriptName("missing")}/tags`, {
        json: ["t1"],
      });
      expect(missing.body._tag).toBe("ScriptNotFound");
    }).pipe(logLevel),
    { tags, timeout: TEST_TIMEOUT },
  );

  test.skipIf(!WFP_ENABLED)(
    "list filters by tag",
    Effect.gen(function* () {
      const c = scriptName("c");
      const d = scriptName("d");
      yield* ensureDeleted(c);
      yield* ensureDeleted(d);
      yield* ok(create(c, { tags: ["group:x"] }));
      yield* ok(create(d, { tags: ["group:y"] }));

      const names = (scripts: ManagedScript[]) => scripts.map((s) => s.name);
      const x = (yield* ok(call("GET", "/scripts?tag=group:x"))) as ManagedScript[];
      expect(names(x)).toContain(c);
      expect(names(x)).not.toContain(d);

      const all = (yield* ok(call("GET", "/scripts"))) as ManagedScript[];
      expect(names(all)).toEqual(expect.arrayContaining([c, d]));
      const { templateName } = yield* stack;
      expect(names(all)).not.toContain(templateName);

      yield* ensureDeleted(c);
      yield* ensureDeleted(d);
    }).pipe(logLevel),
    { tags, timeout: TEST_TIMEOUT },
  );

  test.provider.skipIf(!WFP_ENABLED)(
    "delete removes DO data",
    () =>
      Effect.gen(function* () {
        const e = scriptName("e");
        yield* ensureDeleted(e);
        yield* createAndReach(e);
        expect((yield* dispatch(e, "counter")).count).toBe(1);
        expect((yield* dispatch(e, "counter")).count).toBe(2);
        const before = yield* durableObjectNamespacesOf(e);
        expect(before.map((ns) => ns.class)).toEqual(["Counter"]);

        yield* ok(call("DELETE", `/scripts/${e}`));
        expect(yield* getScript(e)).toBeUndefined();
        // Deleting the script deletes its Durable Object namespace.
        expect(yield* durableObjectNamespacesOf(e)).toEqual([]);

        // The new script of that name gets a new Durable Object namespace.
        yield* createAndReach(e);
        const after = yield* durableObjectNamespacesOf(e);
        expect(after.map((ns) => ns.class)).toEqual(["Counter"]);
        expect(after[0]?.id).not.toBe(before[0]?.id);
        expect((yield* dispatch(e, "counter")).count).toBe(1);
        yield* ensureDeleted(e);
      }).pipe(logLevel),
    { tags, timeout: REDEPLOY_TIMEOUT },
  );

  test.skipIf(!WFP_ENABLED)(
    "tenant env carries no management token",
    Effect.gen(function* () {
      const a = scriptName("a");
      const platform = (yield* ok(call("GET", "/env"))).keys as string[];
      const script = (yield* dispatch(a, "env")).keys as string[];
      // The platform Worker holds the token, so the check below can see one.
      expect(platform.some((key) => /token/i.test(key))).toBe(true);
      expect(script.filter((key) => /token/i.test(key))).toEqual([]);
      // No binding of the platform Worker reaches the script, apart from
      // Alchemy's runtime variables, which every Worker has.
      const leaked = script.filter((key) => platform.includes(key) && !key.startsWith("ALCHEMY_"));
      expect(leaked).toEqual([]);
      expect(script).toEqual(expect.arrayContaining(["COUNTER", "ECHO", "REVISION"]));
    }).pipe(logLevel),
    { tags, timeout: TEST_TIMEOUT },
  );

  test.provider.skipIf(!WFP_ENABLED)(
    "a token from the Secrets Store manages scripts, and the deploy creates none",
    (stack) =>
      Effect.gen(function* () {
        const name = scriptName("token");
        const viaToken = (
          method: "GET" | "POST" | "DELETE",
          path: string,
          body?: { json: unknown },
        ) => callWorker("tokenUrl", method, path, body);
        yield* ok(viaToken("DELETE", `/scripts/${name}`));

        const created = (yield* ok(
          viaToken("POST", `/scripts/${name}`, { json: { tags: ["plan:pro"] } }),
        )) as ManagedScript;
        expect(created.name).toBe(name);
        // A listing right after a create can miss the new script for a moment (round 3).
        const listed = (yield* ok(viaToken("GET", "/scripts")).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("2 seconds"),
            until: (scripts: ManagedScript[]) => scripts.some((script) => script.name === name),
            times: 10,
          }),
        )) as ManagedScript[];
        expect(listed.map((script) => script.name)).toContain(name);
        yield* ok(viaToken("DELETE", `/scripts/${name}`));
        expect(yield* ok(viaToken("GET", `/scripts/${name}`))).toBeNull();

        // The deploy minted a token for the platform Worker without `token`, and
        // none for the one with it: the stack's state holds no token of its.
        // (A `test.provider` test's own `State` is a scratch store; the
        // suite's stack lives in `testState()`.)
        const where = { stack: "wfpt-tpl-manage-scripts", stage: stack.stage };
        const rows = yield* Effect.gen(function* () {
          const state = yield* yield* State;
          return yield* Effect.forEach(yield* state.list(where), (fqn) =>
            state.get({ ...where, fqn }),
          );
        }).pipe(Effect.provide(testState()));
        const tokens = rows.filter(
          (row): row is ResourceState =>
            isResourceState(row) && row.resourceType === "Cloudflare.ApiToken.AccountApiToken",
        );
        expect(tokens.map((row) => row.logicalId).sort()).toEqual([
          "ManageScriptsColdWorkerToken",
          "ManageScriptsTwinWorkerToken",
          "ManageScriptsWorkerToken",
        ]);
        // And the platform Worker's token is a real one on the account.
        const { accountId } = yield* yield* CloudflareEnvironment;
        const live = Array.from(
          yield* Stream.runCollect(accounts.listTokens.items({ accountId })),
          (token) => token.id,
        );
        const minted = tokens.find((row) => row.logicalId === "ManageScriptsWorkerToken");
        expect(live).toContain((minted?.attr as { tokenId?: string } | undefined)?.tokenId);
      }).pipe(logLevel),
    { tags, timeout: TEST_TIMEOUT },
  );

  test.provider.skipIf(!WFP_ENABLED)(
    "update sets the secrets it is given with its upload, and keeps the others",
    () =>
      Effect.gen(function* () {
        const s = scriptName("secrets");
        yield* ensureDeleted(s);
        const first = uploadMarker("first");
        yield* ok(create(s, { secrets: { TENANT_SECRET: first, KEPT_SECRET: "kept" } }));
        yield* reach(s, first);
        expect(yield* dispatch(s, "secrets")).toEqual({ tenant: first, kept: "kept", added: null });

        // One name is kept by `keepBindings` and uploaded too: the upload's value wins.
        const second = uploadMarker("second");
        yield* ok(
          call("POST", `/scripts/${s}/update`, {
            json: { secrets: { TENANT_SECRET: second, ADDED_SECRET: "added" } },
          }),
        );
        yield* reach(s, second);
        const set = { tenant: second, kept: "kept", added: "added" };
        expect(yield* dispatch(s, "secrets")).toEqual(set);

        const before = yield* getScript(s);
        yield* ok(call("POST", `/scripts/${s}/update`, { json: {} }));
        expect((yield* getScript(s))?.modifiedOn).not.toBe(before?.modifiedOn);
        expect(yield* dispatch(s, "secrets")).toEqual(set);

        yield* ensureDeleted(s);
      }).pipe(logLevel),
    { tags, timeout: TEST_TIMEOUT },
  );

  test.skipIf(!WFP_ENABLED || !REDEPLOY_ENABLED)(
    "update keeps secrets and tags",
    Effect.gen(function* () {
      const b = scriptName("b");
      yield* ensureDeleted(b);
      const { created, marker: first } = yield* createAndReach(b, { tags: ["plan:free"] });
      expect((yield* dispatch(b, "secret")).secret).toBe(first);

      const second = uploadMarker("second");
      yield* ok(call("PUT", `/scripts/${b}/secrets/TENANT_SECRET`, { text: second }));
      yield* ok(call("PUT", `/scripts/${b}/tags`, { json: ["plan:pro", "region:eu"] }));

      yield* deploy(atRevision("2"));

      // For a few seconds after the deploy, a call can still reach the
      // platform Worker's previous version, which holds the previous template.
      const updated = (yield* afterDeploy(
        ok(
          call("POST", `/scripts/${b}/update`, {
            json: { bindings: { ECHO: { props: { tenant: b } } } },
          }),
        ),
      ).pipe(
        Effect.repeat({
          ...previousVersion,
          until: (script: ManagedScript) => script.templateVersion !== created.templateVersion,
        }),
      )) as ManagedScript;
      expect(updated.templateVersion).not.toBe(created.templateVersion);
      expect(updated.tags).toEqual(["plan:pro", "region:eu"]);

      const revision = yield* dispatch(b, "revision").pipe(
        Effect.repeat({ ...previousUpload, until: (res) => res.revision === "2" }),
      );
      expect(revision.revision).toBe("2");
      expect((yield* dispatch(b, "secret")).secret).toBe(second);
      expect((yield* dispatch(b, "props")).props).toEqual({ tenant: b });

      const read = (yield* ok(call("GET", `/scripts/${b}`))) as ManagedScript;
      expect(read.tags).toEqual(["plan:pro", "region:eu"]);
      expect(read.templateVersion).toBe(updated.templateVersion);

      const missing = yield* call("POST", `/scripts/${scriptName("missing")}/update`, {
        json: {},
      });
      expect(missing.body._tag).toBe("ScriptNotFound");
    }).pipe(logLevel),
    { tags, timeout: REDEPLOY_TIMEOUT },
  );

  test.skipIf(!WFP_ENABLED || !REDEPLOY_ENABLED)(
    "platform redeploy leaves runtime scripts alone",
    Effect.gen(function* () {
      const a = scriptName("a");
      const b = scriptName("b");
      const before = (yield* ok(call("GET", `/scripts/${a}`))) as ManagedScript;
      const count = (yield* dispatch(a, "counter")).count as number;

      yield* deploy(atRevision("3"));

      const after = (yield* ok(call("GET", `/scripts/${a}`))) as ManagedScript;
      expect(after.templateVersion).toBe(before.templateVersion);

      // A rollout finds the copies on another template by comparing versions:
      // the client answers revision 3's, and both copies are on an older one.
      // Right after the deploy, a call can reach the previous version.
      const bVersion = ((yield* ok(call("GET", `/scripts/${b}`))) as ManagedScript).templateVersion;
      const { templateVersion: current } = (yield* ok(call("GET", "/template-version")).pipe(
        Effect.repeat({
          ...previousVersion,
          until: (res) =>
            res.templateVersion !== before.templateVersion && res.templateVersion !== bVersion,
        }),
      )) as { templateVersion: string };
      const behind = ((yield* ok(call("GET", "/scripts"))) as ManagedScript[])
        .filter((script) => script.templateVersion !== current)
        .map((script) => script.name);
      expect(behind).toEqual(expect.arrayContaining([a, b]));
      expect(after.modifiedOn).toBe(before.modifiedOn);
      expect((yield* dispatch(a, "revision")).revision).toBe("1");
      expect((yield* dispatch(b, "revision")).revision).toBe("2");
      expect((yield* dispatch(a, "counter")).count).toBe(count + 1);

      yield* ensureDeleted(a);
      yield* ensureDeleted(b);
    }).pipe(logLevel),
    { tags, timeout: REDEPLOY_TIMEOUT },
  );
  test.provider.skipIf(!WFP_ENABLED)(
    "copies a template from another namespace",
    () =>
      Effect.gen(function* () {
        const { otherNamespace } = yield* stack;
        const { accountId } = yield* yield* CloudflareEnvironment;
        const o = scriptName("o");
        yield* ok(call("DELETE", `/other/scripts/${o}`));

        const created = (yield* ok(
          call("POST", `/other/scripts/${o}`, { json: {} }),
        )) as ManagedScript;
        expect(created.name).toBe(o);
        expect((yield* dispatchVia("/other", o, "counter")).count).toBe(1);

        const { script } = yield* wfp.getDispatchNamespaceScript({
          accountId,
          dispatchNamespace: otherNamespace,
          scriptName: o,
        });
        expect(script?.id).toBe(o);
        expect(yield* getScript(o)).toBeUndefined();
        expect(yield* durableObjectNamespacesOf(o, otherNamespace)).toEqual([
          expect.objectContaining({ class: "Counter" }),
        ]);
        expect(yield* durableObjectNamespacesOf(o)).toEqual([]);

        yield* ok(call("DELETE", `/other/scripts/${o}`));
        expect(yield* durableObjectNamespacesOf(o, otherNamespace)).toEqual([]);
      }).pipe(logLevel),
    { tags, timeout: TEST_TIMEOUT },
  );

  test.provider.skipIf(!WFP_ENABLED)(
    "create refuses a name Cloudflare would route elsewhere, and no method touches its prefix",
    () =>
      Effect.gen(function* () {
        const x = scriptName("q");
        yield* ensureDeleted(x);
        const { marker } = yield* createAndReach(x);
        const path = (name: string) => `/scripts/${encodeURIComponent(name)}`;

        // Cloudflare decodes a script's path twice: `?` starts a query, `%41`
        // becomes `A`, a newline has no route, and a script named with `/`
        // has no secrets or tags route.
        for (const name of [`${x}?y`, `${x}%41`, `${x}\n`, `${x}/y`]) {
          const refused = yield* call("POST", path(name), { json: {} });
          expect(refused.status).toBe(400);
          expect(refused.body._tag).toBe("InvalidScriptName");
        }

        // `.` and `..` are path segments a URL resolves away: no script has
        // either name, and every method treats it as absent.
        for (const name of [".", ".."]) {
          const named = `/scripts?name=${encodeURIComponent(name)}`;
          const refused = yield* call("POST", named, { json: {} });
          expect(refused.status).toBe(400);
          expect(refused.body._tag).toBe("InvalidScriptName");
          expect((yield* call("GET", named)).body).toBeNull();
          expect((yield* call("DELETE", named)).status).toBe(200);
        }

        // `x?y` would reach `x`: every method treats it as absent instead.
        const q = `${x}?y`;
        expect((yield* call("GET", path(q))).body).toBeNull();
        const tagged = yield* call("PUT", `${path(q)}/tags`, { json: ["plan:x"] });
        expect(tagged.body._tag).toBe("ScriptNotFound");
        expect((yield* call("DELETE", path(q))).status).toBe(200);
        expect((yield* getScript(x))?.id).toBe(x);
        expect((yield* dispatch(x, "secret")).secret).toBe(marker);
        expect((yield* ok(call("GET", `/scripts/${x}`))).tags).toEqual([]);
        expect(yield* getScript(`${x}A`)).toBeUndefined();

        yield* ensureDeleted(x);
      }).pipe(logLevel),
    { tags, timeout: TEST_TIMEOUT },
  );

  test.provider.skipIf(!WFP_ENABLED)(
    "a template whose code changed outside Alchemy is refused, never copied",
    () =>
      Effect.gen(function* () {
        const { namespace, templateName, templateEtag } = yield* stack;
        const { accountId } = yield* yield* CloudflareEnvironment;
        const at = { accountId, dispatchNamespace: namespace, scriptName: templateName };
        const warm = scriptName("warm");
        const c1 = scriptName("c1");
        const c2 = scriptName("c2");
        for (const name of [warm, c1, c2]) yield* ensureDeleted(name);

        // The main Worker downloads the template's code once before it changes.
        yield* createAndReach(warm);

        // The template's code as deployed, its parts re-typed for an upload.
        const content = yield* wfp.getDispatchNamespaceScriptContent(at);
        const chunks = Array.from(yield* Stream.runCollect(content.body));
        const form = yield* Effect.promise(() =>
          new Response(new Blob(chunks as BlobPart[]), {
            headers: { "content-type": content.contentType ?? "" },
          }).formData(),
        );
        const parts = yield* Effect.promise(() =>
          Promise.all(
            [...form.entries()].map(async ([name, value]) => ({
              name,
              text: await new Blob([value]).text(),
            })),
          ),
        );
        const asFiles = (list: { name: string; text: string }[]) =>
          list.map(
            ({ name, text }) =>
              new File([text], name, {
                type: name.endsWith(".map")
                  ? "application/source-map"
                  : "application/javascript+module",
              }),
          );
        const upload = (list: { name: string; text: string }[]) =>
          wfp
            .putDispatchNamespaceScriptContent({
              ...at,
              metadata: { mainModule: content.cfEntrypoint },
              files: asFiles(list),
            })
            .pipe(Effect.map((script) => script.etag ?? undefined));
        // The template's 404 body, in whichever quotes the bundler kept.
        const notFoundBody = /Response\((["'`])template\1/;
        expect(parts.some(({ text }) => notFoundBody.test(text))).toBe(true);

        // Whatever fails below, the template gets its deployed code back.
        yield* Effect.gen(function* () {
          // Change the template's code outside Alchemy: same shape, other code.
          const tampered = yield* upload(
            parts.map((part) =>
              part.name === content.cfEntrypoint
                ? { ...part, text: part.text.replace(notFoundBody, "Response($1tampered$1") }
                : part,
            ),
          );
          expect(tampered).not.toBe(templateEtag);

          // A Worker that never downloaded the template refuses it.
          const refused = yield* callWorker("coldUrl", "POST", `/scripts/${c1}`, { json: {} });
          expect(refused.status).toBe(409);
          expect(refused.body._tag).toBe("TemplateChanged");
          expect(yield* getScript(c1)).toBeUndefined();

          // The main Worker copies the code it verified, or refuses: never the changed code.
          const copied = yield* call("POST", `/scripts/${c2}`, { json: {} });
          yield* Effect.logInfo(
            `main Worker after the change: ${copied.status} ${copied.body?._tag ?? "copied"}`,
          );
          if (copied.status === 200) {
            const miss = yield* call("GET", `/dispatch/${c2}/nope`).pipe(
              Effect.repeat({
                schedule: Schedule.spaced("3 seconds"),
                until: (res) => !isScriptNotReady(res),
                times: 10,
              }),
            );
            expect(miss.body).toBe("template");
          } else {
            expect(copied.body._tag).toBe("TemplateChanged");
          }
        }).pipe(
          Effect.ensuring(
            upload(parts).pipe(
              Effect.tap((etag) => Effect.logInfo(`template restored: ${etag}`)),
              Effect.ignore,
            ),
          ),
        );

        // Back to the deployed code: a refusal wasn't cached.
        expect(yield* upload(parts)).toBe(templateEtag);
        yield* ok(callWorker("coldUrl", "POST", `/scripts/${c1}`, { json: {} }));
        // The deployed code again: the revision of the copy made before the change.
        expect((yield* dispatch(c1, "revision")).revision).toBe(
          (yield* dispatch(warm, "revision")).revision,
        );

        for (const name of [warm, c1, c2]) yield* ensureDeleted(name);
      }).pipe(logLevel),
    { tags, timeout: TEST_TIMEOUT },
  );

  test.provider.skipIf(!WFP_ENABLED)(
    "a template of the same name in another namespace makes scripts that aren't this binding's",
    () =>
      Effect.gen(function* () {
        const t = scriptName("twin");
        const twin = (method: "GET" | "POST" | "DELETE", path: string, body?: { json: unknown }) =>
          callWorker("twinUrl", method, path, body);
        yield* ensureDeleted(t);
        yield* ok(twin("DELETE", `/scripts/${t}`));

        // The twin platform copies its own template, of the same name, into this namespace.
        const created = (yield* ok(twin("POST", `/scripts/${t}`, { json: {} }))) as ManagedScript;
        expect(created.name).toBe(t);
        expect((yield* dispatch(t, "revision")).revision).toBe("twin");

        // To this binding the script isn't one of its own: absent, unlisted, untouched.
        expect(yield* ok(call("GET", `/scripts/${t}`))).toBeNull();
        const listed = (yield* ok(call("GET", "/scripts"))) as ManagedScript[];
        expect(listed.map((s) => s.name)).not.toContain(t);
        const updated = yield* call("POST", `/scripts/${t}/update`, { json: {} });
        expect(updated.body._tag).toBe("ScriptNotFound");
        yield* ok(call("DELETE", `/scripts/${t}`));
        expect((yield* getScript(t))?.id).toBe(t);

        // The twin's binding owns it.
        expect(((yield* ok(twin("GET", `/scripts/${t}`))) as ManagedScript).name).toBe(t);
        yield* ok(twin("DELETE", `/scripts/${t}`));
        expect(yield* getScript(t)).toBeUndefined();
      }).pipe(logLevel),
    { tags, timeout: TEST_TIMEOUT },
  );

  test.provider.skipIf(!WFP_ENABLED)(
    "create of a name another namespace holds with the template's Durable Objects fails typed",
    () =>
      Effect.gen(function* () {
        const { otherNamespace } = yield* stack;
        const { accountId } = yield* yield* CloudflareEnvironment;
        const n = scriptName("dup");
        yield* ok(call("DELETE", `/other/scripts/${n}`));
        yield* ensureDeleted(n);
        yield* ok(create(n));

        // Cloudflare names a Durable Object namespace after its script and
        // class, across the account: a copy of the same name in the other
        // namespace would need `<name>_Counter` again.
        const again = yield* call("POST", `/other/scripts/${n}`, { json: {} });
        expect(again.status).toBe(409);
        expect(again.body._tag).toBe("ScriptAlreadyExists");
        expect(again.body.message).toContain("Durable Object");
        const { script } = yield* wfp.getDispatchNamespaceScript({
          accountId,
          dispatchNamespace: otherNamespace,
          scriptName: n,
        });
        expect(script ?? undefined).toBeUndefined();

        yield* ensureDeleted(n);
      }).pipe(logLevel),
    { tags, timeout: TEST_TIMEOUT },
  );

  // Last: every test before it reads the template's etag from the first deploy.
  test.provider.skipIf(!WFP_ENABLED || !REDEPLOY_ENABLED)(
    "a template whose code changed rolls out its new code",
    () =>
      Effect.gen(function* () {
        const old = scriptName("code-old");
        const fresh = scriptName("code-new");
        for (const name of [old, fresh]) yield* ensureDeleted(name);

        // Revision 3 with the first code: the next deploy changes the code alone.
        const first = yield* deploy(atCode("first"));
        const { created } = yield* afterDeploy(createAndReach(old));
        expect((yield* dispatch(old, "code")).code).toBe("first");
        expect((yield* getScript(old))?.etag).toBe(first.templateEtag);

        const next = yield* deploy(atCode("next"));
        expect(next.templateEtag).not.toBe(first.templateEtag);

        // For a few seconds after the deploy, a call can reach the platform
        // Worker's previous version: a cold isolate refuses with TemplateChanged,
        // a warm one copies the previous template whole. Retry until a call
        // reaches the new version, counting the refusals.
        const refusals: string[] = [];
        const onNewTemplate = (
          send: Effect.Effect<{ status: number; body: any }, unknown, any>,
          previous: (script: ManagedScript) => Effect.Effect<void, unknown, any>,
        ) =>
          Effect.gen(function* () {
            const res = yield* send;
            if (res.body?._tag === "TemplateChanged") refusals.push(res.body.message);
            if (res.status === 200 && res.body.templateVersion !== created.templateVersion) {
              return res.body as ManagedScript;
            }
            if (res.status === 200) yield* previous(res.body as ManagedScript);
            if (res.status !== 200 && !isTemplateChanged(res)) {
              return yield* new Unexpected({ status: res.status, body: res.body });
            }
            return yield* new PreviousVersion({ body: JSON.stringify(res.body) });
          }).pipe(
            Effect.retry({
              while: (e) => e instanceof PreviousVersion,
              schedule: Schedule.max([Schedule.spaced("3 seconds"), Schedule.recurs(48)]),
            }),
          );

        const updated = yield* onNewTemplate(
          call("POST", `/scripts/${old}/update`, { json: {} }),
          () => Effect.void,
        );
        // A create that the previous version served made the previous code:
        // delete it and create again.
        const createdNew = yield* onNewTemplate(create(fresh), () => ensureDeleted(fresh));
        expect(createdNew.templateVersion).toBe(updated.templateVersion);
        // A change to the template's code alone changes the version too.
        const current = yield* ok(call("GET", "/template-version")).pipe(
          Effect.repeat({
            ...previousVersion,
            until: (res) => res.templateVersion !== created.templateVersion,
          }),
        );
        expect(current.templateVersion).toBe(updated.templateVersion);
        yield* Effect.logInfo(
          `TemplateChanged while the new version rolled out: ${refusals.length}${refusals.length ? ` (${refusals[0]})` : ""}`,
        );

        // Both copies run the new code: Cloudflare's etag hashes a script's code.
        for (const name of [old, fresh]) {
          const served = yield* dispatch(name, "code").pipe(
            Effect.repeat({ ...previousUpload, until: (res) => res.code === "next" }),
          );
          expect(served.code).toBe("next");
          expect((yield* getScript(name))?.etag).toBe(next.templateEtag);
        }
        expect((yield* dispatch(old, "revision")).revision).toBe("3");

        for (const name of [old, fresh]) yield* ensureDeleted(name);
      }).pipe(logLevel),
    { tags, timeout: REDEPLOY_TIMEOUT },
  );
});
