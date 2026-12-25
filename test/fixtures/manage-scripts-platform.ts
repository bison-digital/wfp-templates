import * as Cloudflare from "@alchemy.run/cloudflare";
import type { Secret } from "@alchemy.run/cloudflare/SecretsStore/Secret";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as WfpTemplates from "../../src/index.ts";
import { ManageScriptsNs, ManageScriptsOtherNs, Template } from "./manage-scripts-shared.ts";

interface CreateBody {
  tags?: string[];
  secrets?: Record<string, string>;
  bindings?: Record<string, Record<string, unknown>>;
}

const redacted = (secrets: Record<string, string> | undefined) =>
  secrets &&
  Object.fromEntries(Object.entries(secrets).map(([key, value]) => [key, Redacted.make(value)]));

const statusOf = (tag: string) =>
  tag === "ScriptAlreadyExists"
    ? 409
    : tag === "ScriptNotFound"
      ? 404
      : tag === "InvalidTags" || tag === "InvalidScriptName"
        ? 400
        : tag === "TemplateChanged"
          ? 409
          : 500;

/**
 * The init of an Effect-native platform Worker that holds a `ManageScripts` client for
 * a template ({@link Template} by default) and exposes every client method over HTTP. A failure
 * answers with its `_tag`, so the test can assert typed errors.
 *
 * - `POST /scripts/:name` (`{ tags, secrets, bindings }`): `create`.
 * - `POST /scripts/:name/update` (`{ secrets, bindings }`): `update`.
 * - `GET /scripts/:name`: `get` (`null` when missing).
 * - `GET /scripts?tag=`: `list`.
 * - `DELETE /scripts/:name`: `delete`.
 * - `PUT /scripts/:name/secrets/:key` (text body) and `DELETE`: `putSecret`, `deleteSecret`.
 * - `PUT /scripts/:name/tags` (`string[]`): `setTags`.
 * - `GET /dispatch/:name/*`: forwards to the script through the namespace's `Get` binding.
 * - `GET /env`: this Worker's own binding names.
 * - `GET /template-version`: the client's `templateVersion`.
 * - `/other/scripts/…` and `/other/dispatch/…`: the same, for a second
 *   `ManageScripts` that copies the same template into {@link ManageScriptsOtherNs}.
 *
 * `?name=` names the script instead of the path (`POST /scripts?name=.`), for
 * names a URL path resolves away.
 *
 * With `tokenOf`, both `ManageScripts` read their API token from that Secrets
 * Store secret instead of minting one.
 */
export const platformOf = <E, R, TE = never, TR = never>(
  templateOf: Effect.Effect<WfpTemplates.Template, E, R>,
  tokenOf?: Effect.Effect<Secret, TE, TR>,
) =>
  Effect.gen(function* () {
    const namespace = yield* ManageScriptsNs;
    const template = yield* templateOf;
    const token = tokenOf ? yield* tokenOf : undefined;
    const own = {
      scripts: yield* WfpTemplates.ManageScripts(namespace, {
        templates: { main: template },
        token,
      }),
      dispatch: yield* Cloudflare.WorkersForPlatforms.Get(namespace),
    };
    const otherNamespace = yield* ManageScriptsOtherNs;
    const other = {
      scripts: yield* WfpTemplates.ManageScripts(otherNamespace, {
        templates: { main: template },
        token,
      }),
      dispatch: yield* Cloudflare.WorkersForPlatforms.Get(otherNamespace),
    };
    const env = yield* Cloudflare.WorkerEnvironment;

    const route = Effect.gen(function* () {
      const request = yield* HttpServerRequest;
      const url = new URL(request.url, "http://placeholder");
      const path = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      const { scripts, dispatch } = path[0] === "other" ? other : own;
      const parts = path[0] === "other" ? path.slice(1) : path;
      const method = request.method;

      if (parts[0] === "template-version") {
        return yield* HttpServerResponse.json({
          templateVersion: yield* scripts.templateVersion("main"),
        });
      }
      if (parts[0] === "env") {
        return yield* HttpServerResponse.json({ keys: Object.keys(env).sort() });
      }
      if (parts[0] === "dispatch" && parts[1]) {
        const script = yield* dispatch.get(parts[1]).pipe(Effect.orDie);
        const response = yield* Effect.promise(() =>
          script.fetch(new Request(`https://script/${parts.slice(2).join("/")}`)),
        );
        return HttpServerResponse.fromWeb(response);
      }
      if (parts[0] !== "scripts") return HttpServerResponse.text("not found", { status: 404 });

      const named = url.searchParams.get("name");
      const name = named ?? parts[1];
      // What follows the name: `update`, `tags`, `secrets/:key`.
      const sub = named === null ? parts.slice(2) : parts.slice(1);
      if (!name && method === "GET") {
        const tag = url.searchParams.get("tag") ?? undefined;
        return yield* HttpServerResponse.json(yield* scripts.list(tag ? { tag } : undefined));
      }
      if (!name) return HttpServerResponse.text("not found", { status: 404 });

      if (sub.length === 0 && method === "POST") {
        const body = (yield* request.json) as CreateBody;
        const created = yield* scripts.create(name, {
          tags: body.tags,
          bindings: body.bindings as any,
          secrets: redacted(body.secrets),
        });
        return yield* HttpServerResponse.json(created);
      }
      if (sub.length === 0 && method === "GET") {
        return yield* HttpServerResponse.json((yield* scripts.get(name)) ?? null);
      }
      if (sub.length === 0 && method === "DELETE") {
        yield* scripts.delete(name);
        return yield* HttpServerResponse.json({ deleted: name });
      }
      if (sub[0] === "update" && method === "POST") {
        const body = (yield* request.json) as Pick<CreateBody, "bindings" | "secrets">;
        return yield* HttpServerResponse.json(
          yield* scripts.update(name, {
            bindings: body.bindings as any,
            secrets: redacted(body.secrets),
          }),
        );
      }
      if (sub[0] === "tags" && method === "PUT") {
        const tags = (yield* request.json) as string[];
        yield* scripts.setTags(name, tags);
        return yield* HttpServerResponse.json({ tags });
      }
      if (sub[0] === "secrets" && sub[1] && method === "PUT") {
        yield* scripts.putSecret(name, sub[1], Redacted.make(yield* request.text));
        return yield* HttpServerResponse.json({ put: sub[1] });
      }
      if (sub[0] === "secrets" && sub[1] && method === "DELETE") {
        yield* scripts.deleteSecret(name, sub[1]);
        return yield* HttpServerResponse.json({ deleted: sub[1] });
      }
      return HttpServerResponse.text("not found", { status: 404 });
    });

    return {
      fetch: route.pipe(
        Effect.catch((error: { _tag: string; message?: string }) =>
          HttpServerResponse.json(
            { _tag: error._tag, message: error.message },
            { status: statusOf(error._tag) },
          ),
        ),
        // A dispatch whose script throws (not ready yet, or missing) answers
        // its message, so a test can tell the two apart.
        Effect.catchDefect((defect) =>
          HttpServerResponse.json({ _tag: "Defect", message: String(defect) }, { status: 500 }),
        ),
      ),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(WfpTemplates.ManageScriptsHttp, Cloudflare.WorkersForPlatforms.GetBinding),
    ),
  );

/** The platform for {@link Template}. */
export const platform = platformOf(Template);
