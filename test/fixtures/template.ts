import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as WfpTemplates from "../../src/index.ts";
import { testName } from "../names.ts";

/** The namespace each case's template lives in. */
export const TemplateNs = Cloudflare.WorkersForPlatforms.DispatchNamespace("TemplateNs", {
  name: testName("template"),
});

/**
 * A script hosting a SQLite Durable Object class per name, answering with
 * `marker` so two builds of the same classes differ.
 */
export const classesScript = (classes: readonly string[], marker = "") =>
  `import { DurableObject } from "cloudflare:workers";\n${classes
    .map((c) => `export class ${c} extends DurableObject {}`)
    .join("\n")}\nexport default { fetch: () => new Response(${JSON.stringify(marker)}) };\n`;

/**
 * A Durable Object binding per entry, by binding name: a class, and the class
 * it's `renamedFrom`, if any. A binding that keeps its name and changes its
 * class renames the class.
 */
export type ClassBindings = Record<string, { className: string; renamedFrom?: string }>;

/**
 * A template Worker in {@link TemplateNs} hosting `bindings`' classes, with
 * plain-text `vars`, and the `Template` recording it.
 */
export const templateOf = (
  id: string,
  options: { name: string; bindings: ClassBindings; vars?: Record<string, string> },
) =>
  Effect.gen(function* () {
    const namespace = yield* TemplateNs;
    const worker = yield* Cloudflare.Worker(`${id}Worker`, {
      name: options.name,
      namespace,
      script: classesScript(Object.values(options.bindings).map((b) => b.className)),
      env: {
        ...options.vars,
        ...Object.fromEntries(
          Object.entries(options.bindings).map(([binding, { className, renamedFrom }]) => [
            binding,
            Cloudflare.DurableObject(binding, {
              className,
              ...(renamedFrom === undefined ? {} : { renamedFrom }),
            }),
          ]),
        ),
      },
    });
    const template = yield* WfpTemplates.Template(id, { from: worker });
    return { namespace, worker, template };
  });

export const recordName = testName("tpl-record");
export const lineageCanaryName = testName("tpl-lineage-canary");
export const lineageStableName = testName("tpl-lineage-stable");
export const migrationName = testName("tpl-migration");
export const migrationCopyName = testName("tpl-migration-copy");
