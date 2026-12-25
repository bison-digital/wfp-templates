# @bison.digital/wfp-templates

Templates, copies and release channels for Cloudflare Workers for Platforms,
built on Alchemy's `Cloudflare.WorkersForPlatforms.WriteScripts` binding.

- `Template` records a dispatch-namespace Worker that copies are made from,
  with every Durable Object class its deploys dropped or renamed.
- `PromotedScript` holds a pinned build of another template until the stack
  gives it a newer version.
- `ManageScripts` is a binding for a platform Worker: it creates, updates,
  moves, lists and deletes copies of its templates at runtime.

## Install

```sh
pnpm add @bison.digital/wfp-templates
```

It needs Alchemy with `Cloudflare.WorkersForPlatforms.WriteScripts`, which is on Alchemy's `main` and in no
npm release yet. Until there is one, install Alchemy's preview builds of `main` from `pkg.alchemy.run`, as
this repository's `pnpm-workspace.yaml` does.

## Use

```typescript
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Layer from "effect/Layer";
import * as WfpTemplates from "@bison.digital/wfp-templates";

// the stack
providers: Layer.mergeAll(Cloudflare.providers(), WfpTemplates.providers()),
```

## A template and its copies

```typescript
const namespace = yield* Cloudflare.WorkersForPlatforms.DispatchNamespace("Tenants");

const tenant = yield* WfpTemplates.Template("Tenant", {
  from: yield* Cloudflare.Worker("TenantWorker", {
    namespace,
    main: "./src/tenant.ts",
    env: { STORE: Cloudflare.DurableObject<Store>("Store", { className: "Store" }) },
  }),
});

// in the platform Worker
const tenants = yield* WfpTemplates.ManageScripts(namespace, {
  templates: { tenant },
});
const acme = yield* tenants.create("acme", { tags: ["plan:pro"] });
// after a deploy that changed the template
const current = yield* tenants.templateVersion("tenant");
for (const script of yield* tenants.list({ notOnVersion: current })) {
  yield* tenants.update(script.name);
}
// provided with: Effect.provide(WfpTemplates.ManageScriptsHttp)
```

Each copy runs its template's code, downloaded once per isolate and checked
against the template's `etag` (`TemplateChanged` otherwise), with the shape the
stack declared: bindings, Durable Object classes, compatibility settings. Each
copy gets its own Durable Objects and its own identity. `bindings` gives a copy
its own bucket, index, database, KV namespace, Artifacts namespace, plain-text
var or service-binding props; every other binding is the template's.

The platform Worker calls Cloudflare's API with a token granted `Workers
Scripts Write` on the account: the deploy mints one, or `token` names a Secrets
Store secret holding one. Under `alchemy dev`, a dispatch namespace the run
emulates locally is refused at bind (`DispatchNamespaceEmulatedLocally`).

## Release channels

One client binds several templates, each under a key. A copy follows one of
them, and `update(name, { template })` moves it to another.

```typescript
const canary = yield* WfpTemplates.Template("TenantCanary", {
  from: yield* Cloudflare.Worker("TenantCanaryWorker", { namespace, main: "./src/tenant.ts" }),
});
const stable = yield* WfpTemplates.PromotedScript("TenantStable", { from: canary });

const tenants = yield* WfpTemplates.ManageScripts(namespace, {
  templates: { stable, canary },
});
yield* tenants.create("acme", { template: "stable" }); // `bindings` typed by stable's env
yield* tenants.update("acme", { template: "canary" }); // a move: it keeps its data, secrets and tags
yield* tenants.update("acme"); // stays on canary
yield* tenants.update("acme", { secrets: { API_KEY: Redacted.make(key) } }); // sets this one with the upload
const script = yield* tenants.get("acme"); // script.template === "canary"
```

A new build lands on `canary`, chosen copies move onto it, and after a bake
`stable` takes `canary`'s exact build and its copies follow. Who follows which
channel, and when to promote, are the platform's.

## Promote a build

A `PromotedScript` holds the build it has until it's given a `version`. Given
one, its source must hold that version, in a deploy that leaves the source
alone:

```typescript
const stable = yield* WfpTemplates.PromotedScript("TenantStable", {
  from: canary,
  version: WfpTemplates.templateVersion(canary),
});
```

Promoting copies the source's live code and recorded shape: nothing is built
again, so `stable` runs the same artifact as `canary`, and its template version
equals `canary`'s. A version the source doesn't hold fails the plan
(`PromotionVersionUnavailable`), and so does a version given in a deploy that
also changes the source (`PromotionSourceChanging`).

## A chain

A `PromotedScript` can promote from another, for `canary → beta → stable`:

```typescript
const beta = yield* WfpTemplates.PromotedScript("TenantBeta", { from: canary });
const stable = yield* WfpTemplates.PromotedScript("TenantStable", { from: beta });
```

Each link holds its build until given a version its source holds.

## Taking channels on

A platform with one template and copies already made takes channels on by
expand and contract, with no adoption step:

1. **Expand.** Wrap the existing template Worker in `Template`, if it isn't
   already, and deploy a `PromotedScript` from it with the template's code
   unchanged in that deploy. It takes the template's current build, so its
   version equals the one every copy carries, and its record starts from the
   template's, class history included. Bind both: `{ stable, canary }`.
2. **Move.** `update(name, { template: "stable" })` each copy. Same code and
   same classes, so its Durable Object data, secrets and tags stay.
3. **Contract.** The existing template, still built from source, is now
   `canary`; `stable` changes only by promotion.

## Class changes across channels

Cloudflare's Durable Object class migrations can't be crossed back. The
library keeps a channel's copies from coming apart:

- A template records every class its Worker's deploys dropped or renamed, and
  each copy is uploaded with that record: a copy that hosts the class follows
  the drop or rename when it's updated, and one that doesn't is unchanged.
- A move never crosses a class change (`MoveCrossesClassChange`, before any
  upload): a class the source hosts that the target neither hosts nor renamed,
  or a class the target hosts that the source dropped.
- A template refuses a class name it dropped while its lineage holds the name
  (`DurableObjectClassReused`): it has copies, or a template promoted from it
  hosts the class or has copies. The Worker has deployed, but the template
  keeps its previous record, so nothing is copied from that build. Give the
  class a new name.
- A template refuses a record that lacks a class its copies or promoted
  templates host (`TemplateHistoryMissing`): lost state, or a change made
  outside Alchemy.

## Testing

`pnpm test:unit` runs the offline suites. `pnpm test` runs every suite, and the live ones deploy to a
Cloudflare account with Workers for Platforms, through the Alchemy profile `ALCHEMY_PROFILE` names.

- What the suites make is named `wfpt-…`, and their state lives in a state store of their own,
  `wfpt-test-state`, never the account's default `alchemy-state-store`.
- `CLOUDFLARE_TEST_WFP=0` skips the live suites on an account without Workers for Platforms.
- `CLOUDFLARE_TEST_WFP_REDEPLOY=1` also runs the cases that redeploy a platform Worker and wait for its
  previous version to stop answering (up to about two minutes each).

## Releasing

1. Run every suite live, with `CLOUDFLARE_TEST_WFP_REDEPLOY=1`.
2. Move `CHANGELOG.md`'s `[Unreleased]` section under `## [x.y.z] - YYYY-MM-DD`, set `version` in
   `package.json` to match, and merge.
3. Push the tag `vx.y.z`. The release workflow runs the gate on the tagged commit, checks the tag against
   `package.json` and the CHANGELOG, packs the package, publishes it from the `npm` environment with npm's
   trusted publishing and provenance (no npm token is stored), and creates the GitHub release.

## License

MIT
