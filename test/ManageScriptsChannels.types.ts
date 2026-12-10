import type * as Cloudflare from "@alchemy.run/cloudflare";
import type * as Effect from "effect/Effect";
import type * as WfpTemplates from "../src/index.ts";
import type { ChannelsCanary } from "./fixtures/manage-scripts-channels.ts";

// Checked by the type checker (`pnpm typecheck`), never run: each `@ts-expect-error`
// fails the build if the line it marks compiles. The suite's platform Worker
// takes template keys from the URL, so these are the refusals only the types
// make.

type ManageScriptsClient<Templates extends Record<string, WfpTemplates.ScriptTemplate>> =
  WfpTemplates.ManageScriptsClient<Templates>;
type ScriptBindings<Template extends WfpTemplates.ScriptTemplate> =
  WfpTemplates.ScriptBindings<Template>;
type PromotedScript<Source extends WfpTemplates.Template | WfpTemplates.PromotedScript> =
  WfpTemplates.PromotedScript<Source>;

/** A canary build with a var, `BETA`, that the build stable holds doesn't have. */
type Canary = WfpTemplates.Template<Cloudflare.Worker<{ CHANNEL: string; BETA: string }>>;
/** Stable, holding an earlier build: `CHANNEL` only. */
type Stable = PromotedScript<WfpTemplates.Template<Cloudflare.Worker<{ CHANNEL: string }>>>;

declare const one: ManageScriptsClient<{ canary: Canary }>;
declare const two: ManageScriptsClient<{ stable: Stable; canary: Canary }>;

// With one template, `create` may leave its key out.
one.create("a");
one.create("a", { bindings: { BETA: { text: "on" } } });
// With two, it names one.
// @ts-expect-error a client over two templates doesn't know which to copy
two.create("a");
two.create("a", { template: "stable" });
// @ts-expect-error a key `templates` doesn't hold
two.create("a", { template: "beta" });

// `bindings` are typed by the chosen template's env.
two.create("a", { template: "canary", bindings: { BETA: { text: "on" } } });
// @ts-expect-error a binding only the canary's env declares, on stable
two.create("a", { template: "stable", bindings: { BETA: { text: "on" } } });
two.update("a", { template: "canary", bindings: { BETA: { text: "on" } } });
// @ts-expect-error the same, on a move to stable
two.update("a", { template: "stable", bindings: { BETA: { text: "on" } } });
// Without `template`, by the union: a binding every template declares.
two.update("a", { bindings: { CHANNEL: { text: "on" } } });
// @ts-expect-error a binding only one template declares, without naming that template
two.update("a", { bindings: { BETA: { text: "on" } } });
two.update("a");

// Every method that takes a key takes only the client's.
two.list({ template: "canary", notOnVersion: "0000000000000000" });
// @ts-expect-error a key `templates` doesn't hold
two.list({ template: "beta" });
two.templateVersion("stable");
// @ts-expect-error a key `templates` doesn't hold
two.templateVersion("beta");
two.templateVars("canary");
// @ts-expect-error a key `templates` doesn't hold
two.templateVars("beta");

/** The suite's canary: a var, a Durable Object and, at some revisions, a second. */
type ChannelsCanaryTemplate = Effect.Success<typeof ChannelsCanary>;

/** Whether two types are the same type. */
type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

// A promoted template's bindings are typed by its source's current env: the
// build it holds can be an earlier one, whose env the types can't see. A
// binding the held build lacks is refused at runtime, by `create` and `update`.
const promotedSeesThrough: Equals<
  ScriptBindings<PromotedScript<ChannelsCanaryTemplate>>,
  ScriptBindings<ChannelsCanaryTemplate>
> = true;
// Not vacuously: the source's var is a binding, and an undeclared name isn't.
const promotedVar: ScriptBindings<PromotedScript<ChannelsCanaryTemplate>> = {
  CHANNEL: { text: "v1" },
};
const promotedUndeclared: ScriptBindings<PromotedScript<ChannelsCanaryTemplate>> = {
  // @ts-expect-error a binding the source doesn't declare
  NOPE: { text: "v1" },
};
