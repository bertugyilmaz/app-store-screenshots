import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { openDevice } from "@/lib/deck";
import { DEFAULT_PROJECT, starterDecks } from "@/lib/defaults";
import {
  ALL_DEVICES,
  DEVICES,
  canvasSize,
  deviceForOrientation,
  getExportSizes,
  orientationOf,
  supportsLandscape,
  validOrientation,
} from "@/lib/devices";
import { exportFolder, exportPlan } from "@/lib/export-plan";
import { screenshotIssues } from "@/lib/export-assets";
import { setImage } from "@/lib/image-cache";
import { bezelGeometry, captureFits, frameAssetPaths, setFrameAssets, type FrameFile, type MeasuredFrame } from "@/lib/frame-assets";
import { elementRects, selectableLayouts } from "@/lib/layouts";
import { measureFrame } from "@/lib/measure-frame";
import { normalizeProject, openProject } from "@/lib/project-schema";
import type { Device, ProjectState, Slide } from "@/lib/types";

// Standard iPhone and iPad screenshots in landscape (games, video, drawing):
// each is its own deck beside the portrait one, like iPhone Duo.

const TURNED = { iphone: "iphone-landscape", ipad: "ipad-landscape" } as const;
const size = (w: number, h: number) => expect.objectContaining({ w, h });

const bezels: Partial<Record<FrameFile, MeasuredFrame>> = {};
beforeAll(async () => {
  for (const name of ["iphone-portrait", "ipad-portrait"] as const) {
    const file = fileURLToPath(new URL(`../../public/frames/${name}.png`, import.meta.url));
    bezels[name] = await measureFrame(await readFile(file), `/frames/${name}.png`);
  }
});
afterEach(() => setFrameAssets({}));

describe("landscape iPhone and iPad targets", () => {
  it("pairs each standard device with a landscape deck the Orientation menu opens", () => {
    for (const [portrait, landscape] of Object.entries(TURNED) as [Device, Device][]) {
      expect(supportsLandscape(portrait)).toBe(true);
      expect(deviceForOrientation(portrait, "landscape")).toBe(landscape);
      expect(deviceForOrientation(landscape, "portrait")).toBe(portrait);
      expect(orientationOf(landscape, "portrait")).toBe("landscape");
      expect(validOrientation(portrait, "landscape")).toBe("portrait");
      expect(DEVICES[landscape].platform).toBe("ios");
      expect(DEVICES[landscape].label).toContain(DEVICES[portrait].label);
    }
  });

  it("designs on a real landscape canvas and exports App Store Connect's landscape sizes", () => {
    expect(canvasSize("iphone-landscape", "landscape")).toEqual({ cW: 2868, cH: 1320 });
    expect(getExportSizes("iphone-landscape", "landscape")).toEqual([
      size(2868, 1320), size(2778, 1284), size(2622, 1206), size(2436, 1125),
    ]);
    expect(canvasSize("ipad-landscape", "landscape")).toEqual({ cW: 2752, cH: 2064 });
    expect(getExportSizes("ipad-landscape", "landscape")).toEqual([size(2752, 2064), size(2732, 2048)]);
  });

  it("leaves the portrait targets exactly as they were", () => {
    expect(canvasSize("iphone", "portrait")).toEqual({ cW: 1320, cH: 2868 });
    expect(getExportSizes("iphone", "portrait")).toEqual([
      size(1320, 2868), size(1284, 2778), size(1206, 2622), size(1125, 2436),
    ]);
    expect(canvasSize("ipad", "portrait")).toEqual({ cW: 2064, cH: 2752 });
    expect(getExportSizes("ipad", "portrait")).toEqual([size(2064, 2752), size(2048, 2732)]);
  });

  it("never shares an export folder between two decks", () => {
    const folders = ALL_DEVICES.flatMap((device) =>
      (["portrait", "landscape"] as const).flatMap((orientation) =>
        getExportSizes(device, orientation).map((s) => exportFolder({ ...DEFAULT_PROJECT, device, orientation }, s, "en") + `|${device}`),
      ),
    );
    const byFolder = new Map<string, Set<string>>();
    for (const entry of folders) {
      const [folder, device] = entry.split("|");
      byFolder.set(folder, (byFolder.get(folder) ?? new Set()).add(device));
    }
    for (const [folder, devices] of byFolder) expect([...devices], folder).toHaveLength(1);
    expect(exportFolder({ ...DEFAULT_PROJECT, device: "iphone-landscape", orientation: "landscape" }, { w: 2868, h: 1320 }, "en"))
      .toBe("ios/iphone-landscape/2868x1320/en");
  });
});

