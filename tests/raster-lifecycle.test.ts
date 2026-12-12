import { afterEach, expect, it, vi } from "vitest";
import type { GeoLibreAppAPI } from "../src/types/geolibre";

afterEach(() => vi.unstubAllGlobals());

it("keeps the newer raster and removes a late raster after deactivation", async () => {
  const base = "https://ocs.example";
  const datasets = ["first", "second", "third"];
  vi.stubGlobal("__OCS_PLUGIN_VERSION__", "test");
  vi.stubGlobal("fetch", async (url: string) => {
    const path = new URL(url).pathname;
    if (path === "/stac/catalog.json") {
      return Response.json({ links: [{ rel: "child", href: "rasters/catalog.json" }] });
    }
    if (path === "/stac/rasters/catalog.json") {
      return Response.json({
        id: "rasters",
        links: datasets.map((id) => ({ rel: "child", href: `${id}/collection.json` })),
      });
    }
    const id = datasets.find((id) => path === `/stac/rasters/${id}/collection.json`);
    return id
      ? Response.json({
          id,
          assets: { icechunk: { href: "data.icechunk/" } },
          "cube:dimensions": { time: { type: "temporal", extent: ["2026-01-01", "2026-01-02"], step: "P1D" } },
        })
      : new Response(null, { status: 404 });
  });
  const { plugin } = await import("../src/plugin");
  const pending = new Map<string, () => void>();
  const visible = new Set<string>();
  const detach = vi.fn();
  const app: GeoLibreAppAPI = {
    getMap: () => ({ addLayer() {}, removeLayer() {}, getLayer() {} }),
    addZarrLayer: (name) =>
      new Promise((resolve) => {
        const id = name.slice("OCS: ".length);
        pending.set(id, () => {
          visible.add(id);
          resolve(id);
        });
      }),
    removeLayer: (id) => { visible.delete(id); },
    registerTemporalLayer: () => detach,
  };
  plugin.activate(app);
  const load = async (dataset: string) => {
    const done = plugin.handleUrlParameters?.(app, new URLSearchParams({ ocsUrl: base, dataset }));
    const finish = await vi.waitFor(() => {
      const resolve = pending.get(dataset);
      if (!resolve) throw new Error(`Raster ${dataset} is not loading`);
      return resolve;
    });
    return { done, finish };
  };

  const first = await load("first");
  const second = await load("second");
  second.finish();
  await second.done;
  first.finish();
  await first.done;
  expect(visible).toEqual(new Set(["second"]));
  expect(detach).not.toHaveBeenCalled();

  const third = await load("third");
  expect(visible.size).toBe(0);
  expect(detach).toHaveBeenCalledTimes(1);
  plugin.deactivate(app);
  third.finish();
  await third.done;
  expect(visible.size).toBe(0);
});
