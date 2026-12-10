import { describe, expect, test } from "@alchemy.run/test";
import { classChangesCrossed } from "../src/internal/classes.ts";

/**
 * `classChangesCrossed(from, to)`: the Durable Object classes a copy moving
 * from one template's recorded `exports` to another's would cross a class
 * change on. `update` refuses a move with any, before it uploads.
 */
const live = { type: "durable-object", storage: "sqlite" } as const;
const deleted = { type: "durable-object", state: "deleted" } as const;
const renamedTo = (to: string) =>
  ({ type: "durable-object", state: "renamed", renamedTo: to }) as const;

describe(
  "classChangesCrossed",
  { tags: ["unit", "provider:cloudflare", "provider:cloudflare:workersforplatforms"] },
  () => {
    test("a live class dropped by `to` is crossed", () => {
      expect(classChangesCrossed({ A: live, B: live }, { A: live, B: deleted })).toEqual(["B"]);
      // Absent altogether, as a template that never hosted it records.
      expect(classChangesCrossed({ A: live, B: live }, { A: live })).toEqual(["B"]);
      expect(classChangesCrossed({ B: live, A: live, C: live }, {})).toEqual(["A", "B", "C"]);
    });

    test("a class renamed in `to` to a live class isn't crossed", () => {
      expect(classChangesCrossed({ A: live }, { A: renamedTo("C"), C: live })).toEqual([]);
      // Renamed to a class `to` doesn't host: dropped all the same.
      expect(classChangesCrossed({ A: live }, { A: renamedTo("C") })).toEqual(["A"]);
    });

    test("a class `from` deleted and `to` hosts is crossed", () => {
      expect(classChangesCrossed({ A: live, B: deleted }, { A: live, B: live })).toEqual(["B"]);
      // Renamed away in `from` and still hosted in `to`, as a move back across a rename.
      expect(classChangesCrossed({ A: renamedTo("C"), C: live }, { A: live })).toEqual(["A", "C"]);
    });

    test("a class only `to` adds isn't crossed", () => {
      expect(classChangesCrossed({ A: live }, { A: live, C: live })).toEqual([]);
      expect(classChangesCrossed(undefined, { C: live })).toEqual([]);
    });

    test("equal exports cross nothing", () => {
      const exports = { A: live, B: deleted, C: renamedTo("D"), D: live };
      expect(classChangesCrossed(exports, exports)).toEqual([]);
      expect(classChangesCrossed(undefined, undefined)).toEqual([]);
    });

    test("a Worker entrypoint's export isn't a class", () => {
      expect(
        classChangesCrossed({ default: { type: "worker", cache: { enabled: true } } }, {}),
      ).toEqual([]);
    });
  },
);
