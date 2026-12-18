import { describe, expect, it } from "vitest";
import { promptImageBudgetBytes } from "@multicode/protocol";
import { decodeUiInput, encodeUiInput } from "./ui-events.js";

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString("base64");

describe("UI input lines", () => {
  it("carries a prompt's line breaks, and its images when it has some", () => {
    expect(decodeUiInput(encodeUiInput("Fix\nthe tests").trim())).toEqual({ text: "Fix\nthe tests" });
    expect(encodeUiInput("Fix", [])).toBe('"Fix"\n');
    const line = encodeUiInput("This screen", [{ mediaType: "image/png", data: png }]);
    expect(line.endsWith("\n") && !line.slice(0, -1).includes("\n")).toBe(true);
    expect(decodeUiInput(line.trim())).toEqual({ text: "This screen", images: [{ mediaType: "image/png", data: png }] });
    // What a person types in a plain terminal is taken as it is.
    expect(decodeUiInput("/undo")).toEqual({ text: "/undo" });
    expect(decodeUiInput('{"text":"no images"}')).toEqual({ text: '{"text":"no images"}' });
  });

  it("refuses images that aren't what they say or are too large together, rather than sending the prompt without them", () => {
    const refused = { text: "This screen", error: expect.stringContaining("couldn't be sent") };
    expect(decodeUiInput(JSON.stringify({ text: "This screen", images: [{ mediaType: "image/jpeg", data: png }] }))).toEqual(refused);
    const large = `${png}${"A".repeat(promptImageBudgetBytes)}`;
    expect(decodeUiInput(JSON.stringify({ text: "This screen", images: [{ mediaType: "image/png", data: large }] }))).toEqual(refused);
  });
});
