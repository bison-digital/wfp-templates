import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as wfp from "@distilled.cloud/cloudflare/workers-for-platforms";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as WfpTemplates from "../src/index.ts";
import { templateTag } from "../src/internal/templateTag.ts";
import { versionTag } from "../src/internal/templateVersion.ts";
import ChannelsColdPlatform from "./fixtures/manage-scripts-channels-cold.ts";
import ChannelsPlatform from "./fixtures/manage-scripts-channels-platform.ts";
import {
  ChannelsCanary,
  ChannelsNs,
  ChannelsRevision,
  ChannelsStable,
  ChannelsTemplates,
  channelsCanaryName,
  type ChannelsRevisionName,
  type ChannelsTemplateName,
} from "./fixtures/manage-scripts-channels.ts";
import { testName } from "./names.ts";
import { isNotServing as notServing } from "./notServing.ts";
import { testProviders, testState } from "./providers.ts";

/**
 * Live test for one `ManageScripts` client over several templates: a canary
 * `Template` and a stable `PromotedScript` from it, bound as
 * `templates: { stable, canary }`. Each case deploys its own stack: first the
 * templates alone, then, where the templates must hold different builds, the
 * canary at a later revision with a platform Worker made fresh, so no request
 * can reach a previous version of it. Set `CLOUDFLARE_TEST_WFP=0` to skip on
 * an account without Workers for Platforms.
 */
const WFP_ENABLED = process.env.CLOUDFLARE_TEST_WFP !== "0";

const { test } = Test.make({ providers: testProviders(), state: testState() });

const tags = [
  "provider:cloudflare",
  "provider:cloudflare:worker",
  "provider:cloudflare:workersforplatforms",
  "live",
];

const TIMEOUT = 600_000;

/**
 * The stack: the namespace, the canary at `revision`, stable promoted from it
 * (holding the build it has) unless `stable: false`, and, when asked, the
 * platform Worker and a cold one with the same client, over `templates`
 * (`{ stable, canary }` by default).
 */
const program = (options: {
  revision: ChannelsRevisionName;
  platform?: boolean;
  cold?: boolean;
  stable?: boolean;
  templates?: Record<string, ChannelsTemplateName>;
}) =>
  Effect.gen(function* () {
    const namespace = yield* ChannelsNs;
    const canary = yield* ChannelsCanary;
    const stable = options.stable === false ? undefined : yield* ChannelsStable;
    const platform = options.platform ? yield* ChannelsPlatform : undefined;
    const cold = options.cold ? yield* ChannelsColdPlatform : undefined;
    return {
      namespace: namespace.name,
      canary: canary.workerName,
      canaryEtag: canary.etag,
      canaryVersion: WfpTemplates.templateVersion(canary),
      stable: stable?.workerName.as<string>(),
      stableVersion: stable?.templateVersion.as<string>(),
      url: platform?.url.as<string>(),
      coldUrl: cold?.url.as<string>(),
    };
  }).pipe(
    Effect.provideService(ChannelsRevision, options.revision),
    Effect.provideService(
      ChannelsTemplates,
      options.templates ?? { stable: "stable", canary: "canary" },
    ),
  );

/** A copy as the platform answers it. */
interface ManagedScript {
  name: string;
  template: string;
  templateVersion: string;
}

/** The names of a listing, sorted. */
const names = (scripts: ManagedScript[]) => scripts.map((script) => script.name).sort();

/** An answer the call didn't expect. Nothing retries it but the waits below, each for what it met. */
class Unexpected extends Data.TaggedError("Unexpected")<{ status: number; body: any }> {
  override get message() {
    return `${this.status} ${JSON.stringify(this.body)?.slice(0, 600)}`;
  }
}
/** One of Cloudflare's pages from a workers.dev URL not yet served everywhere (notServing.ts). */
class NotServing extends Data.TaggedError("NotServing")<{
  url: string;
  status: number;
  title: string;
}> {
  override get message() {
    return `${this.status} "${this.title}" from ${this.url}`;
  }
}
/** An answer that isn't JSON: not the platform Worker's, since it answers JSON. Not retried. */
class NotJson extends Data.TaggedError("NotJson")<{ url: string; status: number; text: string }> {
  override get message() {
    return `${this.status} from ${this.url}: ${this.text.slice(0, 600)}`;
  }
}

