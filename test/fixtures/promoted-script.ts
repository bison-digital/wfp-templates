import * as Cloudflare from "@alchemy.run/cloudflare";
import type { Input } from "alchemy/Input";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as WfpTemplates from "../../src/index.ts";
import { testName } from "../names.ts";

/** The namespace the templates live in. */
export const PromotedNs = Cloudflare.WorkersForPlatforms.DispatchNamespace("PromotedNs", {
  name: testName("promoted"),
});

/** The canary's revision: each a different build of its code. */
export type PromotedRevisionName = "r1" | "r2" | "r3";
export const PromotedRevision = Context.Reference<PromotedRevisionName>("PromotedRevision", {
  defaultValue: () => "r1",
});

/** The canary's code at a revision: it reports the revision. */
const canaryScript = (revision: PromotedRevisionName) =>
  `export default {
  async fetch() {
    return Response.json({ revision: ${JSON.stringify(revision)} });
  },
};
`;

/** The canary's Worker, at the revision {@link PromotedRevision} provides. */
export const PromotedCanaryWorker = Cloudflare.Worker(
  "PromotedCanaryWorker",
  Effect.gen(function* () {
    return {
      name: testName("promoted-canary"),
      namespace: yield* PromotedNs,
      script: canaryScript(yield* PromotedRevision),
    };
  }),
);

/** The canary template: {@link PromotedCanaryWorker}, recorded for copying. */
export const PromotedCanary = WfpTemplates.Template(
  "PromotedCanary",
  Effect.gen(function* () {
    return { from: yield* PromotedCanaryWorker };
  }),
);

/**
 * The version {@link PromotedStable} is given, from the canary: omitted by
 * default, `templateVersion(canary)` to promote the canary's current build, or
 * a literal.
 */
export const PromotedVersion = Context.Reference<
  (canary: WfpTemplates.Template) => Input<string> | undefined
>("PromotedVersion", { defaultValue: () => () => undefined });

/**
 * What {@link PromotedStable} promotes: the canary, or {@link PromotedBeta} (a
 * template promoted from it).
 */
export const PromotedStableFrom = Context.Reference<"canary" | "beta">("PromotedStableFrom", {
  defaultValue: () => "canary",
});

/**
 * A template promoted from the canary, holding the build it has. Its name is
 * generated.
 */
export const PromotedBeta = WfpTemplates.PromotedScript(
  "PromotedBeta",
  Effect.gen(function* () {
    return { from: yield* PromotedCanary };
  }),
);

export const promotedLooseName = testName("promoted-loose");

/** A Worker outside any dispatch namespace: not a template to copy. */
export const PromotedLoose = Cloudflare.Worker("PromotedLoose", {
  name: promotedLooseName,
  script: canaryScript("r1"),
  workersDev: false,
});

/** {@link PromotedLoose} as a template: refused, since it's outside a namespace. */
export const PromotedLooseTemplate = WfpTemplates.Template(
  "PromotedLooseTemplate",
  Effect.gen(function* () {
    return { from: yield* PromotedLoose };
  }),
);

export const promotedFromLooseName = testName("promoted-from-loose");

/** A promotion from {@link PromotedLooseTemplate}. */
export const PromotedFromLoose = WfpTemplates.PromotedScript(
  "PromotedFromLoose",
  Effect.gen(function* () {
    return { name: promotedFromLooseName, from: yield* PromotedLooseTemplate };
  }),
);

/** A template promoted from {@link PromotedStableFrom}, at {@link PromotedVersion}. */
export const PromotedStable = WfpTemplates.PromotedScript(
  "PromotedStable",
  Effect.gen(function* () {
    const canary = yield* PromotedCanary;
    const from = yield* PromotedStableFrom;
    return {
      name: testName("promoted-stable"),
      from: from === "beta" ? yield* PromotedBeta : canary,
      version: (yield* PromotedVersion)(canary),
    };
  }),
);
