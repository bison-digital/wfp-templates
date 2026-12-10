/// <reference types="@cloudflare/workers-types" />

import { DurableObject, type WorkerEntrypoint } from "cloudflare:workers";

/** The named entrypoint the outside Worker exports: it answers its caller's `ctx.props`. */
interface Control extends WorkerEntrypoint {
  whoami(): unknown;
}

interface EntrypointTemplateEnv {
  CONTROL: Service<Control>;
  PROBE: DurableObjectNamespace<Probe>;
}

/**
 * A SQLite Durable Object that asks `CONTROL` who it is, from a call and from
 * its alarm, outside any request the platform made.
 */
export class Probe extends DurableObject<EntrypointTemplateEnv> {
  async whoami(): Promise<unknown> {
    return await this.env.CONTROL.whoami();
  }

  async arm(): Promise<string> {
    await this.ctx.storage.delete("alarmed");
    await this.ctx.storage.setAlarm(Date.now() + 1000);
    return "armed";
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.put("alarmed", await this.env.CONTROL.whoami());
  }

  async alarmed(): Promise<unknown> {
    return (await this.ctx.storage.get("alarmed")) ?? null;
  }
}

/**
 * The template's code: every route answers what `CONTROL`'s props are, as seen
 * from where it runs.
 *
 * - `GET /whoami`: from the script's `fetch`.
 * - `GET /do/whoami`: from its Durable Object.
 * - `GET /do/arm`: sets the object's alarm, which asks again when it fires.
 * - `GET /do/alarmed`: what the alarm got; 404 until it has fired.
 */
export default {
  async fetch(request: Request, env: EntrypointTemplateEnv): Promise<Response> {
    const probe = env.PROBE.getByName("probe");
    switch (new URL(request.url).pathname) {
      case "/whoami":
        return Response.json({ props: await env.CONTROL.whoami() });
      case "/do/whoami":
        return Response.json({ props: await probe.whoami() });
      case "/do/arm":
        return Response.json({ state: await probe.arm() });
      case "/do/alarmed": {
        const props = await probe.alarmed();
        return Response.json({ props }, { status: props === null ? 404 : 200 });
      }
      default:
        return new Response("entrypoint-template", { status: 404 });
    }
  },
};
