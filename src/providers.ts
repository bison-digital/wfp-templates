import { CloudflareApiLive } from "@alchemy.run/cloudflare/Providers";
import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { PromotedScript, PromotedScriptProvider } from "./PromotedScript.ts";
import { Template, TemplateProvider } from "./Template.ts";

/** The library's resources: `Template` and `PromotedScript`. */
export class Providers extends Provider.ProviderCollection<Providers>()("WfpTemplates") {}

/**
 * The providers of `Template` and `PromotedScript`, over the Cloudflare API
 * with the deploy's Cloudflare credentials. A stack that uses them merges
 * these with Cloudflare's:
 *
 * ```typescript
 * providers: Layer.mergeAll(Cloudflare.providers(), WfpTemplates.providers()),
 * ```
 */
export const providers = () =>
  Layer.effect(Providers, Provider.collection([Template, PromotedScript])).pipe(
    Layer.provide(Layer.mergeAll(TemplateProvider(), PromotedScriptProvider())),
    Layer.provide(CloudflareApiLive()),
    Layer.orDie,
  );
