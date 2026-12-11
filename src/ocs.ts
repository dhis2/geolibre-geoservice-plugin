// Open Geo Service STAC client: list a catalog's collections and turn a
// collection document into everything zarr-layer (rasters) or GeoLibre's PMTiles
// rendering (feature collections) needs to draw it. Mirrors the logic in the OCS
// `/map` viewer so behaviour stays consistent across clients.

// STAC/JSON documents are dynamic; type them loosely at the boundary.
type StacJson = Record<string, any>;

export type CollectionKind = "raster" | "vector" | "table";

export interface OcsCollectionSummary {
  id: string;
  title: string;
  href: string;
  /** Raster dataset (Icechunk), vector feature collection (GeoParquet + PMTiles) or table dataset. */
  kind: CollectionKind;
}

/** Flat vector paint, in the shape of GeoLibre's per-layer style. */
export interface VectorStyle {
  fillColor: string;
  fillOpacity: number;
  strokeColor: string;
  strokeWidth: number;
}

/** Everything needed to draw an OCS feature collection from its PMTiles archive. */
export interface VectorSpec {
  id: string;
  title: string;
  pmtilesHref: string;
  sourceLayers: string[];
  style: VectorStyle;
  bbox: [number, number, number, number] | null;
  featureCount: number | null;
  attribution: string | null;
}

export type DimControl = "slider" | "dropdown";

export interface DimState {
  key: string;
  label: string;
  control: DimControl;
  steps: Array<string | number>;
  count: number;
  index: number;
  /** True for a real date axis — driven by GeoLibre's native Time Slider, not our panel. */
  isTemporal: boolean;
}

export interface RenderSpec {
  datasetId: string;
  /** The collection's title, or its id when it has none: the name of its layer in GeoLibre. */
  title: string;
  /** The collection's Icechunk repository, read at the branch holding its published version. */
  icechunkHref: string;
  variable: string;
  clim: [number, number];
  colormapName: string;
  fillValue: number | null;
  crs: string;
  bounds: [number, number, number, number] | null;
  units: string;
  source: string | null;
  temporalResolution: string | null;
  dims: DimState[];
}

/** The instance's configured spatial extent (`<ocsUrl>/extent`). */
export interface InstanceExtent {
  name: string | null;
  bbox: [number, number, number, number];
}

const MAX_STEPS = 20000;

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

/** CRS84 aliases (CRS84, OGC:CRS84, CRS:84, CRS84 URIs) are geographic WGS84. zarr-layer
 * only resolves EPSG:4326/EPSG:3857 by code, so normalize the alias to EPSG:4326. */
export function normalizeCrs(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "").endsWith("CRS84") ? "EPSG:4326" : code;
}

interface Duration {
  years: number;
  months: number;
  weeks: number;
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
}

function parseDuration(iso: string): Duration | null {
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
    iso
  );
  if (!m) return null;
  const n = (v: string | undefined): number => (v ? Number(v) : 0);
  const d: Duration = {
    years: n(m[1]),
    months: n(m[2]),
    weeks: n(m[3]),
    days: n(m[4]),
    hours: n(m[5]),
    minutes: n(m[6]),
    seconds: n(m[7]),
  };
  if (Object.values(d).every((x) => x === 0)) return null;
  return d;
}

function advance(date: Date, d: Duration): Date {
  const dt = new Date(date.getTime());
  if (d.years) dt.setUTCFullYear(dt.getUTCFullYear() + d.years);
  if (d.months) dt.setUTCMonth(dt.getUTCMonth() + d.months);
  if (d.weeks || d.days) dt.setUTCDate(dt.getUTCDate() + d.weeks * 7 + d.days);
  if (d.hours) dt.setUTCHours(dt.getUTCHours() + d.hours);
  if (d.minutes) dt.setUTCMinutes(dt.getUTCMinutes() + d.minutes);
  if (d.seconds) dt.setUTCSeconds(dt.getUTCSeconds() + d.seconds);
  return dt;
}

