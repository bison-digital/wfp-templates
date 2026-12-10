import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as wfp from "@distilled.cloud/cloudflare/workers-for-platforms";
import * as Drift from "alchemy/Drift";
import type { Input } from "alchemy/Input";
import type * as Plan from "alchemy/Plan";
import { State } from "alchemy/State";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as WfpTemplates from "../src/index.ts";
import {
  PromotedBeta,
  PromotedCanary,
  PromotedFromLoose,
  PromotedNs,
  PromotedRevision,
  PromotedStable,
  PromotedStableFrom,
  PromotedVersion,
  promotedFromLooseName,
  promotedLooseName,
  type PromotedRevisionName,
} from "./fixtures/promoted-script.ts";
import { testProviders, testState } from "./providers.ts";

/**
 * Live test for `PromotedScript`: a template that holds a pinned build of
 * another template until the stack gives it a newer `version`. Set `CLOUDFLARE_TEST_WFP=0` to skip on an account without
 * Workers for Platforms.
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

/** The canary's current build, as the version {@link PromotedStable} is given. */
const toCanary = (canary: WfpTemplates.Template) => WfpTemplates.templateVersion(canary);

/**
 * The stack: the namespace, the canary at `revision`, and stable at `version`,
 * promoted from the canary or from beta (promoted from the canary). With
 * `fromLoose`, a template promoted from a Worker outside the namespace too.
 */
const program = (options: {
  revision: PromotedRevisionName;
  version?: (canary: WfpTemplates.Template) => Input<string> | undefined;
  from?: "canary" | "beta";
  fromLoose?: boolean;
}) =>
  Effect.gen(function* () {
    const namespace = yield* PromotedNs;
    const canary = yield* PromotedCanary;
    const stable = yield* PromotedStable;
    const beta = options.from === "beta" ? yield* PromotedBeta : undefined;
    if (options.fromLoose) yield* PromotedFromLoose;
    return {
      namespace: namespace.name,
      canary: canary.workerName,
      canaryEtag: canary.etag,
      canaryVersion: WfpTemplates.templateVersion(canary),
      stable: stable.workerName,
      stableEtag: stable.etag,
      stableVersion: stable.templateVersion,
      stableUploadMetadata: stable.uploadMetadata,
      beta: beta?.workerName,
      betaVersion: beta?.templateVersion,
    };
  }).pipe(
    Effect.provideService(PromotedRevision, options.revision),
    Effect.provideService(PromotedVersion, options.version ?? (() => undefined)),
    Effect.provideService(PromotedStableFrom, options.from ?? "canary"),
  );

const actionOf = (plan: Plan.Plan, fqn: string) => plan.resources[fqn]?.action;

/** A script as Cloudflare reports it: its code's etag and when it was last uploaded. */
const scriptOf = (namespace: string, name: string) =>
  Effect.gen(function* () {
    const { accountId } = yield* yield* CloudflareEnvironment;
    const { script } = yield* wfp.getDispatchNamespaceScript({
      accountId,
      dispatchNamespace: namespace,
      scriptName: name,
    });
    return { etag: script?.etag, modifiedOn: script?.modifiedOn };
  });

/** A script, or `undefined` when the namespace holds none of that name. */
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

/** The `ALCHEMY_WORKER_NAME` a script's settings carry. */
const workerNameOf = (namespace: string, name: string) =>
  Effect.gen(function* () {
    const { accountId } = yield* yield* CloudflareEnvironment;
    const settings = yield* wfp.getDispatchNamespaceScriptSetting({
      accountId,
      dispatchNamespace: namespace,
      scriptName: name,
    });
    const binding = settings.bindings?.find((b) => b.name === "ALCHEMY_WORKER_NAME");
    return binding?.type === "plain_text" ? binding.text : undefined;
  });

/** The content endpoint doesn't serve `etag` yet. */
class StaleContent extends Data.TaggedError("StaleContent")<{ message: string }> {}

/**
 * A script's modules, part by part, as base64, once the content endpoint
 * serves the code of `etag`: after an upload it served the previous code's
 * etag for 84 s (measured, 2026-12-01, vault Q74), so wait the window plus
 * 25%, 3 s × 35 = 105 s.
 */
const contentOf = (namespace: string, name: string, etag: string | undefined) =>
  Effect.gen(function* () {
    const { accountId } = yield* yield* CloudflareEnvironment;
    const content = yield* wfp.getDispatchNamespaceScriptContent({
      accountId,
      dispatchNamespace: namespace,
      scriptName: name,
    });
    const served = content.etag.replace(/^(?:W\/)?"(.*)"$/, "$1");
    if (served !== etag) {
      return yield* new StaleContent({ message: `${name} serves ${served}, not ${etag}` });
    }
    const chunks = Array.from(yield* Stream.runCollect(content.body));
    const form = yield* Effect.promise(() =>
      new Response(new Blob(chunks as BlobPart[]), {
        headers: { "content-type": content.contentType },
      }).formData(),
    );
    const parts = yield* Effect.forEach([...form.entries()], ([part, value]) =>
      Effect.promise(() => new Blob([value]).arrayBuffer()).pipe(
        Effect.map((bytes) => [part, Buffer.from(bytes).toString("base64")] as const),
      ),
    );
    return { mainModule: content.cfEntrypoint, parts: Object.fromEntries(parts) };
  }).pipe(
    Effect.retry({
      while: (e) => e._tag === "StaleContent" || e._tag === "DispatchNamespaceScriptNotFound",
      schedule: Schedule.spaced("3 seconds"),
      times: 35,
    }),
  );