// What each wait below retries was measured.
/** One of Cloudflare's pages for a workers.dev URL that doesn't serve yet (notServing.ts). */
const isNotServing = notServing;

/**
 * One request to a platform Worker within 10 s (twice the longest answer
 * measured): its status and JSON body. Any request can meet one of
 * Cloudflare's not-serving pages for a while after a deploy: up to 90 s
 * (Alchemy's test/Cloudflare/Utils/Http.ts).
 */
const answer = (method: "GET" | "POST" | "DELETE", url: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const res = yield* client.execute(HttpClientRequest.make(method)(url));
    const text = yield* res.text;
    if (isNotServing(res.status, text)) {
      const title = /<title>([^<]*)<\/title>/.exec(text)?.[1]?.trim() ?? "";
      return yield* new NotServing({ url, status: res.status, title });
    }
    const body = yield* Effect.try({
      try: () => JSON.parse(text) as any,
      catch: () => new NotJson({ url, status: res.status, text }),
    });
    return { status: res.status, body };
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.retry({
      while: (e) => e._tag === "NotServing",
      schedule: Schedule.max([Schedule.spaced("3 seconds"), Schedule.recurs(30)]),
    }),
  );

/** The JSON body of a call that answered 200; any other answer fails `Unexpected`, unretried. */
const call = (method: "GET" | "POST" | "DELETE", url: string) =>
  answer(method, url).pipe(
    Effect.flatMap(({ status, body }) =>
      status === 200 ? Effect.succeed(body) : Effect.fail(new Unexpected({ status, body })),
    ),
  );

/**
 * A `create` or `update` that copies a template's code. The content endpoint
 * served a template's previous etag for 84 s after an upload (measured,
 * 2026-12-01, vault Q74), and the platform is fresh, so a `TemplateChanged`
 * here is that window: wait it plus 25%, 3 s × 35 = 105 s.
 */
const copy = (url: string) =>
  call("POST", url).pipe(
    Effect.retry({
      while: (e) => e._tag === "Unexpected" && e.body?._tag === "TemplateChanged",
      schedule: Schedule.max([Schedule.spaced("3 seconds"), Schedule.recurs(35)]),
    }),
  );

/** A script read out of band, or `undefined` when the namespace holds none of that name. */
const readScript = (namespace: string, name: string) =>
  Effect.gen(function* () {
    const { accountId } = yield* yield* CloudflareEnvironment;
    const { script } = yield* wfp.getDispatchNamespaceScript({
      accountId,
      dispatchNamespace: namespace,
      scriptName: name,
    });
    // A missing script can read back as an answer without one, as well as
    // the typed not-found (ManageScripts.test.ts's `getScript` relies on the
    // first).
    return script ?? undefined;
  }).pipe(Effect.catchTag("DispatchNamespaceScriptNotFound", () => Effect.undefined));

/** A script that must exist: its tags and when it was last uploaded. */
const scriptOf = (namespace: string, name: string) =>
  Effect.flatMap(readScript(namespace, name), (script) =>
    script === undefined
      ? Effect.die(new Error(`script ${name} is missing from ${namespace}`))
      : Effect.succeed({ tags: [...(script.tags ?? [])].sort(), modifiedOn: script.modifiedOn }),
  );

/** Whether the namespace holds a script of that name at all. */
const exists = (namespace: string, name: string) =>
  Effect.map(readScript(namespace, name), (script) => script !== undefined);

