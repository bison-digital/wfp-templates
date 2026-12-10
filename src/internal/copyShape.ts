import type { WorkerUploadMetadata } from "@alchemy.run/cloudflare/Workers/Worker";

/**
 * A template's recorded upload shape, rewritten to be the identity of the
 * script `to`. A script is its own Worker: bindings the template made to itself
 * name the script instead, and its identity is its own name.
 *
 * @internal
 */
export const copyShape = (
  shape: WorkerUploadMetadata,
  from: string,
  to: string,
): WorkerUploadMetadata => ({
  ...shape,
  bindings: shape.bindings?.map((binding) => {
    if (binding.type === "plain_text" && binding.name === "ALCHEMY_WORKER_NAME") {
      return { ...binding, text: to };
    }
    if (binding.type === "durable_object_namespace" && binding.scriptName === from) {
      const { scriptName: _scriptName, ...own } = binding;
      return own;
    }
    if (binding.type === "service" && binding.service === from) {
      return { ...binding, service: to };
    }
    return binding;
  }),
});