test.provider.skipIf(!WFP_ENABLED)(
  "a promoted template holds its source's build until it's given a version",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // A first deploy makes stable from the canary's build.
      const first = yield* stack.deploy(program({ revision: "r1" }));
      expect(first.stableVersion).toBe(first.canaryVersion);
      expect(yield* contentOf(first.namespace, first.stable, first.stableEtag)).toEqual(
        yield* contentOf(first.namespace, first.canary, first.canaryEtag),
      );
      // Its identity is its own.
      expect(yield* workerNameOf(first.namespace, first.stable)).toBe(first.stable);
      const held = yield* scriptOf(first.namespace, first.stable);

      // A deploy that rebuilds the canary leaves stable alone.
      const second = yield* stack.deploy(program({ revision: "r2" }));
      expect(second.canaryVersion).not.toBe(first.canaryVersion);
      expect(second.stableVersion).toBe(first.canaryVersion);
      expect(yield* scriptOf(second.namespace, second.stable)).toEqual(held);

      // Given the canary's version, stable takes its build, and nothing is built.
      // No bundle runs by construction: PromotedScript imports no bundler and uploads the source's downloaded modules.
      const promote = program({ revision: "r2", version: toCanary });
      const plan = yield* stack.plan(promote);
      expect(actionOf(plan, "PromotedCanary")).toBe("noop");
      expect(actionOf(plan, "PromotedStable")).toBe("update");
      const promoted = yield* stack.deploy(promote);
      expect(promoted.stableVersion).toBe(second.canaryVersion);
      expect(yield* contentOf(promoted.namespace, promoted.stable, promoted.stableEtag)).toEqual(
        yield* contentOf(promoted.namespace, promoted.canary, promoted.canaryEtag),
      );

      yield* stack.destroy();
    }),
  { tags, timeout: TIMEOUT },
);

test.provider.skipIf(!WFP_ENABLED)(
  "a promoted template whose code changed outside Alchemy is restored by drift repair",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { accountId } = yield* yield* CloudflareEnvironment;
      const first = yield* stack.deploy(program({ revision: "r1" }));
      const mainModule = first.stableUploadMetadata?.mainModule ?? "worker.js";
      const liveEtag = Effect.map(scriptOf(first.namespace, first.stable), (s) => s.etag);

      // Other code through the content upload, which keeps the script's
      // settings and tags, so its version tag still names the build it held.
      yield* wfp.putDispatchNamespaceScriptContent({
        accountId,
        dispatchNamespace: first.namespace,
        scriptName: first.stable,
        metadata: { mainModule },
        files: [
          new File([`export default { fetch: () => new Response("changed") };`], mainModule, {
            type: "application/javascript+module",
          }),
        ],
      });
      // The live etag can lag the upload for a moment (round 3).
      const changed = yield* liveEtag.pipe(
        Effect.repeat({
          schedule: Schedule.spaced("2 seconds"),
          until: (etag) => etag !== first.stableEtag,
          times: 10,
        }),
      );
      expect(changed).not.toBe(first.stableEtag);
      expect((yield* readScript(first.namespace, first.stable))?.tags).toEqual(
        expect.arrayContaining([`wfp-templates:template-version:${first.stableVersion}`]),
      );

      // Repair uploads the held build again: the canary still holds it.
      yield* Drift.repair({ name: stack.name, stage: stack.stage });
      expect(
        yield* liveEtag.pipe(
          Effect.repeat({
            schedule: Schedule.spaced("2 seconds"),
            until: (etag) => etag === first.stableEtag,
            times: 10,
          }),
        ),
      ).toBe(first.stableEtag);

      yield* stack.destroy();
    }),
  { tags, timeout: TIMEOUT },
);