test.provider.skipIf(!WFP_ENABLED)(
  "copies of each template, each listed by its own",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Stable takes the canary's v1 build; then the canary moves on to v2.
      yield* stack.deploy(program({ revision: "v1" }));
      const out = yield* stack.deploy(program({ revision: "v2", platform: true }));
      const url = out.url!;
      expect(out.stableVersion).not.toBe(out.canaryVersion);
      const a = testName("ch-list-a");
      const b = testName("ch-list-b");

      // A copy of each, carrying its own template's tags.
      expect(yield* copy(`${url}/scripts/${a}?template=stable`)).toMatchObject({
        name: a,
        template: "stable",
        templateVersion: out.stableVersion,
      });
      expect(yield* copy(`${url}/scripts/${b}?template=canary`)).toMatchObject({
        name: b,
        template: "canary",
        templateVersion: out.canaryVersion,
      });
      const aTags = (yield* scriptOf(out.namespace, a)).tags;
      expect(aTags).toContain(yield* templateTag(out.namespace, out.stable!));
      expect(aTags).toContain(versionTag(out.stableVersion!));
      const bTags = (yield* scriptOf(out.namespace, b)).tags;
      expect(bTags).toContain(yield* templateTag(out.namespace, out.canary));
      expect(bTags).toContain(versionTag(out.canaryVersion));

      // Each template lists its own; without one, the client lists both.
      expect(names(yield* call("GET", `${url}/scripts?template=stable`))).toEqual([a]);
      expect(names(yield* call("GET", `${url}/scripts?template=canary`))).toEqual([b]);
      expect(names(yield* call("GET", `${url}/scripts`))).toEqual([a, b].sort());
      expect((yield* call("GET", `${url}/scripts/${a}`)).template).toBe("stable");
      expect((yield* call("GET", `${url}/scripts/${b}`)).template).toBe("canary");

      // Not on a version neither holds: both. Not on stable's: none of stable's.
      expect(names(yield* call("GET", `${url}/scripts?notOnVersion=0000000000000000`))).toEqual(
        [a, b].sort(),
      );
      expect(names(yield* call("GET", `${url}/scripts?notOnVersion=${out.stableVersion}`))).toEqual(
        [b],
      );
      expect(
        names(
          yield* call("GET", `${url}/scripts?template=stable&notOnVersion=${out.stableVersion}`),
        ),
      ).toEqual([]);

      // Each template's version and vars, read from the deploy's record.
      expect((yield* call("GET", `${url}/template-version/stable`)).templateVersion).toBe(
        out.stableVersion,
      );
      expect((yield* call("GET", `${url}/template-version/canary`)).templateVersion).toBe(
        out.canaryVersion,
      );
      const stableVars = yield* call("GET", `${url}/template-vars/stable`);
      const canaryVars = yield* call("GET", `${url}/template-vars/canary`);
      expect(stableVars.CHANNEL).toBe("v1");
      expect(canaryVars.CHANNEL).toBe("v2");
      expect(stableVars).not.toHaveProperty("ALCHEMY_WORKER_NAME");
      expect(canaryVars).not.toHaveProperty("ALCHEMY_WORKER_NAME");

      yield* stack.destroy();
    }),
  { tags, timeout: TIMEOUT },
);

test.provider.skipIf(!WFP_ENABLED)(
  "a template whose code changed outside Alchemy refuses its own copies only",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const out = yield* stack.deploy(program({ revision: "v1", platform: true, cold: true }));
      const url = out.url!;
      const a = testName("ch-changed-a");
      const b = testName("ch-changed-b");
      yield* copy(`${url}/scripts/${a}?template=stable`);
      yield* copy(`${url}/scripts/${b}?template=canary`);

      // The canary's code as deployed, changed outside Alchemy: same modules,
      // another revision.
      const { accountId } = yield* yield* CloudflareEnvironment;
      const at = { accountId, dispatchNamespace: out.namespace, scriptName: out.canary };
      const content = yield* wfp.getDispatchNamespaceScriptContent(at);
      const chunks = Array.from(yield* Stream.runCollect(content.body));
      const form = yield* Effect.promise(() =>
        new Response(new Blob(chunks as BlobPart[]), {
          headers: { "content-type": content.contentType },
        }).formData(),
      );
      const parts = yield* Effect.forEach([...form.entries()], ([part, value]) =>
        Effect.promise(() => new Blob([value]).text()).pipe(
          Effect.map((text) => ({ name: part, text })),
        ),
      );
      // The revision literal, in whichever quotes the upload kept.
      const revisionLiteral = /(["'`])v1\1/;
      expect(parts.some(({ text }) => revisionLiteral.test(text))).toBe(true);
      const changed = yield* wfp.putDispatchNamespaceScriptContent({
        ...at,
        metadata: { mainModule: content.cfEntrypoint },
        files: parts.map(
          ({ name, text }) =>
            new File(
              [name === content.cfEntrypoint ? text.replace(revisionLiteral, "$1changed$1") : text],
              name,
              {
                type: name.endsWith(".map")
                  ? "application/source-map"
                  : "application/javascript+module",
              },
            ),
        ),
      });
      expect(changed.etag).not.toBe(out.canaryEtag);

      // A platform that never downloaded either template: the canary's copy
      // is refused, naming the canary, and the stable's goes on. This is the
      // cold platform's first request: its fresh URL has answered
      // Cloudflare's 404 "Page not found" page for over 4 minutes, its
      // workers.dev setting reading enabled, in 3 of 5 runs (2026-12-07), and served within the
      // wait in the other 2. A longer wait didn't help.
      const refused = yield* answer("POST", `${out.coldUrl}/scripts/${b}/update`);
      expect(refused.status).toBe(500);
      expect(refused.body).toMatchObject({ _tag: "TemplateChanged", templateName: out.canary });
      expect(yield* copy(`${out.coldUrl}/scripts/${a}/update`)).toMatchObject({
        name: a,
        template: "stable",
        templateVersion: out.stableVersion,
      });

      yield* stack.destroy();
    }),
  { tags, timeout: TIMEOUT },
);

