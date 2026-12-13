import { describe, expect, it } from "vitest";
import { hostingRepositoryWarning } from "./host-workspace.js";

describe("hostingRepositoryWarning", () => {
  it("warns that uncommitted changes must be cleared before hosting", () => {
    expect(hostingRepositoryWarning({ dirty: true, operationInProgress: false })).toMatch(/clean Git working tree with no uncommitted changes/i);
  });

  it("warns about an in-progress Git operation first", () => {
    expect(hostingRepositoryWarning({ dirty: true, operationInProgress: true })).toMatch(/Finish the current Git operation/i);
  });

  it("allows a clean checkout", () => {
    expect(hostingRepositoryWarning({ dirty: false, operationInProgress: false })).toBeUndefined();
  });
});
