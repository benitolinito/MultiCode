import { describe, expect, it } from "vitest";
import type { RoomParticipant } from "./index.js";
import { participantLabel, promptAuthor, promptByline, sameParticipantName } from "./names.js";

const person = (id: string, name: string, extra: Partial<RoomParticipant> = {}): RoomParticipant => ({ id, name, joinedAt: "", host: false, synced: true, capabilities: ["viewer"], ...extra });
const host = person("host", "Ben", { host: true });

describe("sameParticipantName", () => {
  it.each([["Grace", "GRACE"], ["Grace", "Gr\u200bace"], ["Grace", "\ufeffGrace\u2060"], ["Grace", "Ｇｒａｃｅ"], ["Ada Lovelace", "Ada\u00a0 Lovelace"], ["Ada", "Ada\u3164"], ["Ada", "\u0410d\u0430"], ["Ben", "\u0392en"], ["PETER", "\u0420\u0415\u0422\u0415R"]])("reads %j and %j as one name", (left, right) => {
    expect(sameParticipantName(left, right)).toBe(true);
  });
  it.each([["Zoe", "Zoë"], ["Ada", "Adam"]])("tells %j from %j", (left, right) => {
    expect(sameParticipantName(left, right)).toBe(false);
  });
});

describe("participantLabel", () => {
  const label = (participants: RoomParticipant[], id: string, selfId?: string) => participantLabel({ participants, selfId }, participants.find((participant) => participant.id === id)!);

  it("shows an ordinary name as it is, whatever script it is in", () => {
    for (const name of ["Ada", "می\u200cخواهم", "क्\u200dष", "\u200fדנה", "Ada (Berlin)", "Ольга Сорока", "Νίκος", "Ada Ольга", "山田 Taro", "Hosting Ada (hosted)", "Ada [dev]"]) expect(label([host, person("3f2a9c1b-1", name)], "3f2a9c1b-1")).toBe(name);
  });

  it("adds the id to everyone who shares a name, but never to the host, their window or this client's own person", () => {
    const people = [host, person("aaaaaaaa-1", "Grace"), person("bbbbbbbb-2", "gr\u200bace"), person("cccccccc-3", "BEN"), person("dddddddd-4", "Ben", { hostWindow: true })];
    expect(people.map(({ id }) => label(people, id))).toEqual(["Ben", "Grace (aaaaaaaa)", "gr\u200bace (bbbbbbbb)", "BEN (cccccccc)", "Ben"]);
    expect(label(people, "aaaaaaaa-1", "aaaaaaaa-1")).toBe("Grace");
  });

  it("tells an absent author from whoever has the name now", () => {
    expect(participantLabel({ participants: [host, person("bbbbbbbb-2", "Grace")] }, { id: "aaaaaaaa-1", name: "Grace" })).toBe("Grace (aaaaaaaa)");
  });

  it("adds the id to a name that reads as a client's own words, or as nothing", () => {
    for (const name of ["You", "yOu\u200b", "Host", "\u200b", "Ada (you)", "Grace (aaaaaaaa)", "Ada (edited by Grace)", "Ada (edited by Grace (3f9c21aa))", "You (edited by Grace (aaaaaaaa))", "Ben (host's window)", "Ben [host]", "Ben (host).", "Ben 【Host】", "Ben ( you )", "Ben (aaaaaaaa) ok", "Ben (id aaaaaaaa)"]) expect(label([host, person("3f2a9c1b-1", name)], "3f2a9c1b-1")).toBe(`${name} (3f2a9c1b)`);
  });

  it("adds the id to a name that mixes alphabets within a word, or that looks Latin like another's here", () => {
    for (const name of ["Gr\u0430ce", "\u0392en", "\u0410\u03bf"]) expect(label([host, person("3f2a9c1b-1", name)], "3f2a9c1b-1")).toBe(`${name} (3f2a9c1b)`);
    // Every letter Cyrillic: only someone called "Cop" makes it a copy.
    const cop = "\u0421\u043e\u0440";
    expect(label([host, person("3f2a9c1b-1", cop)], "3f2a9c1b-1")).toBe(cop);
    expect(label([host, person("aaaaaaaa-1", "Cop"), person("3f2a9c1b-1", cop)], "3f2a9c1b-1")).toBe(`${cop} (3f2a9c1b)`);
  });

  it("adds the id to an overlong name without reading all of it", () => {
    const long = "(".repeat(5_000_000), start = performance.now();
    expect(label([host, person("3f2a9c1b-1", long)], "3f2a9c1b-1").endsWith(" (3f2a9c1b)")).toBe(true);
    expect(label([host, person("3f2a9c1b-1", " ".repeat(66_000))], "3f2a9c1b-1").endsWith(" (3f2a9c1b)")).toBe(true);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe("promptAuthor", () => {
  const people = { participants: [host, person("aaaaaaaa-1", "Grace"), person("bbbbbbbb-2", "Grace")], selfId: "host" };
  it("names the author, and everyone who changed the prompt since", () => {
    expect(promptAuthor(people, { participantId: "host", participantName: "Ben" })).toBe("You");
    expect(promptAuthor(people, { participantId: "host", participantName: "Ben", editedBy: [{ participantId: "bbbbbbbb-2", participantName: "Grace" }] })).toBe("You (edited by Grace (bbbbbbbb))");
    expect(promptAuthor(people, { participantId: "aaaaaaaa-1", participantName: "Grace", editedBy: [{ participantId: "host", participantName: "Ben" }] })).toBe("Grace (aaaaaaaa) (edited by You)");
  });
  it("gives the author and the editors apart, for a client with a place for each", () => {
    expect(promptByline(people, { participantId: "aaaaaaaa-1", participantName: "Grace", editedBy: [{ participantId: "host", participantName: "Ben" }] })).toEqual({ author: "Grace (aaaaaaaa)", editors: "edited by You" });
    expect(promptByline(people, { participantId: "host", participantName: "Ben" })).toEqual({ author: "You" });
  });
});
