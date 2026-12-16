import { describe, expect, test } from "bun:test";
import { pickWindow } from "../src/cdp.ts";

const page = (url: string) => ({ type: "page", url: `file:///app.asar/dist/${url}` });
const overlay = page("renderer/src/electron-renderer/spotlight/element-pick-overlay/element-pick-overlay.html");
const popout = page("renderer/index.html?popout");
const main = page("renderer/index.html");

describe("pickWindow", () => {
  test("picks the window with the Bot list over overlays and other windows", async () => {
    const scores = new Map([
      [popout, 12],
      [main, 4020],
    ]);
    expect(await pickWindow([overlay, overlay, popout, main], async (t) => scores.get(t) ?? 0)).toBe(main);
  });

  test("skips a window that doesn't answer", async () => {
    const score = async (t: ReturnType<typeof page>) => {
      if (t === popout) throw new Error("timed out");
      return 5;
    };
    expect(await pickWindow([popout, main], score)).toBe(main);
  });

  test("returns null when no page belongs to Grok Bot", async () => {
    expect(await pickWindow([{ type: "page", url: "https://example.com" }], async () => 1)).toBeNull();
  });
});
