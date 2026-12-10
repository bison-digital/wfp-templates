import * as Cloudflare from "@alchemy.run/cloudflare";
import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as durableObjects from "@distilled.cloud/cloudflare/durable-objects";
import * as wfp from "@distilled.cloud/cloudflare/workers-for-platforms";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as WfpTemplates from "../src/index.ts";
import { templateTag } from "../src/internal/templateTag.ts";
import {
  classesScript,
  lineageCanaryName,
  lineageStableName,
  migrationCopyName,
  migrationName,
  recordName,
  templateOf,
  TemplateNs,
  type ClassBindings,
} from "./fixtures/template.ts";
import { testProviders, testState } from "./providers.ts";

/**
 * Live test for `Template`: the record of a dispatch-namespace Worker that
 * copies are made from. Its Worker uploads one deploy's Durable Object class
 * changes at a time; the template keeps every class its deploys dropped or
 * renamed, refuses a dropped class back while anything made from it could
 * still carry the class, and refuses a record that lost a class its copies
 * host. Set `CLOUDFLARE_TEST_WFP=0` to skip on an account without Workers for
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

const live = { type: "durable-object", storage: "sqlite" } as const;
const deleted = { type: "durable-object", state: "deleted" } as const;
const renamedTo = (to: string) =>
  ({ type: "durable-object", state: "renamed", renamedTo: to }) as const;

/** A template's state row: the record its last reconcile kept. */
const recordOf = (stack: Test.ScratchStack, fqn: string) =>
  Effect.gen(function* () {
    const state = yield* yield* State;
    const row = yield* state.get({ stack: stack.name, stage: stack.stage, fqn });
    return (row as { attr?: WfpTemplates.TemplateAttributes } | undefined)?.attr;
  }).pipe(Effect.provide(stack.state));

/** Rewrite a state row's recorded `uploadMetadata.exports`, as lost or older state would hold them. */
const setRecordedExports = (
  stack: Test.ScratchStack,
  fqn: string,
  exports: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const state = yield* yield* State;
    const key = { stack: stack.name, stage: stack.stage, fqn };
    const row = (yield* state.get(key)) as any;
    yield* state.set({
      ...key,
      value: {
        ...row,
        attr: { ...row.attr, uploadMetadata: { ...row.attr.uploadMetadata, exports } },
      },
    });
  }).pipe(Effect.provide(stack.state));

/** The classes a script hosts in `namespace`, by the account's Durable Object namespace listing. */
const classesOf = (namespace: string, script: string) =>
  Effect.gen(function* () {
    const { accountId } = yield* yield* CloudflareEnvironment;
    const all = yield* durableObjects.listNamespaces
      .items({ accountId, perPage: 1000 })
      .pipe(Stream.runCollect);
    return Array.from(all)
      .filter((ns) => ns.script === script && ns.dispatchNamespace === namespace)
      .map((ns) => ns.class ?? "")
      .sort();
  });

/** A script's classes once they match `expected`: the listing can lag an upload (round 3). */
const classesSettled = (
  namespace: string,
  script: string,
  expected: (classes: string[]) => boolean,
) =>
  classesOf(namespace, script).pipe(
    Effect.repeat({ schedule: Schedule.spaced("3 seconds"), until: expected, times: 10 }),
  );

test.provider.skipIf(!WFP_ENABLED)(
  "a template's record keeps every class its Worker dropped or renamed",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const at = (bindings: ClassBindings) =>
        Effect.gen(function* () {
          const { template } = yield* templateOf("TemplateRecord", { name: recordName, bindings });
          return { uploadMetadata: template.uploadMetadata };
        });

      // A and X; then A renamed to B (the binding keeps its name, its class
      // changes); then X dropped. Each Worker upload carries its own change only.
      yield* stack.deploy(at({ STORE: { className: "A" }, EXTRA: { className: "X" } }));
      const renamed = yield* stack.deploy(
        at({ STORE: { className: "B" }, EXTRA: { className: "X" } }),
      );
      expect(renamed.uploadMetadata?.exports).toEqual({ A: renamedTo("B"), B: live, X: live });
      const dropped = yield* stack.deploy(at({ STORE: { className: "B" } }));
      expect(dropped.uploadMetadata?.exports).toEqual({ A: renamedTo("B"), B: live, X: deleted });

      yield* stack.destroy();
    }),
  { tags, timeout: 300_000 },
);

