import test from "node:test";
import assert from "node:assert/strict";
import { feedWindow } from "../feed-window.mjs";

test("virtualized feed keeps total scroll height and mounts only nearby rows throughout a 100,000-video library", () => {
  const length = 100000, columns = 6, height = 230, gap = 30;
  const rows = Math.ceil(length / columns);
  const scrollHeight = rows * (height + gap) - gap;
  for (let offset = 0; offset < scrollHeight; offset += 10000) {
    const range = feedWindow(length, columns, height, gap, offset, 850);
    const mountedRows = Math.ceil((range.end - range.start) / columns);
    assert.equal(range.before + mountedRows * (height + gap) - gap + range.after, scrollHeight);
    assert.ok(range.end - range.start <= 60);
    assert.ok(range.start <= range.end);
  }
  assert.deepEqual(feedWindow(0, 6, 230, 30, 0, 850), { start: 0, end: 0, before: 0, after: 0 });
});

test("virtualized feed clamps both ends and retains the final partial row", () => {
  const length = 25;
  const result = feedWindow(length, 6, 230, 30, 999999, 850);
  assert.equal(result.end, length);
  assert.equal(result.after, 0);
  assert.ok(result.start < length);
});