/** Expand a temporal extent [start, end] by an ISO-8601 step into labelled dates. */
export function iterateTemporal(startISO: string, endISO: string, stepISO: string): string[] {
  const dur = parseDuration(stepISO);
  const start = new Date(startISO);
  const end = new Date(endISO);
  if (!dur || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return [];
  const subDaily = dur.hours > 0 || dur.minutes > 0 || dur.seconds > 0;
  const out: string[] = [];
  let cur = start;
  while (cur.getTime() <= end.getTime() && out.length < MAX_STEPS) {
    out.push(subDaily ? cur.toISOString().slice(0, 16).replace("T", " ") : cur.toISOString().slice(0, 10));
    const next = advance(cur, dur);
    if (next.getTime() <= cur.getTime()) break;
    cur = next;
  }
  return out;
}

/** Non-spatial dimensions the user steps through (skip the synthetic `bands` axis). */
function steppingDimKeys(dimensions: StacJson): string[] {
  return Object.entries(dimensions)
    .filter(([, v]) => {
      const dim = v as StacJson;
      return dim.type !== "spatial" && dim.type !== "bands" && (Array.isArray(dim.values) || dim.extent);
    })
    .map(([key]) => key);
}

function controlForDim(dim: StacJson): DimControl {
  const hint = dim["ogs:control"];
  if (hint === "slider" || hint === "dropdown") return hint;
  if (dim.type === "temporal" || typeof dim.step === "number") return "slider";
  return "dropdown";
}

function dimLabel(key: string, dim: StacJson): string {
  if (dim.type === "temporal") return "Time step";
  if (key === "dayofyear") return "Day of year";
  return key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, " ");
}

function buildSteps(dim: StacJson): Array<string | number> {
  if (Array.isArray(dim.values)) return dim.values;
  const ext = dim.extent;
  if (Array.isArray(ext) && ext.length === 2 && dim.step != null) {
    return iterateTemporal(String(ext[0]), String(ext[1]), String(dim.step));
  }
  return [];
}

const _ISO_STEP_LABELS: Record<string, string> = {
  PT1H: "Hourly",
  P1D: "Daily",
  P7D: "Weekly",
  P1M: "Monthly",
  P3M: "Seasonal",
  P1Y: "Yearly",
};

/** Human label for a dataset's temporal resolution, from its temporal dimension's ISO step. */
function temporalResolutionLabel(dimensions: StacJson): string | null {
  for (const v of Object.values(dimensions)) {
    const dim = v as StacJson;
    if (dim.type === "temporal" && typeof dim.step === "string" && dim.step) {
      return _ISO_STEP_LABELS[dim.step] ?? dim.step;
    }
  }
  return null;
}

/** Fetch the instance's configured extent from `<ocsUrl>/extent`; null if unavailable. */
export async function fetchInstanceExtent(ocsUrl: string): Promise<InstanceExtent | null> {
  try {
    const res = await fetch(`${stripTrailingSlashes(ocsUrl)}/extent`);
    if (!res.ok) return null;
    const data = (await res.json()) as StacJson;
    const bbox = data.bbox;
    if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every((n) => typeof n === "number")) return null;
    const name = typeof data.name === "string" && data.name ? data.name : null;
    return { name, bbox: [bbox[0], bbox[1], bbox[2], bbox[3]] };
  } catch {
    return null;
  }
}

/** What the collections a catalog lists are, by the catalog's id: Open Geo Service groups its
 * collections into a `rasters`, a `vectors` and a `tables` catalog. */
const CATALOG_KINDS: Record<string, CollectionKind> = { rasters: "raster", vectors: "vector", tables: "table" };

/** A document's `child` links, each href resolved against the document's own URL: a written
 * catalog names its children relative to itself. */
function childLinks(document: StacJson, url: string): { href: string; title: string | null }[] {
  const links: StacJson[] = Array.isArray(document.links) ? document.links : [];
  return links
    .filter((l) => l.rel === "child" && typeof l.href === "string")
    .map((l) => ({ href: new URL(l.href, url).toString(), title: typeof l.title === "string" && l.title ? l.title : null }));
}

/** The collection id in a collection's URL: `.../<id>/collection.json`. */
function collectionIdFromHref(href: string): string {
  const segments = stripTrailingSlashes(new URL(href).pathname).split("/");
  if (segments[segments.length - 1] === "collection.json") segments.pop();
  return decodeURIComponent(segments.pop() ?? "");
}

