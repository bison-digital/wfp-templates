import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as pathe from "pathe";
import * as WfpTemplates from "../../src/index.ts";
import { testName } from "../names.ts";

/** The namespace the template and its copies live in. */
export const BindingsNs = Cloudflare.WorkersForPlatforms.DispatchNamespace(
  "ManageScriptsBindingsNs",
  {
    name: testName("alchemy-wfp-ms-bindings"),
  },
);

/** The bucket and index the template binds, which a script without its own shares. */
export const TemplateVault = Cloudflare.R2.Bucket("ManageScriptsBindingsTemplateVault", {
  forceDestroy: true,
});
export const TemplateIndex = Cloudflare.Vectorize.Index("ManageScriptsBindingsTemplateIndex", {
  dimensions: 32,
  metric: "cosine",
});

/** Storage of a script's own: one bucket in the EU jurisdiction, one not, and an index. */
export const VaultA = Cloudflare.R2.Bucket("ManageScriptsBindingsVaultA", {
  jurisdiction: "eu",
  forceDestroy: true,
});
export const VaultB = Cloudflare.R2.Bucket("ManageScriptsBindingsVaultB", { forceDestroy: true });
export const IndexA = Cloudflare.Vectorize.Index("ManageScriptsBindingsIndexA", {
  dimensions: 64,
  metric: "cosine",
});

/** The D1 database and KV namespace the template binds, and one of each of a script's own. */
export const TemplateDb = Cloudflare.D1.Database("ManageScriptsBindingsTemplateDb");
export const TemplateKv = Cloudflare.KV.Namespace("ManageScriptsBindingsTemplateKv");
export const DbA = Cloudflare.D1.Database("ManageScriptsBindingsDbA");
export const KvA = Cloudflare.KV.Namespace("ManageScriptsBindingsKvA");

/**
 * The Artifacts namespace the template binds, and one of a script's own.
 * Cloudflare makes a namespace on its first repo, by a name unique across the
 * account, so each is named for the test stage.
 */
export const TemplateRepos = Cloudflare.Artifacts.Namespace("ManageScriptsBindingsTemplateRepos", {
  namespace: testName("ms-b-repos-t"),
});
export const ReposA = Cloudflare.Artifacts.Namespace("ManageScriptsBindingsReposA", {
  namespace: testName("ms-b-repos-a"),
});

/** Echoes the props its caller's binding carries. */
export const BindingsEcho = Cloudflare.Worker("ManageScriptsBindingsEcho", {
  main: pathe.resolve(import.meta.dirname, "manage-scripts-echo.ts"),
});

/**
 * The template: a bucket, an index, a D1 database, a KV namespace, an
 * Artifacts namespace, a plain-text var and a service binding, each a script
 * can give its own.
 */
export const BindingsWorker = Cloudflare.Worker(
  "ManageScriptsBindingsWorker",
  Effect.gen(function* () {
    return {
      namespace: yield* BindingsNs,
      main: pathe.resolve(import.meta.dirname, "manage-scripts-bindings-template.ts"),
      env: {
        VAULT: yield* TemplateVault,
        INDEX: yield* TemplateIndex,
        DB: yield* TemplateDb,
        KV: yield* TemplateKv,
        REPOS: yield* TemplateRepos,
        JURISDICTION: "default",
        CONTROL: Cloudflare.WorkerEntrypoint(yield* BindingsEcho, {
          entrypoint: "PropsEcho",
          props: { tenant: "template" },
        }),
      },
    };
  }),
);

/** {@link BindingsWorker}, recorded for copying. */
export const BindingsTemplate = WfpTemplates.Template(
  "ManageScriptsBindingsTemplate",
  Effect.gen(function* () {
    return { from: yield* BindingsWorker };
  }),
);

/**
 * The platform Worker.
 *
 * - `POST /scripts/:name`: `create`, with the JSON body's `bindings`.
 * - `POST /scripts/:name/update`: `update`, with the JSON body's `bindings`.
 * - `DELETE /scripts/:name`: `delete`.
 * - `GET /dispatch/:name/*`: forwards to the script.
 * - `POST /vaults/:name`: makes a bucket at runtime (`R2.WriteStorage`), or finds it.
 * - `DELETE /vaults/:name`: deletes that bucket, which must be empty.
 * - `POST /databases/:name`, `DELETE /databases/:name`: the same for a D1
 *   database (`D1.WriteD1`), found by name.
 */