test.provider.skipIf(!WFP_ENABLED)(
  "a copy of a template the client doesn't bind is invisible to it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const out = yield* stack.deploy(program({ revision: "v1", platform: true }));
      const url = out.url!;
      const { accountId } = yield* yield* CloudflareEnvironment;
      const foreign = testName("ch-foreign");
      // A copy of a template the client doesn't bind, at the canary's version:
      // the tags a client that binds that template would give it.
      yield* wfp.putDispatchNamespaceScript({
        accountId,
        dispatchNamespace: out.namespace,
        scriptName: foreign,
        metadata: {
          mainModule: "index.mjs",
          compatibilityDate: "2026-08-31",
          tags: [
            yield* templateTag(out.namespace, testName("channels-other")),
            versionTag(out.canaryVersion),
          ],
        },
        files: [
          new File(['export default { fetch: () => new Response("foreign") };'], "index.mjs", {
            type: "application/javascript+module",
          }),
        ],
      });

      expect(yield* call("GET", `${url}/scripts/${foreign}`)).toBeNull();
      for (const query of [
        "",
        "?template=stable",
        "?template=canary",
        "?notOnVersion=0000000000000000",
      ]) {
        expect(names(yield* call("GET", `${url}/scripts${query}`))).not.toContain(foreign);
      }
      const update = yield* answer("POST", `${url}/scripts/${foreign}/update?template=canary`);
      expect(update.status).toBe(500);
      expect(update.body._tag).toBe("ScriptNotFound");
      // A delete of a script the client didn't create leaves it.
      yield* call("DELETE", `${url}/scripts/${foreign}`);
      expect(yield* exists(out.namespace, foreign)).toBe(true);

      yield* wfp.deleteDispatchNamespaceScript({
        accountId,
        dispatchNamespace: out.namespace,
        scriptName: foreign,
        force: true,
      });
      yield* stack.destroy();
    }),
  { tags, timeout: TIMEOUT },
);

test.provider.skipIf(!WFP_ENABLED)(
  "an unknown template key is refused",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const out = yield* stack.deploy(program({ revision: "v1", platform: true }));
      const url = out.url!;
      const c = testName("ch-unknown-c");

      // The key is typed, so only a cast reaches this: it dies before any call.
      for (const [method, path] of [
        ["POST", `/scripts/${c}?template=beta`],
        ["GET", "/scripts?template=beta"],
        ["GET", "/template-version/beta"],
        ["GET", "/template-vars/beta"],
      ] as const) {
        const refused = yield* answer(method, `${url}${path}`);
        expect(refused.status).toBe(500);
        expect(refused.body._tag).toBe("Defect");
        expect(refused.body.message).toContain("InvalidScriptTemplate");
        expect(refused.body.message).toContain('"beta"');
      }
      expect(yield* exists(out.namespace, c)).toBe(false);

      yield* stack.destroy();
    }),
  { tags, timeout: TIMEOUT },
);

// A move between templates (`update(name, { template })`).

/** A call that didn't answer as expected yet; its message carries the last answer. */
class NotYet extends Data.TaggedError("NotYet")<{ message: string }> {}

/** A dispatch to a copy just created or updated answers 500 until its code is ready. */
const isScriptNotReady = (e: { status: number; body: any }) =>
  e.status === 500 &&
  e.body?._tag === "Defect" &&
  String(e.body?.message).includes("internal error; reference");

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
const readAt = (url: string, name: string, binding: string, revision: ChannelsRevisionName) =>
  dispatch(`${url}/dispatch/${name}/read/${binding}`).pipe(
    Effect.flatMap((body: { revision: string; value: string | null }) =>
      body.revision === revision
        ? Effect.succeed(body)
        : Effect.fail(new NotYet({ message: JSON.stringify(body) })),
    ),
    Effect.retry({
      while: (e) => e._tag === "NotYet",
      schedule: Schedule.max([Schedule.spaced("3 seconds"), Schedule.recurs(28)]),
    }),
  );

