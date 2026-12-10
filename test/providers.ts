import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Layer from "effect/Layer";
import * as WfpTemplates from "../src/index.ts";

/** Cloudflare's providers and the library's, as a product's stack merges them. */
export const testProviders = () => Layer.mergeAll(Cloudflare.providers(), WfpTemplates.providers());

/**
 * The suites' own state store, `wfpt-test-state`, never the account's default
 * `alchemy-state-store`: on an account that also deploys for real, that store
 * holds production's state.
 */
export const testState = () => Cloudflare.state({ workerName: "wfpt-test-state" });
