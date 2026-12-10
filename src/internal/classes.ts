import type { WorkerUploadMetadata } from "@alchemy.run/cloudflare/Workers/Worker";
import type * as workers from "@distilled.cloud/cloudflare/workers";

/**
 * The Durable Object classes a dispatch-namespace Worker's deploys have
 * deleted or renamed, as `exports` tombstones: the record from its previous
 * deploy, with this upload's tombstones applied. A rename chain points at the
 * current class (`A -> C`, then `C -> D`, records `A -> D` and `C -> D`), a
 * class renamed and later deleted is deleted, and a class name in use again is
 * live, not a tombstone. Cloudflare accepts a tombstone for a class a script
 * doesn't host, and repeats as no-ops, so a copy of the Worker can carry the
 * whole record: a copy that hosts the class follows the drop or rename, and
 * one that doesn't is unchanged.
 *
 * @internal
 */
export const classTombstones = (
  previous: WorkerUploadMetadata["exports"],
  current: workers.PutScriptRequest["metadata"]["exports"],
): Record<string, workers.PutScriptMetadataExport> => {
  const record: Record<string, workers.PutScriptMetadataExport> = {};
  for (const [name, entry] of Object.entries(previous ?? {})) {
    if (entry?.state === "deleted" || entry?.state === "renamed") record[name] = entry;
  }
  for (const [name, entry] of Object.entries(current ?? {})) {
    if (entry?.state !== "deleted" && entry?.state !== "renamed") continue;
    for (const [from, earlier] of Object.entries(record)) {
      if (earlier.state === "renamed" && earlier.renamedTo === name) {
        record[from] =
          entry.state === "deleted" ? entry : { ...earlier, renamedTo: entry.renamedTo };
      }
    }
    record[name] = entry;
  }
  for (const [name, entry] of Object.entries(current ?? {})) {
    if (entry !== undefined && entry.state === undefined) delete record[name];
  }
  return record;
};

/**
 * The `exports` a dispatch-namespace Worker's upload records: the live entries
 * of `current` plus the tombstones its deploys have left ({@link classTombstones}).
 *
 * @internal
 */
export const recordedExports = (
  current: workers.PutScriptRequest["metadata"]["exports"],
  previous: WorkerUploadMetadata["exports"],
): NonNullable<WorkerUploadMetadata["exports"]> => ({
  ...Object.fromEntries(
    Object.entries(current ?? {}).filter(
      ([, entry]) => entry !== undefined && entry.state === undefined,
    ),
  ),
  ...classTombstones(previous, current),
});

/** The class names whose state is `deleted` or `renamed`. */
export const droppedClasses = (exports: WorkerUploadMetadata["exports"]): Set<string> =>
  new Set(
    Object.entries(exports ?? {})
      .filter(([, entry]) => entry?.state === "deleted" || entry?.state === "renamed")
      .map(([name]) => name),
  );

/** Whether `exports` hosts `name` as a live Durable Object class. */
const hostsClass = (exports: WorkerUploadMetadata["exports"], name: string | undefined) => {
  const entry = name === undefined ? undefined : exports?.[name];
  return entry?.type === "durable-object" && entry.state === undefined;
};

/**
 * The Durable Object classes a copy would cross a class change on, moving
 * from a template whose upload recorded `from` to one that recorded `to`,
 * sorted: a class `from` hosts that `to` neither hosts nor renamed to a
 * class it hosts, whose data the move would delete; and a class `to` hosts
 * that `from` deleted or renamed, which the copy already dropped and the move
 * would host again. `update` refuses a move with any, before it uploads.
 *
 * @internal
 */
export const classChangesCrossed = (
  from: WorkerUploadMetadata["exports"],
  to: WorkerUploadMetadata["exports"],
): string[] => {
  const crossed = new Set<string>();
  for (const name of Object.keys(from ?? {})) {
    if (!hostsClass(from, name) || hostsClass(to, name)) continue;
    const entry = to?.[name];
    if (entry?.state === "renamed" && hostsClass(to, entry.renamedTo)) continue;
    crossed.add(name);
  }
  for (const name of Object.keys(to ?? {})) {
    const entry = from?.[name];
    if (!hostsClass(to, name) || entry?.type !== "durable-object") continue;
    if (entry.state === "deleted" || entry.state === "renamed") crossed.add(name);
  }
  return [...crossed].sort();
};