/** Write a value to a copy's binding. */
const put = (url: string, name: string, binding: string, value: string) =>
  dispatch(`${url}/dispatch/${name}/put/${binding}/${value}`);

test.provider.skipIf(!WFP_ENABLED)(
  "a copy moves between templates with its data",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Stable holds v1 and the canary v2: the same classes, other builds.
      yield* stack.deploy(program({ revision: "v1" }));
      const out = yield* stack.deploy(program({ revision: "v2", platform: true }));
      const url = out.url!;
      const stableTag = yield* templateTag(out.namespace, out.stable!);
      const canaryTag = yield* templateTag(out.namespace, out.canary);
      const a = testName("ch-move-a");
      yield* copy(`${url}/scripts/${a}?template=stable`);
      expect((yield* put(url, a, "STORE", "a-store")).value).toBe("a-store");

      // To the canary: its tags are the canary's, and its data stays.
      expect(yield* copy(`${url}/scripts/${a}/update?template=canary`)).toMatchObject({
        name: a,
        template: "canary",
        templateVersion: out.canaryVersion,
      });
      const onCanary = (yield* scriptOf(out.namespace, a)).tags;
      expect(onCanary).toContain(canaryTag);
      expect(onCanary).toContain(versionTag(out.canaryVersion));
      expect(onCanary).not.toContain(stableTag);
      expect(onCanary).not.toContain(versionTag(out.stableVersion!));
      expect((yield* call("GET", `${url}/scripts/${a}`)).template).toBe("canary");
      expect((yield* readAt(url, a, "STORE", "v2")).value).toBe("a-store");

      // And back.
      expect(yield* copy(`${url}/scripts/${a}/update?template=stable`)).toMatchObject({
        name: a,
        template: "stable",
        templateVersion: out.stableVersion,
      });
      const onStable = (yield* scriptOf(out.namespace, a)).tags;
      expect(onStable).toContain(stableTag);
      expect(onStable).toContain(versionTag(out.stableVersion!));
      expect(onStable).not.toContain(canaryTag);
      expect((yield* call("GET", `${url}/scripts/${a}`)).template).toBe("stable");
      expect((yield* readAt(url, a, "STORE", "v1")).value).toBe("a-store");

      yield* stack.destroy();
    }),
  { tags, timeout: TIMEOUT },
);

test.provider.skipIf(!WFP_ENABLED)(
  "a move that would cross a class change is refused before upload",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Stable holds v1, which hosts Extra; the canary's v3 drops it.
      yield* stack.deploy(program({ revision: "v1" }));
      const out = yield* stack.deploy(program({ revision: "v3", platform: true }));
      const url = out.url!;
      const s = testName("ch-cross-s");
      const c = testName("ch-cross-c");
      yield* copy(`${url}/scripts/${s}?template=stable`);
      yield* copy(`${url}/scripts/${c}?template=canary`);
      const sBefore = yield* scriptOf(out.namespace, s);
      const cBefore = yield* scriptOf(out.namespace, c);

      // Onto the canary, a stable copy would lose Extra.
      const toCanary = yield* answer("POST", `${url}/scripts/${s}/update?template=canary`);
      expect(toCanary.status).toBe(500);
      expect(toCanary.body).toMatchObject({
        _tag: "MoveCrossesClassChange",
        scriptName: s,
        from: "stable",
        to: "canary",
        classNames: ["Extra"],
      });
      // Onto stable, a canary copy would host Extra again across the drop.
      const toStable = yield* answer("POST", `${url}/scripts/${c}/update?template=stable`);
      expect(toStable.status).toBe(500);
      expect(toStable.body).toMatchObject({
        _tag: "MoveCrossesClassChange",
        scriptName: c,
        from: "canary",
        to: "stable",
        classNames: ["Extra"],
      });
      // Nothing was uploaded.
      expect(yield* scriptOf(out.namespace, s)).toEqual(sBefore);
      expect(yield* scriptOf(out.namespace, c)).toEqual(cBefore);

      yield* stack.destroy();
    }),
  { tags, timeout: TIMEOUT },
);

