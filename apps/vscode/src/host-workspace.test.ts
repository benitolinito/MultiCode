import { describe, expect, it } from "vitest";
import { hostingRepositoryWarning, sensitiveFilesQuestion } from "./host-workspace.js";

describe("hostingRepositoryWarning", () => {
  it("warns that uncommitted changes must be cleared before hosting, and names them", () => {
    expect(hostingRepositoryWarning({ dirty: true, operationInProgress: false })).toMatch(/clean Git working tree with no uncommitted changes/i);
    expect(hostingRepositoryWarning({ dirty: true, operationInProgress: false, changedPaths: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"] })).toMatch(/Uncommitted: a\.ts, b\.ts, c\.ts, d\.ts, e\.ts and 2 more\.$/);
  });

  it("warns about an in-progress Git operation first", () => {
    expect(hostingRepositoryWarning({ dirty: true, operationInProgress: true })).toMatch(/Finish the current Git operation/i);
  });

  it("allows a clean checkout", () => {
    expect(hostingRepositoryWarning({ dirty: false, operationInProgress: false, changedPaths: [] })).toBeUndefined();
  });
});

describe("sensitiveFilesQuestion", () => {
  it("names the files and who receives them", () => {
    expect(sensitiveFilesQuestion([".env.test", "certs/dev.pem"]).detail).toMatch(/\.env\.test and certs\/dev\.pem\. Everyone who joins/);
  });
});
