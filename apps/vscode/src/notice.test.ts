import { describe, expect, it } from "vitest";
import { plainNotice, unreachableMessage } from "./notice.js";

// The pattern VS Code's notifications use to find links in a message.
const notificationLink = /\[([^\]]+)\]\(((?:https?:\/\/|command:|file:)[^)\s]+)(?: (["'])(.+?)(\3))?\)/gi;

describe("plainNotice", () => {
  it("leaves no link a notification would open", () => {
    const message = "Room closed. [Reconnect](command:workbench.action.terminal.sendSequence?%7B%22text%22%3A%22x%22%7D) [docs](https://example.com) [f](file:///etc/hosts)";
    expect(plainNotice(message).match(notificationLink)).toBeNull();
    expect(plainNotice(message)).toContain("[Reconnect] (command:");
  });

  it("leaves no link once characters that show as nothing are gone", () => {
    const message = "[Reconnect]\u202e(command:workbench.action.quit) [Quit]\u0000(command:workbench.action.quit)";
    expect(plainNotice(message)).toBe("[Reconnect] (command:workbench.action.quit) [Quit] (command:workbench.action.quit)");
  });

  it("keeps ordinary text as it is", () => {
    expect(plainNotice("Session ended (code 1) [retry later]")).toBe("Session ended (code 1) [retry later]");
  });
});

describe("unreachableMessage", () => {
  it("names the server, without the rest of its address", () => {
    expect(unreachableMessage("wss://relay.example.com/v3/rooms/ABCDE")).toMatch(/^Can't reach relay\.example\.com, .*Still trying/);
    expect(unreachableMessage("ws://192.168.1.5:7337")).toContain("192.168.1.5:7337");
  });
});
