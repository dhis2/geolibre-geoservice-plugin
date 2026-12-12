import { afterEach, expect, it, vi } from "vitest";
import type { GeoLibreAppAPI } from "../src/types/geolibre";

class FakeElement extends EventTarget {
  children: FakeElement[] = [];
  className = "";
  style = {};
  value = "";
  classList = { add() {}, remove() {}, toggle() {} };
  appendChild(child: FakeElement) { this.children.push(child); return child; }
  append(...children: FakeElement[]) { this.children.push(...children); }
  replaceChildren(...children: FakeElement[]) { this.children = children; }
  setAttribute() {}
  find(predicate: (node: FakeElement) => boolean): FakeElement | undefined {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const match = child.find(predicate);
      if (match) return match;
    }
  }
  constructor(readonly tag: string) { super(); }
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); });

it.each([false, true])("keeps a rebuilt raster only while active (deactivated: %s)", async (deactivated) => {
  vi.stubGlobal("document", { createElement: (tag: string) => new FakeElement(tag) });
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("__OCS_PLUGIN_VERSION__", "test");
  vi.stubGlobal("fetch", async (url: string) => {
    switch (new URL(url).pathname) {
      case "/stac/catalog.json":
        return Response.json({ links: [{ rel: "child", href: "rasters/catalog.json" }] });
      case "/stac/rasters/catalog.json":
        return Response.json({ id: "rasters", links: [{ rel: "child", href: "raster/collection.json" }] });
      case "/stac/rasters/raster/collection.json":
        return Response.json({ id: "raster", assets: { icechunk: { href: "data.icechunk/" } } });
      default:
        return new Response(null, { status: 404 });
    }
  });
  const { plugin } = await import("../src/plugin");
  const panel = new FakeElement("panel");
  const visible = new Set<string>();
  let finishRebuild: (() => void) | undefined;
  const addZarrLayer = vi.fn<NonNullable<GeoLibreAppAPI["addZarrLayer"]>>()
    .mockImplementationOnce(async () => { visible.add("initial"); return "initial"; })
    .mockImplementationOnce(() => new Promise((resolve) => {
      finishRebuild = () => { visible.add("rebuild"); resolve("rebuild"); };
    }));
  const app: GeoLibreAppAPI = {
    getMap: () => ({ addLayer() {}, removeLayer() {}, getLayer() {} }),
    addZarrLayer,
    removeLayer: (id) => { visible.delete(id); },
    registerRightPanel: (panelSpec) => panelSpec.render(panel as unknown as HTMLElement) ?? (() => {}),
  };

  plugin.activate(app);
  await plugin.handleUrlParameters?.(app, new URLSearchParams({ ocsUrl: "https://ocs.example", dataset: "raster" }));
  expect(visible).toEqual(new Set(["initial"]));
  const colormap = panel.find((node) => node.className === "ocs-style")?.find((node) => node.tag === "select");
  expect(colormap).toBeDefined();
  vi.useFakeTimers();
  colormap!.value = "magma";
  colormap!.dispatchEvent(new Event("change"));
  await vi.advanceTimersByTimeAsync(200);
  expect(addZarrLayer).toHaveBeenCalledTimes(2);
  expect(visible).toEqual(new Set(["initial"]));

  if (deactivated) plugin.deactivate(app);
  finishRebuild!();
  await vi.advanceTimersByTimeAsync(0);
  expect(visible).toEqual(new Set(deactivated ? [] : ["rebuild"]));
  if (!deactivated) plugin.deactivate(app);
  expect(visible.size).toBe(0);
});

