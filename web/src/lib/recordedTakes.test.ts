import { expect, test } from "bun:test";
import { type RecordedTake, retainedTakes } from "./recordedTakes";

function take(id: string, createdAt: number, bytes = 1): RecordedTake {
  return { id, projectId: "test-project", mode: "sequence", blob: { size: bytes } as Blob, filename: id, createdAt, completed: 1, total: 2 };
}

test("keeps up to four newest takes and de-duplicates IDs", () => {
  const older = take("a", 1);
  const newer = take("a", 8);
  expect(retainedTakes([older, newer, take("b", 3), take("c", 5), take("d", 6), take("e", 4)]))
    .toEqual([newer, take("d", 6), take("c", 5), take("e", 4)]);
});

test("preserves newest complete and partial takes within the shared byte cap", () => {
  const bytes = 64 * 1024 * 1024;
  const oldest = take("oldest", 1, bytes);
  const previous = take("previous", 2, bytes);
  const partial: RecordedTake = { ...take("partial", 3, bytes), issue: "sourceLost", shotId: "shot-2" };
  expect(retainedTakes([oldest, previous, partial])).toEqual([partial, previous]);
});
