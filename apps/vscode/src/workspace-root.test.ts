import { describe, expect, it } from "vitest";
import { isWithin, shouldOpenAsSoleWorkspaceRoot } from "./workspace-root.js";

describe("shouldOpenAsSoleWorkspaceRoot", () => {
  it("keeps a window already rooted at the managed room workspace", () => {
    expect(shouldOpenAsSoleWorkspaceRoot(["/rooms/one/workspace"], "/rooms/one/workspace")).toBe(false);
  });

  it("switches away from the participant's original checkout", () => {
    expect(shouldOpenAsSoleWorkspaceRoot(["/users/participant/idk-bro"], "/rooms/one/workspace")).toBe(true);
  });

  it("collapses a multi-root window to the managed room workspace", () => {
    expect(shouldOpenAsSoleWorkspaceRoot(
      ["/users/participant/idk-bro", "/rooms/one/workspace"],
      "/rooms/one/workspace",
    )).toBe(true);
  });

  it("on Windows knows the folder it opened by either spelling of the drive letter", () => {
    expect(shouldOpenAsSoleWorkspaceRoot(["c:\\mirrors\\workspace"], "C:\\mirrors\\workspace", "win32")).toBe(false);
    expect(shouldOpenAsSoleWorkspaceRoot(["/mirrors/Workspace"], "/mirrors/workspace", "linux")).toBe(true);
  });
});

describe("isWithin", () => {
  it("knows a folder and what is in it from its neighbours", () => {
    expect(isWithin("/work/app", "/work/app")).toBe(true);
    expect(isWithin("/work/app", "/work/app/src")).toBe(true);
    expect(isWithin("/work/app", "/work/app/..cache")).toBe(true);
    expect(isWithin("/work/app", "/work/app-2")).toBe(false);
    expect(isWithin("/work/app", "/work")).toBe(false);
  });
});
