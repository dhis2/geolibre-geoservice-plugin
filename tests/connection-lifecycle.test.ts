import { afterEach, expect, it, vi } from "vitest";
import type { GeoLibreAppAPI } from "../src/types/geolibre";

afterEach(() => vi.unstubAllGlobals());

it("keeps the active instance when an earlier catalog finishes last", async () => {
  let completeSlow: () => void = () => { throw new Error("Slow catalog was not requested"); };
  vi.stubGlobal("__OCS_PLUGIN_VERSION__", "test");
  vi.stubGlobal("fetch", async (url: string) => {
    const { hostname, pathname } = new URL(url);
    const id = hostname === "slow.example" ? "slow" : "fast";
    if (pathname === "/stac/catalog.json") {
      const catalog = Response.json({ links: [{ rel: "child", href: "rasters/catalog.json" }] });
      if (id === "fast") return catalog;
      return new Promise<Response>((resolve) => {
        completeSlow = () => resolve(catalog);
      });
    }
    if (pathname === "/stac/rasters/catalog.json") {
      return Response.json({ id: "rasters", links: [{ rel: "child", href: `${id}/collection.json` }] });
    }
    if (pathname === `/stac/rasters/${id}/collection.json`) {
      return Response.json({ id, assets: { icechunk: { href: "data.icechunk/" } } });
    }
    return new Response(null, { status: 404 });
  });

  const { plugin } = await import("../src/plugin");
  const addZarrLayer = vi.fn(async (name: string) => name);
  const removeLayer = vi.fn();
  const app: GeoLibreAppAPI = {
    getMap: () => ({ addLayer() {}, removeLayer() {}, getLayer() {} }),
    addZarrLayer,
    removeLayer,
  };
  plugin.activate(app);
  try {
    const select = (dataset: string) => plugin.handleUrlParameters?.(app, new URLSearchParams({
      ocsUrl: `https://${dataset}.example`,
      dataset,
    }));
    const slow = select("slow");
    await select("fast");
    completeSlow();
    await slow;

    expect(addZarrLayer).toHaveBeenCalledTimes(1);
    expect(addZarrLayer).toHaveBeenCalledWith("OCS: fast", expect.stringContaining("fast.example"), expect.anything());
    expect(removeLayer).not.toHaveBeenCalled();
    expect(plugin.getProjectState?.()).toMatchObject({ ocsUrl: "https://fast.example", datasetId: "fast" });
  } finally {
    plugin.deactivate(app);
  }
});