test.provider.skipIf(!WFP_ENABLED)(
  "a template can't host a dropped class again while its lineage holds it",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      /**
       * The canary hosting `classes`, and stable promoted from it at
       * `version`: omitted, it holds the build it has; `"canary"`, the
       * canary's current build; otherwise that version.
       */
      const at = (classes: string[], version?: string) =>
        Effect.gen(function* () {
          const { namespace, template } = yield* templateOf("TemplateLineageCanary", {
            name: lineageCanaryName,
            bindings: Object.fromEntries(classes.map((c) => [c, { className: c }])),
          });
          const stable = yield* WfpTemplates.PromotedScript("TemplateLineageStable", {
            name: lineageStableName,
            from: template,
            version: version === "canary" ? WfpTemplates.templateVersion(template) : version,
          });
          return {
            namespace: namespace.name,
            canaryVersion: template.templateVersion,
            stableVersion: stable.templateVersion,
          };
        });

      // v1 hosts X, and stable is promoted at v1; v2 drops X, and stable holds v1.
      const v1 = yield* stack.deploy(at(["Keep", "X"]));
      expect(v1.stableVersion).toBe(v1.canaryVersion);
      const v2 = yield* stack.deploy(at(["Keep"]));
      expect(v2.stableVersion).toBe(v1.canaryVersion);
      const recorded = yield* recordOf(stack, "TemplateLineageCanary");
      expect(recorded?.uploadMetadata?.exports).toEqual({ Keep: live, X: deleted });
      expect(
        yield* classesSettled(v2.namespace, lineageStableName, (c) => c.includes("X")),
      ).toEqual(["Keep", "X"]);

      // v3 hosts X again while stable, promoted from the canary, still hosts it.
      const reused = yield* stack.deploy(at(["Keep", "X"])).pipe(Effect.flip);
      expect(reused._tag).toBe("DurableObjectClassReused");
      expect(reused).toMatchObject({ scriptName: lineageCanaryName, classNames: ["X"] });
      // The template's record stays on v2, so nothing is made from v3.
      expect(yield* recordOf(stack, "TemplateLineageCanary")).toEqual(recorded);

      // Control: the canary back on v2, then stable promoted to it, drops X.
      yield* stack.deploy(at(["Keep"]));
      const promoted = yield* stack.deploy(at(["Keep"], "canary"));
      expect(promoted.stableVersion).toBe(v2.canaryVersion);
      expect(
        yield* classesSettled(promoted.namespace, lineageStableName, (c) => !c.includes("X")),
      ).toEqual(["Keep"]);
      // Nothing holds X now: v3 deploys, and the record hosts X again.
      yield* stack.deploy(at(["Keep", "X"], promoted.stableVersion));
      expect((yield* recordOf(stack, "TemplateLineageCanary"))?.uploadMetadata?.exports).toEqual({
        Keep: live,
        X: live,
      });

      yield* stack.destroy();
    }),
  { tags, timeout: 600_000 },
);

