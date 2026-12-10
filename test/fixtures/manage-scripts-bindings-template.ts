/// <reference types="@cloudflare/workers-types" />

import type { PropsEcho } from "./manage-scripts-echo.ts";

interface BindingsTemplateEnv {
  VAULT: R2Bucket;
  INDEX: Vectorize;
  DB: D1Database;
  KV: KVNamespace;
  JURISDICTION: string;
  CONTROL: Service<PropsEcho>;
}

/**
 * The template's code. Each route reports what one of the script's bindings
 * reaches, so a test can tell the template's from a script's own:
 *
 * - `GET /vault/put/:key`: writes `key` into the script's `VAULT` bucket.
 * - `GET /vault/get/:key`: whether `VAULT` holds `key`.
 * - `GET /index`: the `INDEX` index's dimensions (each test index has its own).
 * - `GET /db/put/:key`, `GET /db/get/:key`: write `key` into, or look it up in, the script's `DB`.
 * - `GET /kv/put/:key`, `GET /kv/get/:key`: the same for its `KV` namespace.
 * - `GET /var`: the script's `JURISDICTION`.
 * - `GET /props`: the props its `CONTROL` service binding carries.
 */
export default {
  async fetch(request: Request, env: BindingsTemplateEnv): Promise<Response> {
    const [, area, op, key] = new URL(request.url).pathname.split("/");
    if (area === "vault" && op === "put" && key) {
      await env.VAULT.put(key, key);
      return Response.json({ put: key });
    }
    if (area === "vault" && op === "get" && key) {
      return Response.json({ found: (await env.VAULT.get(key)) !== null });
    }
    if (area === "db" && key) {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS seen (k TEXT PRIMARY KEY)").run();
      if (op === "put") {
        await env.DB.prepare("INSERT OR REPLACE INTO seen (k) VALUES (?)").bind(key).run();
        return Response.json({ put: key });
      }
      const row = await env.DB.prepare("SELECT k FROM seen WHERE k = ?").bind(key).first();
      return Response.json({ found: row !== null });
    }
    if (area === "kv" && key) {
      if (op === "put") {
        await env.KV.put(key, key);
        return Response.json({ put: key });
      }
      return Response.json({ found: (await env.KV.get(key)) !== null });
    }
    if (area === "index")
      return Response.json({ dimensions: (await env.INDEX.describe()).dimensions });
    if (area === "var") return Response.json({ jurisdiction: env.JURISDICTION });
    if (area === "props") return Response.json({ props: await env.CONTROL.props() });
    return new Response("bindings-template", { status: 404 });
  },
};
