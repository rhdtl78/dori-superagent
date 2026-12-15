import { describe, expect, test } from "bun:test";
import { parseMeshRef } from "../src/runtime/types.ts";

describe("parseMeshRef", () => {
  test.each([
    ["hc:box-2/t2h", { runtime: "hc", id: "box-2/t2h" }],
    ["box-2/t2h", { runtime: "hc", id: "box-2/t2h" }],
    ["hc:t2h", undefined],
    ["t2h", undefined],
    ["hc:../t2h", undefined],
    ["hc:a/b/t2h", undefined],
    ["hc:Box/t2h", undefined],
    ["herdr:box-2/t2h", undefined],
    ["box-2/w1:p3", undefined],
  ] as const)("parseMeshRef(%p)", (text, want) => {
    expect(parseMeshRef(text)).toEqual(want);
  });
});
