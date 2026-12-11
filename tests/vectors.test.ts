import { afterEach, describe, expect, it, vi } from "vitest";
import { buildVectorSpec, fetchCatalog, fetchCollection, vectorStyleFromMapLibre } from "../src/ocs";

const BASE = "https://geoservice.dhis2.org/nepal";

// Trimmed from the Nepal demo's /stac/nepal_districts/collection.json.
const districts = {
  id: "nepal_districts",
  title: "Districts (Overture Maps)",
  "proj:code": "EPSG:4326",
  "table:row_count": 77,
  extent: { spatial: { bbox: [[80.0570812, 26.3477581, 88.2015257, 30.446945]] } },
  assets: {
    data: { href: `${BASE}/features/nepal_districts/data.parquet`, type: "application/vnd.apache.parquet" },
    tiles: { href: `${BASE}/features/nepal_districts/data.pmtiles`, type: "application/vnd.pmtiles" },
    style: { href: `${BASE}/features/nepal_districts/styles/default.json`, type: "application/vnd.mapbox.style+json" },
  },
  links: [
    {
      rel: "pmtiles",
      href: `${BASE}/features/nepal_districts/data.pmtiles`,
      type: "application/vnd.pmtiles",
      "pmtiles:layers": ["features"],
    },
  ],
};

// The default style OCS serves for a polygon collection.
const style = {
  version: 8,
  sources: {
    features: {
      type: "vector",
      url: `pmtiles://${BASE}/features/nepal_districts/data.pmtiles`,
      attribution: "© OpenStreetMap contributors, © Overture Maps Foundation",
    },
  },
  layers: [
    { id: "features-fill", type: "fill", paint: { "fill-color": "#0066cc", "fill-opacity": 0.15 } },
    { id: "features-line", type: "line", paint: { "line-color": "#1e3a5f", "line-width": 1 } },
    { id: "features-point", type: "circle", paint: { "circle-radius": 4 } },
  ],
};

describe("vectorStyleFromMapLibre", () => {
  it("reads literal fill and line paint", () => {
    expect(vectorStyleFromMapLibre(style)).toEqual({
      fillColor: "#0066cc",
      fillOpacity: 0.15,
      strokeColor: "#1e3a5f",
      strokeWidth: 1,
    });
  });
  it("falls back to defaults for data-driven paint or no style", () => {
    const driven = { layers: [{ type: "fill", paint: { "fill-color": ["get", "colour"] } }] };
    expect(vectorStyleFromMapLibre(driven).fillColor).toBe("#0066cc");
    expect(vectorStyleFromMapLibre(null).strokeWidth).toBe(1);
  });
});

describe("buildVectorSpec", () => {
  it("takes the PMTiles href, source layers, bbox and attribution", () => {
    const spec = buildVectorSpec(districts, style);
    expect(spec.pmtilesHref).toBe(`${BASE}/features/nepal_districts/data.pmtiles`);
    expect(spec.sourceLayers).toEqual(["features"]);
    expect(spec.bbox).toEqual([80.0570812, 26.3477581, 88.2015257, 30.446945]);
    expect(spec.featureCount).toBe(77);
    expect(spec.title).toBe("Districts (Overture Maps)");
    expect(spec.attribution).toContain("OpenStreetMap");
  });
  it("defaults the source layer to OCS's 'features' when the link does not name it", () => {
    const spec = buildVectorSpec({ ...districts, links: [] });
    expect(spec.sourceLayers).toEqual(["features"]);
    expect(spec.attribution).toBeNull();
  });
  it("throws without a PMTiles asset", () => {
    expect(() => buildVectorSpec({ ...districts, assets: {}, links: [] })).toThrow(/PMTiles/);
  });
});

describe("fetchCatalog", () => {
  afterEach(() => vi.unstubAllGlobals());

  // As Open Geo Service writes its catalog: one catalog per kind, each naming its children
  // relative to itself.
  const responses: Record<string, unknown> = {
    [`${BASE}/stac/catalog.json`]: {
      id: "nepal",
      links: [
        { rel: "self", href: "./catalog.json" },
        { rel: "child", href: "./rasters/catalog.json", title: "Rasters" },
        { rel: "child", href: "./vectors/catalog.json", title: "Vector datasets" },
        { rel: "child", href: "./tables/catalog.json", title: "Tables" },
      ],
    },
    [`${BASE}/stac/rasters/catalog.json`]: {
      id: "rasters",
      links: [
        { rel: "parent", href: "../catalog.json" },
        { rel: "child", href: "./chirps3_precipitation_monthly/collection.json", title: "CHIRPS3" },
      ],
    },
    [`${BASE}/stac/vectors/catalog.json`]: {
      id: "vectors",
      links: [{ rel: "child", href: "./nepal_districts/collection.json", title: "Districts" }],
    },
    [`${BASE}/stac/tables/catalog.json`]: {
      id: "tables",
      links: [{ rel: "child", href: "./rain_districts/collection.json", title: "Rain by district" }],
    },
  };

  it("lists the rasters, feature collections and tables of the kind catalogs, by the catalog they are in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({ ok: url in responses, status: url in responses ? 200 : 404, json: async () => responses[url] })),
    );
    const catalog = await fetchCatalog(`${BASE}/`);
    expect(catalog).toEqual([
      {
        id: "chirps3_precipitation_monthly",
        title: "CHIRPS3",
        href: `${BASE}/stac/rasters/chirps3_precipitation_monthly/collection.json`,
        kind: "raster",
      },
      { id: "nepal_districts", title: "Districts", href: `${BASE}/stac/vectors/nepal_districts/collection.json`, kind: "vector" },
      { id: "rain_districts", title: "Rain by district", href: `${BASE}/stac/tables/rain_districts/collection.json`, kind: "table" },
    ]);
  });

  it("fetches a collection from its URL, with its hrefs made absolute", async () => {
    const href = `${BASE}/stac/vectors/nepal_districts/collection.json`;
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ...districts,
        assets: { tiles: { href: "./nepal_districts.abc.pmtiles" }, style: { href: "./styles/default.json" } },
        links: [{ rel: "pmtiles", href: "./nepal_districts.abc.pmtiles", "pmtiles:layers": ["features"] }],
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const collection = await fetchCollection(href);
    expect(fetchMock).toHaveBeenCalledWith(href);
    expect(collection.assets.style.href).toBe(`${BASE}/stac/vectors/nepal_districts/styles/default.json`);
    expect(buildVectorSpec(collection).pmtilesHref).toBe(`${BASE}/stac/vectors/nepal_districts/nepal_districts.abc.pmtiles`);
  });
});