test.provider.skipIf(!WFP_ENABLED)(
  "a promotion the source can't serve is refused at plan",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      // A first deploy with a version succeeds: the template doesn't exist yet.
      const first = yield* stack.deploy(program({ revision: "r1", version: toCanary }));
      expect(first.stableVersion).toBe(first.canaryVersion);
      const stableAt = () => scriptOf(first.namespace, first.stable);
      const canaryAt = () => scriptOf(first.namespace, first.canary);
      const held = yield* stableAt();
      const canaryHeld = yield* canaryAt();

      // A version the canary doesn't hold, refused by the plan.
      const unavailable = yield* stack
        .plan(program({ revision: "r1", version: () => "0000000000000000" }))
        .pipe(Effect.flip);
      expect(unavailable._tag).toBe("PromotionVersionUnavailable");
      expect(unavailable).toMatchObject({
        scriptName: first.stable,
        version: "0000000000000000",
        sourceVersion: first.canaryVersion,
      });

      // The canary's version while the same plan changes the canary.
      const following = yield* stack
        .deploy(program({ revision: "r2", version: toCanary }))
        .pipe(Effect.flip);
      expect(following._tag).toBe("PromotionSourceChanging");
      expect(yield* stableAt()).toEqual(held);
      expect(yield* canaryAt()).toEqual(canaryHeld);

      // A version the canary holds, while the same plan changes the canary.
      const moved = yield* stack.deploy(program({ revision: "r2" }));
      expect(moved.stableVersion).toBe(first.canaryVersion);
      const canaryMoved = yield* canaryAt();
      const literal = yield* stack
        .deploy(program({ revision: "r3", version: () => moved.canaryVersion }))
        .pipe(Effect.flip);
      expect(literal._tag).toBe("PromotionSourceChanging");
      expect(yield* stableAt()).toEqual(held);
      expect(yield* canaryAt()).toEqual(canaryMoved);

      // A source outside a dispatch namespace: its Template refuses it, so
      // nothing is promoted from it.
      const loose = yield* stack
        .deploy(program({ revision: "r2", fromLoose: true }))
        .pipe(Effect.flip);
      expect(loose._tag).toBe("TemplateNotInNamespace");
      expect(loose).toMatchObject({ scriptName: promotedLooseName });
      expect(yield* readScript(first.namespace, promotedFromLooseName)).toBeUndefined();

      yield* stack.destroy();
    }),
  { tags, timeout: TIMEOUT },
);

test.provider.skipIf(!WFP_ENABLED)(
  "a promoted template whose state was lost re-records or asks for a version",
  (stack) =>
    Effect.gen(function* () {
      const forget = Effect.gen(function* () {
        const state = yield* yield* State;
        yield* state.delete({ stack: stack.name, stage: stack.stage, fqn: "PromotedStable" });
      }).pipe(Effect.provide(stack.state));

      yield* stack.destroy();
      const first = yield* stack.deploy(program({ revision: "r1" }));

      // Lost while the canary still holds its version: read finds it as ours
      // (the engine adopts it), and it copies again and records the result.
      yield* forget;
      const same = program({ revision: "r1" });
      expect(actionOf(yield* stack.plan(same), "PromotedStable")).toBe("adopted");
      const rerecorded = yield* stack.deploy(same);
      expect(rerecorded.stableVersion).toBe(first.canaryVersion);
      expect(rerecorded.stableUploadMetadata).toEqual(first.stableUploadMetadata);

      // Lost after the canary moved on: it never promotes on its own, and
      // asks for a version.
      const moved = yield* stack.deploy(program({ revision: "r2" }));
      expect(moved.stableVersion).toBe(first.canaryVersion);
      const held = yield* scriptOf(moved.namespace, moved.stable);
      yield* forget;
      const after = program({ revision: "r2" });
      expect(actionOf(yield* stack.plan(after), "PromotedStable")).toBe("adopted");
      const asked = yield* stack.deploy(after).pipe(Effect.flip);
      expect(asked._tag).toBe("PromotionVersionUnavailable");
      expect(asked).toMatchObject({
        scriptName: moved.stable,
        version: first.canaryVersion,
        sourceVersion: moved.canaryVersion,
      });
      expect(yield* scriptOf(moved.namespace, moved.stable)).toEqual(held);

      // Given one, it promotes.
      const promoted = yield* stack.deploy(program({ revision: "r2", version: toCanary }));
      expect(promoted.stableVersion).toBe(moved.canaryVersion);

      yield* stack.destroy();
    }),
  { tags, timeout: TIMEOUT },
);

test.provider.skipIf(!WFP_ENABLED)(
  "a chain holds each build",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const first = yield* stack.deploy(program({ revision: "r1", from: "beta" }));
      expect(first.betaVersion).toBe(first.canaryVersion);
      expect(first.stableVersion).toBe(first.canaryVersion);
      const beta = yield* scriptOf(first.namespace, first.beta!);
      const stable = yield* scriptOf(first.namespace, first.stable);

      const second = yield* stack.deploy(program({ revision: "r2", from: "beta" }));
      expect(second.canaryVersion).not.toBe(first.canaryVersion);
      expect(second.betaVersion).toBe(first.canaryVersion);
      expect(second.stableVersion).toBe(first.canaryVersion);
      expect(yield* scriptOf(second.namespace, second.beta!)).toEqual(beta);
      expect(yield* scriptOf(second.namespace, second.stable)).toEqual(stable);
      const canary = yield* scriptOf(second.namespace, second.canary);

      // Stable given the canary's version while the same plan changes the
      // canary: its source, beta, holds still, so only the version waits.
      const following = yield* stack
        .deploy(program({ revision: "r3", from: "beta", version: toCanary }))
        .pipe(Effect.flip);
      expect(following._tag).toBe("PromotionSourceChanging");
      expect(yield* scriptOf(second.namespace, second.stable)).toEqual(stable);
      expect(yield* scriptOf(second.namespace, second.canary)).toEqual(canary);

      yield* stack.destroy();
    }),
  { tags, timeout: TIMEOUT },
);