export default class BindingsPlatform extends Cloudflare.Worker<BindingsPlatform>()(
  "ManageScriptsBindingsPlatform",
  { main: import.meta.filename, workersDev: true },
  Effect.gen(function* () {
    const namespace = yield* BindingsNs;
    const scripts = yield* WfpTemplates.ManageScripts(namespace, {
      templates: { main: yield* BindingsTemplate },
    });
    const dispatch = yield* Cloudflare.WorkersForPlatforms.Get(namespace);
    const vaults = yield* Cloudflare.R2.WriteStorage();
    const databases = yield* Cloudflare.D1.WriteD1();
    const databaseNamed = (name: string) =>
      databases
        .listDatabases({ name })
        .pipe(Effect.map((found) => found.find((database) => database.name === name)));

    const route = Effect.gen(function* () {
      const request = yield* HttpServerRequest;
      const parts = new URL(request.url, "http://placeholder").pathname.split("/").filter(Boolean);
      if (parts[0] === "vaults" && parts[1] && request.method === "POST") {
        const bucket = yield* vaults
          .createBucket(parts[1])
          .pipe(
            Effect.catchTag("BucketAlreadyExists", () =>
              vaults.getBucket(parts[1]!).pipe(Effect.flatMap(Effect.fromNullishOr)),
            ),
          );
        return yield* HttpServerResponse.json(bucket);
      }
      if (parts[0] === "vaults" && parts[1] && request.method === "DELETE") {
        yield* vaults.deleteBucket(parts[1]);
        return yield* HttpServerResponse.json({ deleted: parts[1] });
      }
      if (parts[0] === "databases" && parts[1] && request.method === "POST") {
        const database = yield* databases
          .createDatabase(parts[1])
          .pipe(
            Effect.catchTag("DatabaseAlreadyExists", () =>
              databaseNamed(parts[1]!).pipe(Effect.flatMap(Effect.fromNullishOr)),
            ),
          );
        return yield* HttpServerResponse.json(database);
      }
      if (parts[0] === "databases" && parts[1] && request.method === "DELETE") {
        const database = yield* databaseNamed(parts[1]);
        if (database) yield* databases.deleteDatabase(database.id);
        return yield* HttpServerResponse.json({ deleted: parts[1] });
      }
      if (parts[0] === "dispatch" && parts[1]) {
        const script = yield* dispatch.get(parts[1]).pipe(Effect.orDie);
        const response = yield* Effect.promise(() =>
          script.fetch(new Request(`https://script/${parts.slice(2).join("/")}`)),
        );
        return HttpServerResponse.fromWeb(response);
      }
      if (parts[0] === "scripts" && parts[1] && request.method === "POST") {
        // The test sends any `bindings`, including ones the template's types refuse.
        const body = (yield* request.json.pipe(Effect.orElseSucceed(() => ({})))) as {
          bindings?: any;
        };
        // JSON has no `undefined`: a `null` value stands for it.
        const bindings =
          body.bindings &&
          Object.fromEntries(
            Object.entries(body.bindings).map(([key, value]) => [key, value ?? undefined]),
          );
        const script =
          parts[2] === "update"
            ? yield* scripts.update(parts[1], { bindings })
            : yield* scripts.create(parts[1], { bindings });
        return yield* HttpServerResponse.json(script);
      }
      if (parts[0] === "scripts" && parts[1] && request.method === "DELETE") {
        yield* scripts.delete(parts[1]);
        return yield* HttpServerResponse.json({ deleted: parts[1] });
      }
      return HttpServerResponse.text("not found", { status: 404 });
    });

    return {
      fetch: route.pipe(
        Effect.catch((error: { _tag: string; message?: string }) =>
          HttpServerResponse.json({ _tag: error._tag, message: error.message }, { status: 500 }),
        ),
        Effect.catchDefect((defect) =>
          HttpServerResponse.json(
            { _tag: "Defect", message: defect instanceof Error ? defect.message : String(defect) },
            { status: 500 },
          ),
        ),
      ),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        WfpTemplates.ManageScriptsHttp,
        Cloudflare.WorkersForPlatforms.GetBinding,
        Cloudflare.R2.WriteStorageHttp,
        Cloudflare.D1.WriteD1Http,
      ),
    ),
  ),
) {}