describe("landscape frames", () => {
  it("turns Apple's portrait bezel instead of stretching it, and keeps the screen at the capture's aspect", () => {
    setFrameAssets(bezels);
    for (const device of Object.values(TURNED)) {
      const g = bezelGeometry(device)!;
      const { cW, cH } = canvasSize(device, "landscape");
      expect(g.aspect, device).toBeGreaterThan(1);
      expect(g.image?.rotate, device).toBe(true);
      expect(g.image?.src).toMatch(device.startsWith("iphone") ? /iphone-portrait/ : /ipad-portrait/);
      // A landscape capture at every accepted size fills the screen: no letterbox, no crop beyond tolerance.
      for (const s of getExportSizes(device, "landscape")) expect(captureFits(s, g.screenAspect, device), `${device} ${s.w}x${s.h}`).toBe(true);
      // A portrait capture would be visibly wrong, so it is letterboxed rather than cropped or stretched.
      expect(captureFits({ w: cH, h: cW }, g.screenAspect, device)).toBe(false);
    }
  });

  it("uses a landscape bezel file when the user adds one", () => {
    const portrait = bezels["iphone-portrait"]!;
    setFrameAssets({ ...bezels, "iphone-landscape": { ...portrait, src: "/frames/iphone-landscape.png", width: portrait.height, height: portrait.width, screen: { x: portrait.screen.y, y: portrait.screen.x, w: portrait.screen.h, h: portrait.screen.w } } });
    const g = bezelGeometry("iphone-landscape")!;
    expect(g.image).toEqual({ src: "/frames/iphone-landscape.png", rotate: false });
    expect(frameAssetPaths("iphone-landscape", "landscape")).toEqual(["/frames/iphone-landscape.png"]);
  });

  it("still draws a landscape frame before or without Apple's bezels", () => {
    for (const device of Object.values(TURNED)) {
      const g = bezelGeometry(device)!;
      expect(g, device).toBeTruthy();
      expect(g.aspect, device).toBeGreaterThan(1);
      const { cW, cH } = canvasSize(device, "landscape");
      expect(captureFits({ w: cW, h: cH }, g.screenAspect, device), device).toBe(true);
    }
  });
});

describe("landscape placements", () => {
  const slide = (layout: Slide["layout"]): Slide => ({ id: layout, layout, label: { en: "L" }, headline: { en: "H" }, screenshot: "" });
  const inside = (r: { x: number; y: number; width: number; height: number }, cW: number, cH: number) =>
    r.x >= -0.5 && r.y >= -0.5 && r.x + r.width <= cW + 0.5 && r.y + r.height <= cH + 0.5;
  const overlap = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
    a.x < b.x + b.width - 0.5 && b.x < a.x + a.width - 0.5 && a.y < b.y + b.height - 0.5 && b.y < a.y + a.height - 0.5;

  for (const withBezels of [true, false]) {
    it(`keeps every default device whole inside the canvas and clear of the caption (${withBezels ? "Apple bezels" : "built-in frames"})`, () => {
      setFrameAssets(withBezels ? bezels : {});
      for (const device of Object.values(TURNED)) {
        const { cW, cH } = canvasSize(device, "landscape");
        for (const layout of selectableLayouts(device)) {
          const rects = elementRects(slide(layout), device, "landscape");
          for (const id of ["device", "deviceSecondary"] as const) {
            const rect = rects[id];
            if (!rect) continue;
            expect(inside(rect, cW, cH), `${device} ${layout} ${id} ${JSON.stringify(rect)}`).toBe(true);
            // The frame is drawn at its own aspect: the box must not be squashed.
            expect(Math.abs(rect.width / rect.height - bezelGeometry(device)!.aspect) < 0.01, `${device} ${layout} ${id} aspect`).toBe(true);
            if (rects.caption) expect(overlap(rect, rects.caption), `${device} ${layout} ${id} under the caption`).toBe(false);
          }
          if (rects.caption) expect(inside(rects.caption, cW, cH), `${device} ${layout} caption`).toBe(true);
        }
      }
    });
  }
});