// This case can only fail on the upload and its tags: a move's class check
// compares a template's record with itself here, which crosses nothing
// (`classChangesCrossed(x, x)` is `[]`, ManageScriptsMove.unit.test.ts), so a
// client that ran the check on an update naming its own template would pass it
// too.
test.provider.skipIf(!WFP_ENABLED)(
  "update naming the copy's own template is an update",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // The canary's v3 drops Extra, so its record carries the tombstone.
      yield* stack.deploy(program({ revision: "v1" }));
      const out = yield* stack.deploy(program({ revision: "v3", platform: true }));
      const url = out.url!;
      const c = testName("ch-own-c");
      yield* copy(`${url}/scripts/${c}?template=canary`);
      const before = yield* scriptOf(out.namespace, c);
      expect(yield* copy(`${url}/scripts/${c}/update?template=canary`)).toMatchObject({
        name: c,
        template: "canary",
        templateVersion: out.canaryVersion,
      });
      // It uploaded, as an update does, with the same tags.
      const after = yield* scriptOf(out.namespace, c);
      expect(after.modifiedOn).not.toBe(before.modifiedOn);
      expect(after.tags).toEqual(before.tags);

      yield* stack.destroy();
    }),
  { tags, timeout: TIMEOUT },
);

/** A dispatch to the canary template itself, which the namespace holds like any script. */
const putOnCanary = (url: string, binding: string, value: string) =>
  dispatch(`${url}/dispatch/${channelsCanaryName}/put/${binding}/${value}`);

test.provider.skipIf(!WFP_ENABLED)(
  "a template with copies takes channels on by expand and contract",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      // Deploy A: one template, bound as `main`, with a copy that has data and
      // a tag of its own.
      const a = yield* stack.deploy(
        program({
          revision: "v1",
          stable: false,
          platform: true,
          templates: { main: "canary" },
        }),
      );
      const acme = testName("ch-takes-acme");
      expect(yield* copy(`${a.url}/scripts/${acme}?tag=plan:pro`)).toMatchObject({
        name: acme,
        template: "main",
        templateVersion: a.canaryVersion,
      });
      expect((yield* put(a.url!, acme, "STORE", "acme-store")).value).toBe("acme-store");
      // The canary's own object holds another value: a copy whose binding
      // still named the canary would read it.
      expect((yield* putOnCanary(a.url!, "STORE", "canary-store")).value).toBe("canary-store");
      expect((yield* readAt(a.url!, acme, "STORE", "v1")).value).toBe("acme-store");

      // Deploy B: stable, promoted from the unchanged canary, joins the
      // client as `stable` beside `main`. The platform that serves it is made
      // in this deploy, so no request can reach a version bound to `main`
      // alone.
      const b = yield* stack.deploy(
        program({
          revision: "v1",
          platform: false,
          cold: true,
          templates: { stable: "stable", main: "canary" },
        }),
      );
      const url = b.coldUrl!;
      expect(b.canaryVersion).toBe(a.canaryVersion);
      const stableVersion = (yield* call("GET", `${url}/template-version/stable`)).templateVersion;
      const mainVersion = (yield* call("GET", `${url}/template-version/main`)).templateVersion;
      expect(stableVersion).toBe(mainVersion);
      expect(stableVersion).toBe(b.stableVersion);

      // The copy moves to stable: same version, its data and its own tag kept.
      const before = yield* scriptOf(b.namespace, acme);
      expect(yield* copy(`${url}/scripts/${acme}/update?template=stable`)).toMatchObject({
        name: acme,
        template: "stable",
        templateVersion: mainVersion,
      });
      const after = yield* scriptOf(b.namespace, acme);
      expect(after.modifiedOn).not.toBe(before.modifiedOn);
      expect(after.tags).toContain(versionTag(mainVersion));
      expect(after.tags).toContain(yield* templateTag(b.namespace, b.stable!));
      expect(after.tags).not.toContain(yield* templateTag(b.namespace, b.canary));
      expect(after.tags).toContain("plan:pro");
      expect(yield* call("GET", `${url}/scripts/${acme}`)).toMatchObject({
        name: acme,
        template: "stable",
        tags: ["plan:pro"],
      });
      expect((yield* readAt(url, acme, "STORE", "v1")).value).toBe("acme-store");

      yield* stack.destroy();
    }),
  { tags, timeout: TIMEOUT },
);