test.provider.skipIf(!WFP_ENABLED)(
  "a Template added to a Worker keeps its recorded class history, and refuses a gap",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();
      const { accountId } = yield* yield* CloudflareEnvironment;

      // A Worker deployed before it had a `Template`: Alchemy records the classes
      // its deploys dropped in its `uploadMetadata`, here `A` renamed to `B`.
      const worker = (vars?: Record<string, string>) =>
        Effect.gen(function* () {
          return yield* Cloudflare.Worker("TemplateMigrationWorker", {
            name: migrationName,
            namespace: yield* TemplateNs,
            script: classesScript(["B"]),
            env: { ...vars, STORE: Cloudflare.DurableObject("STORE", { className: "B" }) },
          });
        });
      const deployed = yield* stack.deploy(
        Effect.gen(function* () {
          const w = yield* worker();
          return { namespace: (yield* TemplateNs).name, workerName: w.workerName };
        }),
      );
      yield* setRecordedExports(stack, "TemplateMigrationWorker", {
        B: live,
        A: renamedTo("B"),
      });

      // A copy made before the rename, still hosting A, uploaded with the
      // template's copy tag (test-owned state).
      yield* wfp.putDispatchNamespaceScript({
        accountId,
        dispatchNamespace: deployed.namespace,
        scriptName: migrationCopyName,
        metadata: {
          mainModule: "index.mjs",
          compatibilityDate: "2026-08-31",
          exports: { A: { type: "durable-object", storage: "sqlite" } },
          tags: [yield* templateTag(deployed.namespace, deployed.workerName)],
        },
        files: [
          new File([classesScript(["A"])], "index.mjs", {
            type: "application/javascript+module",
          }),
        ],
      });
      expect(
        yield* classesSettled(deployed.namespace, migrationCopyName, (c) => c.includes("A")),
      ).toEqual(["A"]);
      const copyTag = `${yield* templateTag(deployed.namespace, deployed.workerName)}:yes`;
      const listed = yield* Stream.runCollect(
        wfp.listDispatchNamespaceScripts.items({
          accountId,
          dispatchNamespace: deployed.namespace,
          tags: copyTag,
        }),
      ).pipe(
        Effect.map((scripts) => Array.from(scripts, (script) => script.id)),
        Effect.repeat({
          schedule: Schedule.spaced("3 seconds"),
          until: (names) => names.includes(migrationCopyName),
          times: 10,
        }),
      );
      expect(listed).toEqual([migrationCopyName]);
      const copyBefore = yield* wfp.getDispatchNamespaceScript({
        accountId,
        dispatchNamespace: deployed.namespace,
        scriptName: migrationCopyName,
      });

      // Template added, the Worker unchanged: the record keeps the Worker's history.
      const withTemplate = (vars?: Record<string, string>) =>
        Effect.gen(function* () {
          const template = yield* WfpTemplates.Template("TemplateMigration", {
            from: yield* worker(vars),
          });
          return { uploadMetadata: template.uploadMetadata };
        });
      const adopted = yield* stack.deploy(withTemplate());
      expect(adopted.uploadMetadata?.exports).toEqual({ A: renamedTo("B"), B: live });

      // The record loses A's tombstone, and the Worker changes in the same
      // deploy: the copy hosts A, which the record neither hosts nor drops.
      yield* setRecordedExports(stack, "TemplateMigration", { B: live });
      const gap = yield* stack.deploy(withTemplate({ REVISION: "2" })).pipe(Effect.flip);
      expect(gap._tag).toBe("TemplateHistoryMissing");
      expect(gap).toMatchObject({
        template: migrationName,
        classes: [{ className: "A", scripts: [migrationCopyName] }],
      });
      // Nothing touched the copy.
      const copyAfter = yield* wfp.getDispatchNamespaceScript({
        accountId,
        dispatchNamespace: deployed.namespace,
        scriptName: migrationCopyName,
      });
      expect(copyAfter.script?.modifiedOn).toBe(copyBefore.script?.modifiedOn);

      yield* wfp.deleteDispatchNamespaceScript({
        accountId,
        dispatchNamespace: deployed.namespace,
        scriptName: migrationCopyName,
        force: true,
      });
      yield* stack.destroy();
    }),
  { tags, timeout: 300_000 },
);
