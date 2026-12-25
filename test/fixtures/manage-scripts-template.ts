/// <reference types="@cloudflare/workers-types" />

import { DurableObject } from "cloudflare:workers";
import type { PropsEcho } from "./manage-scripts-echo.ts";

interface TemplateEnv {
  REVISION: string;
  ECHO: Service<PropsEcho>;
  COUNTER: DurableObjectNamespace<Counter>;
  TENANT_SECRET?: string;
  KEPT_SECRET?: string;
  ADDED_SECRET?: string;
  [key: string]: unknown;
}

/** A SQLite Durable Object counting its own increments. */
export class Counter extends DurableObject<TemplateEnv> {
  increment(): number {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS hits (at INTEGER)");
    sql.exec("INSERT INTO hits VALUES (?)", Date.now());
    return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM hits").one().n;
  }
}

/**
 * The template's code, which every script `ManageScripts` creates runs.
 *
 * - `GET /revision`: the template revision this script was uploaded from.
 * - `GET /code`: which of the template's codes this script runs (`first`).
 * - `GET /counter`: increments the script's own Durable Object.
 * - `GET /secret`: the `TENANT_SECRET` the platform set on this script.
 * - `GET /secrets`: every secret the platform set on this script.
 * - `GET /props`: the props its `ECHO` service binding carries.
 * - `GET /env`: the names of every binding in its `env`.
 */
export default {
  async fetch(request: Request, env: TemplateEnv): Promise<Response> {
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/revision":
        return Response.json({ revision: env.REVISION });
      case "/code":
        return Response.json({ code: "first" });
      case "/counter":
        return Response.json({ count: await env.COUNTER.getByName("counter").increment() });
      case "/secret":
        return Response.json({ secret: env.TENANT_SECRET ?? null });
      case "/secrets":
        return Response.json({
          tenant: env.TENANT_SECRET ?? null,
          kept: env.KEPT_SECRET ?? null,
          added: env.ADDED_SECRET ?? null,
        });
      case "/props":
        return Response.json({ props: await env.ECHO.props() });
      case "/env":
        return Response.json({ keys: Object.keys(env).sort() });
      default:
        return new Response("template", { status: 404 });
    }
  },
};
