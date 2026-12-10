import { contentTypeForModule } from "@alchemy.run/cloudflare/Workers/ModuleContentType";
import { ScriptContentError } from "@alchemy.run/cloudflare/WorkersForPlatforms/WriteScripts";
import * as wfp from "@distilled.cloud/cloudflare/workers-for-platforms";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

/** A script's modules, as plain bytes. */
export interface ScriptModules {
  etag: string;
  mainModule: string;
  modules: { name: string; type: string; bytes: ArrayBuffer }[];
}

/**
 * How long a template's content can lag its upload: the content endpoint
 * served a template's previous etag for 84 s after an upload (measured,
 * 2026-12-01, vault Q74). A deploy-time read waits that window plus 25%, a
 * read every {@link STALE_CONTENT_SPACING_SECONDS} s,
 * {@link STALE_CONTENT_READS} times.
 */
export const STALE_CONTENT_SPACING_SECONDS = 3;
export const STALE_CONTENT_READS = 35;
/** The whole wait, for messages: `105 s`. */
export const STALE_CONTENT_WINDOW = `${STALE_CONTENT_SPACING_SECONDS * STALE_CONTENT_READS} s`;
export const staleContentSchedule = Schedule.max([
  Schedule.spaced(`${STALE_CONTENT_SPACING_SECONDS} seconds`),
  Schedule.recurs(STALE_CONTENT_READS),
]);

/**
 * Download a script's modules at deploy time. The etag is unquoted, as the
 * script object's is, and every part is re-typed from its name the way
 * Alchemy uploads it. No etag comparison: each caller raises its own
 * `TemplateChanged`.
 *
 * @internal
 */
export const downloadScriptModules = (params: {
  accountId: string;
  dispatchNamespace: string;
  scriptName: string;
}) =>
  Effect.gen(function* () {
    const response = yield* wfp.getDispatchNamespaceScriptContent(params);
    const chunks = Array.from(yield* Stream.runCollect(response.body));
    // Cloudflare quotes the etag header; the script object's etag isn't.
    const etag = response.etag.replace(/^(?:W\/)?"(.*)"$/, "$1");
    const { contentType } = response;
    const fail = (message: string) =>
      new ScriptContentError({
        namespace: params.dispatchNamespace,
        scriptName: params.scriptName,
        contentType,
        message,
      });
    // A service-worker script's content is `application/javascript`.
    if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
      return yield* fail(`the content is ${contentType}, not multipart/form-data`);
    }
    if (!response.cfEntrypoint) return yield* fail("the content names no entrypoint");
    const form = yield* Effect.tryPromise({
      try: () =>
        new Response(new Blob(chunks as BlobPart[]), {
          headers: { "content-type": contentType },
        }).formData(),
      catch: (cause) => fail(`the content doesn't parse as multipart/form-data: ${String(cause)}`),
    });
    // The content endpoint sends the main module as a part without a
    // filename, and re-types others (a source map arrives as JSON), so
    // every part is re-typed from its name the way Alchemy uploads it.
    const modules = yield* Effect.tryPromise({
      try: () =>
        Promise.all(
          [...form.entries()].map(async ([name, value]) => ({
            name,
            type: contentTypeForModule(name),
            bytes: await new Blob([value]).arrayBuffer(),
          })),
        ),
      catch: (cause) => fail(`a module couldn't be read: ${String(cause)}`),
    });
    return { etag, mainModule: response.cfEntrypoint, modules } satisfies ScriptModules;
  });

/** The modules as files, for an upload. */
export const toFiles = (modules: ScriptModules): File[] =>
  modules.modules.map(({ name, type, bytes }) => new File([bytes], name, { type }));