/** Fetch the instance's published rasters, feature collections and tables from its STAC catalog,
 * `<ocsUrl>/stac/catalog.json`, which links one catalog per kind. A collection's kind is the
 * catalog it is listed in, so no collection is fetched until it is chosen. */
export async function fetchCatalog(ocsUrl: string): Promise<OcsCollectionSummary[]> {
  const root = `${stripTrailingSlashes(ocsUrl)}/stac/catalog.json`;
  const res = await fetch(root);
  if (!res.ok) throw new Error(`STAC catalog fetch failed (HTTP ${res.status})`);
  const catalogs = await Promise.all(
    childLinks((await res.json()) as StacJson, root).map(async (link): Promise<OcsCollectionSummary[]> => {
      const sub = await fetch(link.href);
      if (!sub.ok) return [];
      const catalog = (await sub.json()) as StacJson;
      const kind = CATALOG_KINDS[String(catalog.id)];
      if (!kind) return [];
      return childLinks(catalog, link.href).map((child) => {
        const id = collectionIdFromHref(child.href);
        return { id, title: child.title ?? id, href: child.href, kind };
      });
    }),
  );
  return catalogs.flat().filter((c) => c.id.length > 0);
}

const DEFAULT_VECTOR_STYLE: VectorStyle = {
  fillColor: "#0066cc",
  fillOpacity: 0.15,
  strokeColor: "#1e3a5f",
  strokeWidth: 1,
};

/** Read flat fill/line paint from an OCS MapLibre style document. Only literal values are
 * taken; data-driven expressions fall back to the default, since GeoLibre's per-layer
 * style is flat. */
export function vectorStyleFromMapLibre(style: StacJson | null): VectorStyle {
  const out: VectorStyle = { ...DEFAULT_VECTOR_STYLE };
  const layers: StacJson[] = Array.isArray(style?.layers) ? style.layers : [];
  const fill: StacJson = layers.find((l) => l.type === "fill")?.paint ?? {};
  const line: StacJson = layers.find((l) => l.type === "line")?.paint ?? {};
  if (typeof fill["fill-color"] === "string") out.fillColor = fill["fill-color"];
  if (typeof fill["fill-opacity"] === "number") out.fillOpacity = fill["fill-opacity"];
  if (typeof line["line-color"] === "string") out.strokeColor = line["line-color"];
  if (typeof line["line-width"] === "number") out.strokeWidth = line["line-width"];
  return out;
}

/** Fetch a feature collection's default MapLibre style; null if it has none or it fails. */
export async function fetchVectorStyle(collection: StacJson): Promise<StacJson | null> {
  const href = collection.assets?.style?.href;
  if (typeof href !== "string" || !href) return null;
  try {
    const res = await fetch(href);
    return res.ok ? ((await res.json()) as StacJson) : null;
  } catch {
    return null;
  }
}

/** Turn a feature collection's STAC document (and its style, if fetched) into a spec for
 * GeoLibre's native PMTiles rendering. */
export function buildVectorSpec(collection: StacJson, style: StacJson | null = null): VectorSpec {
  const links: StacJson[] = Array.isArray(collection.links) ? collection.links : [];
  const pmtilesLink = links.find((l) => l.rel === "pmtiles" && typeof l.href === "string");
  const pmtilesHref: unknown = collection.assets?.tiles?.href ?? pmtilesLink?.href;
  if (typeof pmtilesHref !== "string" || !pmtilesHref) {
    throw new Error("No PMTiles asset found in this feature collection");
  }
  // web-map-links names the archive's layers; OCS writes every collection to one
  // source layer called "features".
  const declared = pmtilesLink?.["pmtiles:layers"];
  const sourceLayers: string[] =
    Array.isArray(declared) && declared.length > 0 && declared.every((s) => typeof s === "string")
      ? declared
      : ["features"];
  const rawBbox = collection.extent?.spatial?.bbox?.[0];
  const bbox: [number, number, number, number] | null =
    Array.isArray(rawBbox) && rawBbox.length === 4 && rawBbox.every((n) => typeof n === "number")
      ? [rawBbox[0], rawBbox[1], rawBbox[2], rawBbox[3]]
      : null;
  const featureCount = typeof collection["table:row_count"] === "number" ? collection["table:row_count"] : null;
  const sources: StacJson[] = Object.values((style?.sources ?? {}) as StacJson);
  const attribution = sources.find((s) => typeof s?.attribution === "string")?.attribution ?? null;
  return {
    id: String(collection.id),
    title: collectionTitle(collection),
    pmtilesHref,
    sourceLayers,
    style: vectorStyleFromMapLibre(style),
    bbox,
    featureCount,
    attribution,
  };
}

