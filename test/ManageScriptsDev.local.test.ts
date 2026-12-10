import * as Cloudflare from "@alchemy.run/cloudflare";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import { dual } from "alchemy/Local/ProviderLayer";
import * as Provider from "alchemy/Provider";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import DevPlatform from "./fixtures/manage-scripts-dev.ts";
import { testProviders } from "./providers.ts";

/**
 * Cloudflare has no local dispatch namespace, so Alchemy registers one
 * provider for it, live in every run. This file registers a namespace that
 * `alchemy dev` emulates locally instead, as a provider with a local variant
 * would, and checks that `ManageScripts` refuses it at bind: its client calls
 * Cloudflare's API, which can't reach a local namespace.
 */
const LocalNamespace = () => {
  const local = () =>
    Provider.succeed(Cloudflare.WorkersForPlatforms.DispatchNamespace, {
      reconcile: ({ id, news }) =>
        Effect.succeed({
          namespaceId: `dev:${id}`,
          name: news.name ?? id,
          accountId: "dev:account",
          scriptCount: 0,
          trustedWorkers: false,
          createdOn: undefined,
          modifiedOn: undefined,
        }),
      delete: () => Effect.void,
    });
  return dual(Cloudflare.WorkersForPlatforms.DispatchNamespace, { live: local, local });
};

const { test } = Test.make({
  providers: Layer.mergeAll(testProviders(), LocalNamespace()),
  dev: true,
});

test.provider(
  "under alchemy dev a locally emulated namespace is refused at bind",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const exit = yield* Effect.exit(stack.deploy(DevPlatform));
      yield* stack.destroy();
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.pretty(exit.cause);
        expect(failure).toContain("WfpTemplates.DispatchNamespaceEmulatedLocally");
        expect(failure).toContain('Dispatch namespace "ManageScriptsDevNs" is emulated locally');
      }
    }),
  {
    tags: ["local", "provider:cloudflare", "provider:cloudflare:workersforplatforms"],
    timeout: 60_000,
  },
);
