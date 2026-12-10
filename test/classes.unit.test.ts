import { describe, expect, test } from "@alchemy.run/test";
import { classTombstones, droppedClasses, recordedExports } from "../src/internal/classes.ts";

/**
 * A template's record of its Durable Object classes: the live classes of its
 * Worker's last upload, and every class its uploads have dropped or renamed,
 * as `exports` tombstones. Copies carry the whole record, so a copy that
 * hosts a class follows the drop or rename, and one that doesn't is
 * unchanged.
 */
const live = { type: "durable-object", storage: "sqlite" } as const;
const deleted = { type: "durable-object", state: "deleted" } as const;
const renamedTo = (to: string) =>
  ({ type: "durable-object", state: "renamed", renamedTo: to }) as const;

describe(
  "a template's class record",
  { tags: ["unit", "provider:cloudflare", "provider:cloudflare:workersforplatforms"] },
  () => {
    test("an upload's tombstones join the record, and its live classes stay live", () => {
      expect(recordedExports({ A: live, B: deleted }, undefined)).toEqual({ A: live, B: deleted });
      expect(recordedExports({ A: live }, { A: live, B: deleted })).toEqual({
        A: live,
        B: deleted,
      });
    });

    test("a rename chain points at the current class", () => {
      // A renamed to C, then C renamed to D: both point at D.
      const first = recordedExports({ A: renamedTo("C"), C: live }, undefined);
      expect(recordedExports({ C: renamedTo("D"), D: live }, first)).toEqual({
        A: renamedTo("D"),
        C: renamedTo("D"),
        D: live,
      });
    });

    test("a class renamed and later deleted is deleted", () => {
      const renamed = recordedExports({ A: renamedTo("B"), B: live }, undefined);
      expect(classTombstones(renamed, { B: deleted })).toEqual({ A: deleted, B: deleted });
    });

    test("a class name in use again is live, not a tombstone", () => {
      expect(classTombstones({ A: live, X: deleted }, { A: live, X: live })).toEqual({});
      expect(recordedExports({ A: live, X: live }, { A: live, X: deleted })).toEqual({
        A: live,
        X: live,
      });
    });

    test("droppedClasses names the deleted and renamed classes", () => {
      expect([...droppedClasses({ A: renamedTo("B"), B: live, X: deleted })].sort()).toEqual([
        "A",
        "X",
      ]);
      expect(droppedClasses(undefined).size).toBe(0);
    });
  },
);
