import { describe, expect, it } from "vitest";
import { plainNotice } from "./notice.js";

// The pattern VS Code's notifications use to find links in a message.
const notificationLink = /\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^\)\s]+)(?: (["'])(.+?)(\3))?\)/gi;

describe("plainNotice", () => {
  it("leaves no link a notification would open", () => {
    const message = "Room closed. [Reconnect](command:workbench.action.terminal.sendSequence?%7B%22text%22%3A%22x%22%7D) [docs](https://example.com) [f](file:///etc/hosts)";
    expect(plainNotice(message).match(notificationLink)).toBeNull();
    expect(plainNotice(message)).toContain("[Reconnect] (command:");
  });

  it("keeps ordinary text as it is", () => {
    expect(plainNotice("Session ended (code 1) [retry later]")).toBe("Session ended (code 1) [retry later]");
  });
});
