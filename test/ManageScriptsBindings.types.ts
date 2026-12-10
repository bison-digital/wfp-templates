import type * as Effect from "effect/Effect";
import type * as WfpTemplates from "../src/index.ts";
import type { BindingsTemplate } from "./fixtures/manage-scripts-bindings.ts";
import type { Template } from "./fixtures/manage-scripts-shared.ts";

// Checked by the type checker (`pnpm typecheck`), never run: each `@ts-expect-error`
// fails the build if the line it marks compiles. The suite's platform Worker
// takes `bindings` as JSON, so these are the refusals only the types make.

/** A bucket, an index, a D1 database, a KV namespace, a var and a service binding. */
type Bindings = WfpTemplates.ScriptBindings<Effect.Success<typeof BindingsTemplate>>;

// Each kind's own value, in Cloudflare's upload fields.
const accepted: Bindings = {
  VAULT: { bucketName: "vault", jurisdiction: "eu" },
  INDEX: { indexName: "index" },
  DB: { id: "db" },
  KV: { namespaceId: "kv" },
  JURISDICTION: { text: "eu" },
  CONTROL: { props: { tenant: "acme" } },
};
const noJurisdiction: Bindings = { VAULT: { bucketName: "vault" } };

// @ts-expect-error a binding the template doesn't declare
const undeclared: Bindings = { STORE: { text: "store" } };
// @ts-expect-error a bucket's value without its bucket
const noBucket: Bindings = { VAULT: { jurisdiction: "eu" } };
// @ts-expect-error a jurisdiction R2 doesn't have
const badJurisdiction: Bindings = { VAULT: { bucketName: "vault", jurisdiction: "mars" } };
// @ts-expect-error another kind's value: an index for a bucket
const indexForBucket: Bindings = { VAULT: { indexName: "index" } };
// @ts-expect-error a database given by the KV field
const kvForDatabase: Bindings = { DB: { namespaceId: "kv" } };
// @ts-expect-error a var's text that isn't a string
const numberText: Bindings = { JURISDICTION: { text: 1 } };
// @ts-expect-error props that aren't a record
const stringProps: Bindings = { CONTROL: { props: "acme" } };

/** A var, a service binding and a Durable Object namespace. */
type CounterBindings = WfpTemplates.ScriptBindings<Effect.Success<typeof Template>>;

const ownRevision: CounterBindings = { REVISION: { text: "2" } };
// @ts-expect-error a Durable Object binding takes no value: a script's objects are its own
const ownCounter: CounterBindings = { COUNTER: { className: "Other" } };