describe("landscape decks in a project", () => {
  const placed = { device: { x: 100, y: 900, width: 900, height: 1900, rotation: 3 } };
  const portraitSlide: Slide = { id: "p1", layout: "hero", label: { en: "PORTRAIT" }, headline: { en: "Portrait copy" }, screenshot: "/p.png", transforms: placed };
  const v3 = (): Partial<ProjectState> => ({
    schemaVersion: 3, appName: "Game", themeId: "clean-light", connectedCanvas: true, locales: ["en", "de"], locale: "en",
    device: "iphone", orientation: "portrait", slidesByDevice: { iphone: [portraitSlide] } as ProjectState["slidesByDevice"],
  });

  it("opens an older project unchanged and offers starter landscape decks without saving them", () => {
    const { state, upgrade } = openProject(v3());
    expect(state.slidesByDevice.iphone).toEqual([expect.objectContaining({ id: "p1", transforms: placed, headline: { en: "Portrait copy" } })]);
    expect(state.slidesByDevice["iphone-landscape"]).toEqual(starterDecks(["en", "de"])["iphone-landscape"]);
    expect(state.slidesByDevice["ipad-landscape"]?.length).toBeGreaterThan(0);
    expect(upgrade && Object.keys(upgrade.slidesByDevice)).toEqual(["iphone"]);
  });

  it("switching orientation opens the other deck and never rewrites the portrait one", () => {
    let state = normalizeProject(v3());
    state = openDevice(state, deviceForOrientation(state.device, "landscape"));
    expect([state.device, state.orientation]).toEqual(["iphone-landscape", "landscape"]);
    // Moving to iPad keeps the orientation being worked in, like the Duo displays.
    state = openDevice(state, deviceForOrientation("ipad", orientationOf(state.device, state.orientation)));
    expect([state.device, state.orientation]).toEqual(["ipad-landscape", "landscape"]);
    state = openDevice(state, deviceForOrientation(state.device, "portrait"));
    expect([state.device, state.orientation]).toEqual(["ipad", "portrait"]);
    expect(state.slidesByDevice.iphone[0]).toEqual(expect.objectContaining({ transforms: placed }));
  });

  it("saves and reloads a landscape deck as landscape", () => {
    const game: Slide = { id: "g1", layout: "hero", label: { en: "PLAY" }, headline: { en: "Wide", de: "Breit" }, screenshot: "/game-{locale}.png" };
    const saved = JSON.parse(JSON.stringify({ ...normalizeProject(v3()), device: "iphone-landscape", orientation: "portrait",
      slidesByDevice: { iphone: [portraitSlide], "iphone-landscape": [game] } }));
    const reopened = normalizeProject(saved);
    expect([reopened.device, reopened.orientation]).toEqual(["iphone-landscape", "landscape"]);
    expect(reopened.slidesByDevice["iphone-landscape"]).toEqual([expect.objectContaining({ id: "g1", headline: { en: "Wide", de: "Breit" } })]);
    expect(reopened.slidesByDevice.iphone[0]).toEqual(expect.objectContaining({ transforms: placed }));
  });

  it("exports portrait and landscape decks side by side, each at its own sizes", () => {
    const game: Slide = { id: "g1", layout: "hero", label: { en: "PLAY" }, headline: { en: "Wide" }, screenshot: "/game.png" };
    const state = { ...normalizeProject(v3()), slidesByDevice: { ...normalizeProject(v3()).slidesByDevice, "iphone-landscape": [game], "ipad-landscape": [game] } };
    const plan = exportPlan(state, { kind: "all" });
    const decks = plan.map((deck) => [deck.project.device, deck.project.orientation]);
    expect(decks).toEqual(expect.arrayContaining([["iphone", "portrait"], ["iphone-landscape", "landscape"], ["ipad-landscape", "landscape"]]));
    const landscape = plan.find((deck) => deck.project.device === "iphone-landscape")!;
    expect(landscape.sizes.map((s) => [s.w, s.h])).toEqual([[2868, 1320], [2778, 1284], [2622, 1206], [2436, 1125]]);
    expect(plan.find((deck) => deck.project.device === "ipad-landscape")!.sizes.map((s) => [s.w, s.h])).toEqual([[2752, 2064], [2732, 2048]]);
    // Untouched starter decks stay out of "All devices".
    expect(exportPlan(normalizeProject(v3()), { kind: "all" }).map((deck) => deck.project.device)).toEqual(["iphone"]);
  });
});

describe("captures on a landscape deck", () => {
  it("flags a portrait capture, which is letterboxed rather than cropped, and accepts every landscape size", () => {
    setFrameAssets(bezels);
    setImage("/shots/game-wide.png", "data:image/png;base64,", { w: 2436, h: 1125 });
    setImage("/shots/menu-tall.png", "data:image/png;base64,", { w: 1320, h: 2868 });
    const deck = (screenshot: string): Slide[] => [{ id: "g", layout: "hero", label: {}, headline: { en: "G" }, screenshot }];
    const state = (device: Device, screenshot: string): ProjectState => ({
      ...DEFAULT_PROJECT, device, orientation: validOrientation(device, "landscape"),
      slidesByDevice: { ...DEFAULT_PROJECT.slidesByDevice, [device]: deck(screenshot) },
    });
    expect(screenshotIssues(state("iphone-landscape", "/shots/game-wide.png")).mismatched).toBe(0);
    expect(screenshotIssues(state("iphone-landscape", "/shots/menu-tall.png")).mismatched).toBe(1);
    // The portrait deck keeps its behaviour: nothing new is flagged there.
    expect(screenshotIssues(state("iphone", "/shots/game-wide.png")).mismatched).toBe(0);
  });
});

describe("migration recipes know the landscape decks", () => {
  const keys = (file: string) => {
    const list = readFileSync(file, "utf8").match(/const DEVICE_KEYS = \[([\s\S]*?)\];/)?.[1];
    if (!list) throw new Error(`${file} has no DEVICE_KEYS`);
    return [...list.matchAll(/["']([a-z0-9-]+)["']/g)].map((m) => m[1]).sort();
  };
  const SKILL = fileURLToPath(new URL("../../../SKILL.md", import.meta.url));
  const FIXTURE = fileURLToPath(new URL("../harness/migration-fixture.cjs", import.meta.url));

  it("keeps every deck, landscape iPhone and iPad included, in the migration fixture", () => {
    expect(keys(FIXTURE)).toEqual([...ALL_DEVICES].sort());
  });

  // Projects scaffolded from this template get this test too, but not the skill.
  it.skipIf(!existsSync(SKILL))("keeps every deck in SKILL.md's migration script", () => {
    expect(keys(SKILL)).toEqual([...ALL_DEVICES].sort());
  });
});