/** Fetch a collection document from the URL the catalog lists it at, with its asset and link
 * hrefs resolved against that URL: a written collection names its files relative to itself,
 * and GeoLibre would otherwise resolve them against its own page. */
export async function fetchCollection(href: string): Promise<StacJson> {
  const res = await fetch(href);
  if (!res.ok) throw new Error(`Collection fetch failed (HTTP ${res.status}): ${href}`);
  const collection = (await res.json()) as StacJson;
  const absolute = (item: StacJson): StacJson =>
    typeof item?.href === "string" ? { ...item, href: new URL(item.href, href).toString() } : item;
  const assets: StacJson = collection.assets ?? {};
  return {
    ...collection,
    assets: Object.fromEntries(Object.entries(assets).map(([name, asset]) => [name, absolute(asset as StacJson)])),
    links: Array.isArray(collection.links) ? collection.links.map(absolute) : [],
  };
}

function collectionTitle(collection: StacJson): string {
  return typeof collection.title === "string" && collection.title ? collection.title : String(collection.id);
}

/** Turn a STAC collection into a render spec for zarr-layer. */
export function buildRenderSpec(collection: StacJson): RenderSpec {
  const renders: StacJson = collection.renders?.default ?? {};
  const icechunk: StacJson | undefined = collection.assets?.icechunk;
  if (!icechunk?.href) throw new Error("This dataset has no Icechunk repository in the catalog.");

  const clim: [number, number] = Array.isArray(renders.rescale?.[0])
    ? (renders.rescale[0] as [number, number])
    : [0, 100];
  const colormapName: string = renders.colormap_name ?? "viridis";
  const fillValue: number | null = renders.nodata ?? null;
  const variable: string =
    renders["ogs:variable"] ?? Object.keys(collection["cube:variables"] ?? {})[0] ?? "data";

  const dimensions: StacJson = collection["cube:dimensions"] ?? {};
  const dims: DimState[] = steppingDimKeys(dimensions)
    .map((key): DimState => {
      const dim = dimensions[key] as StacJson;
      const steps = buildSteps(dim);
      const control = controlForDim(dim);
      const count = steps.length;
      // Sliders default to the last step (latest time); dropdowns to the first.
      const index = control === "slider" ? Math.max(0, count - 1) : 0;
      return { key, label: dimLabel(key, dim), control, steps, count, index, isTemporal: dim.type === "temporal" };
    })
    .filter((d) => d.count >= 1);

  const crs = normalizeCrs(collection["proj:code"] ?? "EPSG:4326");
  // proj:bbox is the native-CRS extent; passing it as zarr-layer `bounds` avoids a
  // render-time fetch of the x/y coordinate arrays to derive them.
  const rawBbox = collection["proj:bbox"];
  const bounds: [number, number, number, number] | null =
    Array.isArray(rawBbox) && rawBbox.length === 4 && rawBbox.every((n) => typeof n === "number")
      ? [rawBbox[0], rawBbox[1], rawBbox[2], rawBbox[3]]
      : null;
  // Units come from the datacube-standard cube:variables[<var>].unit.
  const units: string = collection["cube:variables"]?.[variable]?.unit ?? "";
  const keywords: string[] = Array.isArray(collection.keywords) ? collection.keywords : [];
  const source =
    keywords.find((k) => k !== "zarr" && k !== "stac" && k !== variable && k !== collection.id) ?? null;
  const temporalResolution = temporalResolutionLabel(dimensions);

  return { datasetId: collection.id, title: collectionTitle(collection), icechunkHref: icechunk.href, variable, clim, colormapName, fillValue, crs, bounds, units, source, temporalResolution, dims };
}