it.each(["switch", "fetch-failure", "style-order", "continuity"] as const)(
  "keeps styling scoped to the committed raster (%s)",
  async (scenario) => {
    vi.stubGlobal("document", { createElement: (tag: string) => new FakeElement(tag) });
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("__OCS_PLUGIN_VERSION__", "test");
    let finishCollection: ((response: Response) => void) | undefined;
    const collection = (id: string) => Response.json({ id, assets: { icechunk: { href: "data.icechunk/" } } });
    vi.stubGlobal("fetch", async (url: string) => {
      switch (new URL(url).pathname) {
        case "/stac/catalog.json":
          return Response.json({ links: [{ rel: "child", href: "rasters/catalog.json" }] });
        case "/stac/rasters/catalog.json":
          return Response.json({ id: "rasters", links: ["a", "b"].map(id => ({ rel: "child", href: id + "/collection.json" })) });
        case "/stac/rasters/a/collection.json":
          return collection("a");
        case "/stac/rasters/b/collection.json":
          return new Promise<Response>((resolve) => { finishCollection = resolve; });
        default:
          return new Response(null, { status: 404 });
      }
    });
    const { plugin } = await import("../src/plugin");
    const panel = new FakeElement("panel");
    const visible = new Set<string>();
    const pending: Array<{ name: string; finish: () => void }> = [];
    const addZarrLayer = vi.fn<NonNullable<GeoLibreAppAPI["addZarrLayer"]>>()
      .mockImplementationOnce(async () => { visible.add("initial"); return "initial"; })
      .mockImplementation((name) => new Promise((resolve) => {
        const id = String(pending.length);
        pending.push({ name, finish: () => { visible.add(id); resolve(id); } });
      }));
    const app: GeoLibreAppAPI = {
      getMap: () => ({ addLayer() {}, removeLayer() {}, getLayer() {} }),
      addZarrLayer,
      removeLayer: (id) => { visible.delete(id); },
      registerRightPanel: (spec) => spec.render(panel as unknown as HTMLElement) ?? (() => {}),
    };
    plugin.activate(app);
    const select = (dataset: string) => plugin.handleUrlParameters?.(
      app, new URLSearchParams({ ocsUrl: "https://ocs.example", dataset }),
    );
    await select("a");
    const color = panel.find(node => node.className === "ocs-style")!.find(node => node.tag === "select")!;
    vi.useFakeTimers();
    const restyle = async (value: string) => {
      color.value = value;
      color.dispatchEvent(new Event("change"));
      await vi.advanceTimersByTimeAsync(200);
    };
    if (scenario === "style-order") {
      await restyle("magma");
      await restyle("plasma");
      expect(pending.map(p => p.name)).toEqual(["OCS: a", "OCS: a"]);
      pending[1]!.finish();
      await vi.advanceTimersByTimeAsync(0);
      pending[0]!.finish();
    } else if (scenario === "continuity") {
      await restyle("magma");
      expect(pending.map(p => p.name)).toEqual(["OCS: a"]);
      const newer = select("b");
      await vi.advanceTimersByTimeAsync(0);
      finishCollection!(new Response(null, { status: 500 }));
      await newer;
      pending[0]!.finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(visible).toEqual(new Set(["initial"]));
      plugin.deactivate(app);
      expect(visible.size).toBe(0);
      return;
    } else {
      const newer = select("b");
      await vi.advanceTimersByTimeAsync(0);
      expect(finishCollection).toBeDefined();
      await restyle("magma");
      // An event on A's old controls cannot create a layer while the user is
      // waiting for B's collection, even if its timer fires before B responds.
      expect(pending).toEqual([]);
      finishCollection!(scenario === "switch" ? collection("b") : new Response(null, { status: 500 }));
      await vi.advanceTimersByTimeAsync(0);
      if (scenario === "switch") {
        expect(pending.map(p => p.name)).toEqual(["OCS: b"]);
        // Old controls must not duplicate B during its initial host add.
        await restyle("plasma");
        expect(pending.map(p => p.name)).toEqual(["OCS: b"]);
        pending[0]!.finish();
        await newer;
      } else {
        await newer;
        // The failed collection read left A visible; its existing controls work again.
        expect(visible).toEqual(new Set(["initial"]));
        await restyle("inferno");
        expect(pending.map(p => p.name)).toEqual(["OCS: a"]);
        pending[0]!.finish();
      }
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(visible).toEqual(new Set([scenario === "style-order" ? "1" : "0"]));
    plugin.deactivate(app);
    expect(visible.size).toBe(0);
  },
);
