import "./styles.css";
import { buildColormap } from "./colormap";
import {
  buildRenderSpec,
  buildVectorSpec,
  fetchCatalog,
  fetchCollection,
  fetchInstanceExtent,
  fetchVectorStyle,
  type DimState,
  type InstanceExtent,
  type OcsCollectionSummary,
  type RenderSpec,
  type VectorSpec,
  type VectorStyle,
} from "./ocs";
import { pmtilesNativeLayerIds, TableLayer } from "./table-layer";
import {
  choicesOf,
  classNames,
  collectionsOf,
  colorExpression,
  columnMeanings,
  featureIdProperty,
  fetchRows,
  isMappable,
  periodsOf,
  tableColours,
  valueRange,
  valuesByFeature,
  valueScale,
  valueUnit,
  type Cell,
  type Choice,
  type Meanings,
  type Row,
  type Selection,
} from "./tables";
import type { GeoLibreAppAPI, GeoLibrePlugin, GeoLibreTimeGranularity, GeoLibreZarrLayerOptions } from "./types/geolibre";

const PLUGIN_ID = "open-geo-service";
const PANEL_ID = "ocs-panel";
const OCS_URL_PARAM = "ocsUrl";
const DATASET_PARAM = "dataset";
const FEATURES_PARAM = "features";
// The public Open Geo Service demo (Nepal), offered as a one-click way to try the plugin.
const DEMO_URL = "https://geoservice.dhis2.org/nepal";

/** A table dataset on the map: its rows, read once, and the choices a reader steps through. */
interface TableView {
  id: string;
  title: string;
  collection: Record<string, any>;
  rows: Row[];
  meanings: Meanings;
  periods: { start: Cell; label: string }[];
  collections: Cell[];
  choices: Choice[];
  /** The period slider, then a dropdown for each other choice (collection, value column, class). */
  dims: DimState[];
  colours: string[];
  layer: TableLayer;
  /** The feature collection drawn, and the tile property its features are identified by. */
  drawn: { collection: Cell; idProperty: string } | null;
  legend: { range: [number, number]; units: string } | null;
}

interface PluginState {
  app?: GeoLibreAppAPI;
  ocsUrl: string;
  collections: OcsCollectionSummary[];
  instanceExtent: InstanceExtent | null;
  datasetId: string | null;
  spec: RenderSpec | null;
  /** The table dataset shown instead of a raster, if any. */
  table: TableView | null;
  /** The step chosen on each dimension of the raster or table shown, by dimension key. */
  selector: Record<string, number>;
  nativeLayerId: string | null; // id returned by app.addZarrLayer
  temporalDetach: (() => void) | null; // unbinds the layer from the native Time Slider (#1448)
  style: { colormapName: string; clim: [number, number]; opacity: number };
  /** Feature collections drawn as vector layers, by collection id. Independent of the
   * single raster dataset, so boundaries can sit on top of any climate layer. */
  vectors: Map<string, VectorSpec>;
}

/** The serializable subset of state persisted via getProjectState / restored via
 * applyProjectState. Deliberately excludes the live runtime fields (app, layer, detachers)
 * that must not round-trip through a saved project. */
interface OcsProjectState {
  ocsUrl?: string;
  datasetId?: string | null;
  selector?: Record<string, number>;
  features?: string[];
}

const state: PluginState = {
  ocsUrl: "",
  collections: [],
  instanceExtent: null,
  datasetId: null,
  spec: null,
  table: null,
  selector: {},
  nativeLayerId: null,
  temporalDetach: null,
  style: { colormapName: "viridis", clim: [0, 100], opacity: 1 },
  vectors: new Map(),
};

// Curated colormaps offered in the panel (chroma/ColorBrewer names); the dataset's
// own default is prepended when it isn't already in the list.
const COLORMAP_NAMES = [
  "viridis",
  "turbo",
  "magma",
  "plasma",
  "inferno",
  "cividis",
  "RdBu_r",
  "RdYlBu_r",
  "Spectral_r",
  "Blues",
  "Reds",
  "Greens",
  "YlGnBu",
  "YlOrRd",
];

// --- tiny DOM helpers -------------------------------------------------------

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function button(label: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", "ocs-btn", label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

// Panel DOM references, rebuilt on each render(container).
interface PanelRefs {
  /** Holds the selected dataset's metadata, controls and legend; hidden when none is selected. */
  datasetSection: HTMLElement;
  status: HTMLElement;
  collectionSelect: HTMLSelectElement;
  meta: HTMLElement;
  dims: HTMLElement;
  legend: HTMLElement;
  styleControls: HTMLElement;
  vectors: HTMLElement;
}
let panel: PanelRefs | null = null;

function setStatus(msg: string, isError = false): void {
  if (!panel) return;
  panel.status.textContent = msg;
  panel.status.classList.toggle("ocs-error", isError);
}

// --- rendering --------------------------------------------------------------

function nativeName(spec: RenderSpec): string {
  return `OCS: ${spec.title}`;
}

/** Map our render spec + live style into GeoLibre's native addZarrLayer options. */
function buildZarrOptions(spec: RenderSpec): GeoLibreZarrLayerOptions {
  return {
    variable: spec.variable,
    selector: { ...state.selector },
    clim: state.style.clim,
    colormap: buildColormap(state.style.colormapName),
    opacity: state.style.opacity,
    // Open Geo Service publishes a dataset's current version on the repository's main branch.
    icechunk: { branch: "main" },
    ...(spec.crs ? { crs: spec.crs } : {}),
    ...(spec.bounds ? { bounds: spec.bounds } : {}),
    ...(lowestVectorLayerId() ? { beforeLayerId: lowestVectorLayerId() } : {}),
  };
}

/** The bottom-most of our boundary layers, so a raster can be inserted beneath them all. */
function lowestVectorLayerId(): string | undefined {
  const ids = [...state.vectors.keys()].map(vectorLayerId);
  if (ids.length === 0) return undefined;
  const order = state.app?.getLayers?.();
  if (!order) return ids[0];
  return order.find((id) => ids.includes(id)) ?? ids[0];
}

/** Whether a raster layer sits above any of our boundary layers in the project order. */
function rasterAboveVectors(rasterLayerId: string): boolean {
  const order = state.app?.getLayers?.();
  if (!order) return true; // can't tell: assume the host appended it on top
  const rasterIndex = order.indexOf(rasterLayerId);
  return [...state.vectors.keys()].some((id) => {
    const vectorIndex = order.indexOf(vectorLayerId(id));
    return vectorIndex >= 0 && rasterIndex > vectorIndex;
  });
}

function removeLayer(): void {
  if (state.temporalDetach) {
    state.temporalDetach();
    state.temporalDetach = null;
  }
  // GeoLibre's Zarr control takes the layer off the map; removing it there first makes the control's
  // own removal fail with a map error in Diagnostics.
  if (state.nativeLayerId) state.app?.removeLayer?.(state.nativeLayerId);
  state.nativeLayerId = null;
}

function applySelector(): void {
  if (state.nativeLayerId) {
    // In-place re-select on the host's layer (no rebuild) — GeoLibre #1447.
    void state.app?.setZarrLayerSelector?.(state.nativeLayerId, { ...state.selector });
  }
}

/** Parse a STAC time-step string ("2026-01-01" or "2026-01-01 00:00") to epoch ms. */
function stepTime(step: string | number): number {
  return new Date(String(step).replace(" ", "T")).getTime();
}

/** Nearest time-step index to a Date, for the Time Slider adapter. */
function nearestTimeIndex(steps: Array<string | number>, date: Date): number {
  const target = date.getTime();
  let best = -1;
  let bestDiff = Infinity;
  for (let i = 0; i < steps.length; i++) {
    const t = stepTime(steps[i]);
    if (Number.isNaN(t)) continue;
    const diff = Math.abs(t - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i;
    }
  }
  return best;
}

/** The dataset's period type as a Time Slider stepping granularity (undefined → let GeoLibre
 * auto-pick from the span). Honored once GeoLibre supports adapter granularity (see issue). */
function granularityForPeriod(period: string | null): GeoLibreTimeGranularity | undefined {
  switch (period) {
    case "Hourly":
      return "hour";
    case "Daily":
    case "Weekly":
      return "day";
    case "Monthly":
    case "Seasonal":
      return "month";
    case "Yearly":
      return "year";
    default:
      return undefined;
  }
}

/** Bind the dataset's time dimension to GeoLibre's native Time Slider (#1448), so the
 * timeline drives the layer's time selector. Replaces our own in-panel time slider. */
function bindToTimeSlider(spec: RenderSpec, layerId: string): void {
  const app = state.app;
  if (!app?.registerTemporalLayer) return;
  const timeDim = spec.dims.find((d) => d.isTemporal && d.count > 1);
  if (!timeDim) {
    // No periods (e.g. a single-year dataset like WorldPop population): drop the
    // temporal adapter GeoLibre's addZarrLayer auto-registers from the store's time
    // axis, so the layer isn't treated as temporal / bindable to the Time Slider.
    app.unregisterTemporalLayer?.(layerId);
    return;
  }
  // ISO strings (index-aligned with the store's time axis) for the Time Slider to parse.
  const values = timeDim.steps.map((s) => String(s).replace(" ", "T"));
  const granularity = granularityForPeriod(spec.temporalResolution);
  state.temporalDetach = app.registerTemporalLayer(
    layerId,
    {
      dimension: timeDim.key,
      getTimeValues: () => values,
      setTime: (date) => {
        const index = nearestTimeIndex(timeDim.steps, date);
        if (index < 0) return;
        state.selector[timeDim.key] = index;
        applySelector();
      },
      // Step by the dataset's period type, and constrain the slider's unit controls to it
      // (e.g. a daily cube shows a day-only track). Honored once GeoLibre #1502 lands.
      ...(granularity ? { granularity, displayUnits: [granularity] } : {}),
    },
    { bind: true },
  );
}

let _styleDebounce: number | undefined;
let styleChange = 0;

/** Apply live colormap/clim. The native layer has no style setter yet, so rebuild it
 * (debounced) with fresh options. */
function applyStyle(spec: RenderSpec): void {
  const styleToken = ++styleChange;
  const datasetToken = datasetLoad;
  const app = state.app;
  const isCurrent = () => styleToken === styleChange && datasetToken === datasetLoad && state.app === app
    && canStyleRaster(spec);
  window.clearTimeout(_styleDebounce);
  _styleDebounce = window.setTimeout(() => void rebuildNative(isCurrent), 200);
}

async function rebuildNative(isCurrent: () => boolean): Promise<void> {
  const app = state.app;
  const spec = state.spec;
  if (!app?.addZarrLayer || !spec || !isCurrent()) return;
  // Keep the committed layer and its bindings until its replacement is ready.
  // GeoLibre creates a distinct native id for each addition.
  try {
    const layerId = await app.addZarrLayer(nativeName(spec), spec.icechunkHref, buildZarrOptions(spec));
    if (!isCurrent()) {
      app.removeLayer?.(layerId);
      return;
    }
    removeLayer();
    state.nativeLayerId = layerId;
    // The user may have stepped the old raster while its replacement was loading.
    applySelector();
    bindToTimeSlider(spec, layerId);
    keepVectorsOnTop(layerId);
  } catch (err) {
    if (isCurrent()) setStatus(`Failed to restyle ${spec.title}: ${(err as Error).message}`, true);
  }
}

/** Draw the raster. `isCurrent` reports whether this load is still the one the user wants;
 * a layer created after it went stale is removed. Returns false when nothing was drawn. */
async function renderLayer(
  spec: RenderSpec,
  bbox: [number, number, number, number] | null,
  isCurrent: () => boolean = () => true,
): Promise<boolean> {
  const app = state.app;
  const map = app?.getMap?.();
  if (!app || !map) {
    setStatus("GeoLibre map is not available.", true);
    return false;
  }
  if (!app.addZarrLayer) {
    setStatus("Climate datasets need GeoLibre 3.13 or later.", true);
    return false;
  }
  removeLayer();

  state.selector = {};
  for (const d of spec.dims) state.selector[d.key] = d.index;

  // Render through the host's own zarr-layer (GeoLibre 2.4+, #1447; Icechunk 3.13+, #3831): native Layers and
  // Style-panel integration, CRS from proj4, and no second copy of the renderer and its
  // WebAssembly codecs in this bundle.
  const layerId = await app.addZarrLayer(nativeName(spec), spec.icechunkHref, buildZarrOptions(spec));
  if (!isCurrent()) {
    app.removeLayer?.(layerId);
    return false;
  }
  state.nativeLayerId = layerId;
  bindToTimeSlider(spec, layerId);
  keepVectorsOnTop(layerId);

  // Keep the current view while the instance extent is reasonably framed (the user is
  // looking at the country); re-frame the dataset if we've navigated off it or zoomed so
  // far out it's tiny. Right after connect the view is the instance extent, so selecting a
  // dataset won't jump the camera.
  if (bbox && app.fitBounds && shouldFitToDataset()) app.fitBounds(bbox);
  return true;
}

// --- vector layers (feature collections) ------------------------------------

function vectorLayerId(collectionId: string): string {
  return `ocs-features-${collectionId}`;
}

/** Draw a feature collection from its PMTiles archive. GeoLibre renders it natively: the
 * layer gets the host's Layers-panel entry, Style panel and project persistence. */
// The latest load per collection. Unticking a boundary, switching instance or deactivating
// invalidates it, so a load that finishes afterwards does not add the layer back.
const vectorLoads = new Map<string, number>();
let vectorLoadSeq = 0;

async function addVectorLayer(collectionId: string): Promise<boolean> {
  const app = state.app;
  if (!app?.registerExternalNativeLayer) {
    setStatus("This GeoLibre version cannot add vector layers from a plugin.", true);
    return false;
  }
  // No early return for a layer we think is drawn: the user may have removed it in the
  // Layers panel, and registering the same id again only updates it.
  const token = ++vectorLoadSeq;
  vectorLoads.set(collectionId, token);
  const ocsUrl = state.ocsUrl;
  const current = () => vectorLoads.get(collectionId) === token && state.ocsUrl === ocsUrl;
  setStatus(`Loading ${collectionId}…`);
  try {
    const collection = await fetchCollection(collectionHref(collectionId));
    // The written collection's id is kind-prefixed (vectors/<id>); keep the catalog's, which removal uses.
    const spec = { ...buildVectorSpec(collection, await fetchVectorStyle(collection)), id: collectionId };
    if (!current()) {
      setStatus("");
      return false;
    }
    vectorLoads.delete(collectionId);
    registerVectorLayer(spec);
    state.vectors.set(collectionId, spec);
    if (!state.spec && !state.table && spec.bbox && app.fitBounds && shouldFitToDataset()) app.fitBounds(spec.bbox);
    setStatus("");
    return true;
  } catch (err) {
    if (current()) {
      vectorLoads.delete(collectionId);
      setStatus(`Failed to load ${collectionId}: ${(err as Error).message}`, true);
    }
    return false;
  }
}

/** Register a boundary layer with GeoLibre, which draws it from the PMTiles archive.
 * Boundaries are outlines: the fill layer stays (transparent) so a click inside a
 * polygon still identifies it, and the Style panel can raise its opacity. */
function registerVectorLayer(
  spec: VectorSpec,
  style: VectorStyle = { ...spec.style, fillOpacity: 0 },
  opacity?: number,
): void {
  const app = state.app;
  if (!app?.registerExternalNativeLayer) return;
  const id = vectorLayerId(spec.id);
  app.registerExternalNativeLayer({
      id,
      name: `OCS: ${spec.title}`,
      type: "pmtiles",
      sourceId: id,
      source: { url: spec.pmtilesHref, sourceLayers: spec.sourceLayers, tileType: "vector", type: "vector" },
      sourcePath: spec.pmtilesHref,
      nativeLayerIds: pmtilesNativeLayerIds(id, spec.sourceLayers),
      style: { ...style },
      ...(opacity != null ? { opacity } : {}),
      metadata: {
        sourceKind: "pmtiles-url",
        sourceLayers: spec.sourceLayers,
        tileType: "vector",
        pickable: true,
        datasetId: spec.id,
        ocsUrl: state.ocsUrl,
        pluginId: PLUGIN_ID,
        ...(spec.attribution ? { attribution: spec.attribution } : {}),
      },
    });
}

/** Keep boundaries above the raster. The native raster is inserted beneath them through
 * `beforeLayerId`; only when the host ignored that (GeoLibre before #3140) do we re-register the boundaries on top, which briefly redraws them. */
function keepVectorsOnTop(rasterLayerId: string | null): void {
  if (state.vectors.size === 0 || !rasterLayerId) return;
  if (rasterAboveVectors(rasterLayerId)) restackVectorLayers();
}

/** Re-register the boundaries so the host appends them on top again. Removes and re-adds
 * their sources, so the boundaries blink; used only as the fallback above. */
function restackVectorLayers(): void {
  for (const spec of state.vectors.values()) {
    // Carry over what the user set in the Style panel: the host has already applied it to
    // the native layers, and re-registering from the collection style would discard it.
    const style = currentVectorStyle(spec);
    const opacity = state.app?.listLayers?.().find((l) => l.id === vectorLayerId(spec.id))?.opacity;
    state.app?.unregisterExternalNativeLayer?.(vectorLayerId(spec.id));
    registerVectorLayer(spec, style, opacity);
  }
}

/** A boundary's paint as it is on the map now, falling back to the collection's outline
 * style for anything the map does not report as a plain value. */
function currentVectorStyle(spec: VectorSpec): VectorStyle {
  const style: VectorStyle = { ...spec.style, fillOpacity: 0 };
  const map = state.app?.getMap?.();
  const [fillId, lineId] = pmtilesNativeLayerIds(vectorLayerId(spec.id), spec.sourceLayers);
  if (!map?.getPaintProperty || !fillId || !lineId) return style;
  const read = (layerId: string, name: string): unknown => {
    try {
      return map.getLayer(layerId) ? map.getPaintProperty?.(layerId, name) : undefined;
    } catch {
      return undefined;
    }
  };
  const fillColor = read(fillId, "fill-color");
  const fillOpacity = read(fillId, "fill-opacity");
  const strokeColor = read(lineId, "line-color");
  const strokeWidth = read(lineId, "line-width");
  if (typeof fillColor === "string") style.fillColor = fillColor;
  if (typeof fillOpacity === "number") style.fillOpacity = fillOpacity;
  if (typeof strokeColor === "string") style.strokeColor = strokeColor;
  if (typeof strokeWidth === "number") style.strokeWidth = strokeWidth;
  return style;
}

function removeVectorLayer(collectionId: string): void {
  vectorLoads.delete(collectionId); // cancels a load still in flight
  if (!state.vectors.delete(collectionId)) return;
  // Unregistering removes the store layer; the host then drops its native layers and source.
  state.app?.unregisterExternalNativeLayer?.(vectorLayerId(collectionId));
}

/** Drop boundaries a restored selection does not include. `connect` keeps them when the
 * instance is unchanged, so without this a restored project would keep extra boundaries. */
function restoreVectorSelection(features: string[]): void {
  for (const id of [...state.vectors.keys()]) {
    if (!features.includes(id)) removeVectorLayer(id);
  }
}

function removeAllVectorLayers(): void {
  vectorLoads.clear();
  for (const id of [...state.vectors.keys()]) removeVectorLayer(id);
}

function currentViewBbox(): [number, number, number, number] | null {
  const bounds = state.app?.getMap?.()?.getBounds?.();
  if (!bounds) return null;
  const [[west, south], [east, north]] = bounds.toArray();
  return [west, south, east, north];
}

function bboxesIntersect(
  a: [number, number, number, number],
  b: [number, number, number, number],
): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

// Re-frame on the dataset once the instance extent fills less than ~1/this of the view's
// tighter axis — i.e. the country has shrunk to a speck from zooming out.
const MAX_EXTENT_ZOOM_OUT = 2.5;

/** Whether to re-frame on the dataset: when we've navigated off the instance extent, or
 * zoomed so far out that the extent is tiny. Otherwise keep the current view. */
function shouldFitToDataset(): boolean {
  const ext = state.instanceExtent;
  if (!ext) return true;
  const view = currentViewBbox();
  if (!view) return true;
  if (!bboxesIntersect(view, ext.bbox)) return true; // navigated off the extent
  const extW = ext.bbox[2] - ext.bbox[0];
  const extH = ext.bbox[3] - ext.bbox[1];
  if (extW <= 0 || extH <= 0) return false;
  const zoomOut = Math.min((view[2] - view[0]) / extW, (view[3] - view[1]) / extH);
  return zoomOut > MAX_EXTENT_ZOOM_OUT; // extent too small in view → re-frame
}

/** Restore a persisted dimension selection onto the spec's dims. renderLayer seeds
 * state.selector (and the panel controls read `dim.index`), so applying it here is what
 * makes a restored project open at the saved step. Keys absent from the current store, or
 * indices out of range, are ignored — a saved project may predate a dataset change. */
function applySavedSelector(dims: DimState[], saved: Record<string, number>): void {
  for (const dim of dims) {
    const v = saved[dim.key];
    if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < dim.count) {
      dim.index = v;
    }
  }
}

/** GeoLibre's Time Slider opens on the first period (so play runs forward from the start).
 * Draw that period from the outset; starting at the latest would render it once and then
 * jump to the first as soon as the slider binds, which shows as a flash. */
function startAtFirstPeriod(dims: DimState[]): void {
  for (const dim of dims) {
    if (dim.isTemporal) dim.index = 0;
  }
}

/** Where the instance's catalog lists a collection. Every load connects first, which reads the catalog. */
/** A collection's title from the catalog, or its id when the catalog does not list it. */
function listedTitle(id: unknown): string {
  return state.collections.find((c) => c.id === String(id))?.title ?? String(id ?? "");
}

function collectionHref(id: string): string {
  const listed = state.collections.find((c) => c.id === id);
  if (!listed) throw new Error(`'${id}' is not in this instance's catalog`);
  return listed.href;
}

// Bumped by every dataset load and by clearing the dataset, so a load that finishes after
// the user picked another dataset (or the placeholder) does not draw its layer.
let datasetLoad = 0;
let pendingDatasetLoad: number | null = null;
let committedRaster: RenderSpec | null = null;

function beginDatasetLoad(): number {
  pendingDatasetLoad = ++datasetLoad;
  return datasetLoad;
}

function canStyleRaster(spec: RenderSpec): boolean {
  // The old controls may still be mounted during a selection. Only the
  // successfully drawn raster can use them, once the current load settles.
  return state.spec === spec && committedRaster === spec && pendingDatasetLoad !== datasetLoad;
}

async function loadDataset(datasetId: string, savedSelector?: Record<string, number>): Promise<void> {
  if (!state.ocsUrl) return;
  if (state.collections.find((c) => c.id === datasetId)?.kind === "table") {
    return loadTable(datasetId, savedSelector);
  }
  const token = beginDatasetLoad();
  setStatus(`Loading ${datasetId}…`);
  try {
    const collection = await fetchCollection(collectionHref(datasetId));
    if (token !== datasetLoad) return;
    const spec = buildRenderSpec(collection);
    if (savedSelector) applySavedSelector(spec.dims, savedSelector);
    else if (state.app?.registerTemporalLayer) startAtFirstPeriod(spec.dims);
    const bbox = collection.extent?.spatial?.bbox?.[0] ?? null;
    removeTable();
    state.datasetId = datasetId;
    state.spec = spec;
    state.style = { colormapName: spec.colormapName, clim: spec.clim, opacity: 1 };
    if (!(await renderLayer(spec, bbox, () => token === datasetLoad))) return;
    committedRaster = spec;
    renderRasterPanel(spec);
    panel?.datasetSection.classList.remove("ocs-hidden");
    setStatus("");
  } catch (err) {
    if (token === datasetLoad) setStatus(`Failed to load ${datasetId}: ${(err as Error).message}`, true);
  } finally {
    if (pendingDatasetLoad === token) pendingDatasetLoad = null;
  }
}

/** Drop the raster or table layer and hide its panel section, e.g. when the placeholder is chosen. */
function clearDataset(): void {
  datasetLoad++; // cancels a load still in flight
  committedRaster = null;
  removeLayer();
  removeTable();
  state.datasetId = null;
  state.spec = null;
  state.selector = {};
  panel?.datasetSection.classList.add("ocs-hidden");
  if (panel) panel.collectionSelect.value = "";
}

/** Leave out the tables that cannot be drawn on a map: those whose rows do not each name a
 * feature, a period and a value, and those this plugin may not read (it does not sign in). */
async function withoutUndrawableTables(collections: OcsCollectionSummary[]): Promise<OcsCollectionSummary[]> {
  const drawable = await Promise.all(
    collections.map(async (c) => {
      if (c.kind !== "table") return true;
      try {
        return isMappable(columnMeanings(await fetchCollection(c.href)));
      } catch {
        return false;
      }
    }),
  );
  return collections.filter((_, i) => drawable[i]);
}

async function connect(ocsUrl: string): Promise<void> {
  const next = ocsUrl.trim();
  // Layers from another instance would no longer match the panel; drop them.
  if (next !== state.ocsUrl) {
    removeAllVectorLayers();
    clearDataset();
  }
  state.ocsUrl = next;
  if (!state.ocsUrl) {
    setStatus("Enter an Open Geo Service URL.", true);
    return;
  }
  setStatus("Connecting…");
  try {
    const [listed, extent] = await Promise.all([
      fetchCatalog(state.ocsUrl),
      fetchInstanceExtent(state.ocsUrl),
    ]);
    const collections = await withoutUndrawableTables(listed);
    state.collections = collections;
    state.instanceExtent = extent;
    renderCollectionOptions();
    renderVectorOptions();
    // Frame the instance extent up front, before any dataset is selected.
    if (extent && state.app?.fitBounds) state.app.fitBounds(extent.bbox);
    const where = extent?.name ? `${extent.name} — ` : "";
    const count = (kind: OcsCollectionSummary["kind"]) => collections.filter((c) => c.kind === kind).length;
    const tables = count("table");
    const vectors = count("vector");
    const parts = [
      `${count("raster")} datasets`,
      ...(tables ? [`${tables} tables`] : []),
      ...(vectors ? [`${vectors} boundary layers`] : []),
    ];
    setStatus(collections.length ? `${where}${parts.join(", ")}` : `${where}no published datasets`);
  } catch (err) {
    setStatus(`Could not reach ${state.ocsUrl}/stac/catalog.json: ${(err as Error).message}`, true);
  }
}

// --- table datasets ---------------------------------------------------------

const TABLE_LAYER_ID = "ocs-table";
// A feature the selection holds no value for shows through; a point stays visible in grey.
const NO_VALUE_FILL = "rgba(0, 0, 0, 0)";
const NO_VALUE_CIRCLE = "#999999";

/** The rasters a table was computed from: its `derived_from` links that lead to a datacube. One
 * that cannot be read is left out, so a table is drawn without its class names rather than not at all. */
async function sourceRasters(collection: Record<string, any>): Promise<Record<string, any>[]> {
  const links: Array<Record<string, any>> = Array.isArray(collection.links) ? collection.links : [];
  const read = await Promise.all(
    links
      .filter((l) => l.rel === "derived_from" && typeof l.href === "string")
      .map((l) => fetchCollection(l.href).catch(() => null)),
  );
  return read.filter((r): r is Record<string, any> => Boolean(r?.["cube:dimensions"] && r["cube:variables"]));
}

function columnLabel(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1).replace(/_/g, " ");
}

/** The Time Slider's stepping for a table's periods, from how the rows label them. */
function granularityForLabel(label: string | undefined): GeoLibreTimeGranularity | undefined {
  if (!label) return undefined;
  if (/^\d{4}$/.test(label)) return "year";
  if (/^\d{4}-\d{2}$/.test(label)) return "month";
  if (/^\d{4}-\d{2}-\d{2}$/.test(label)) return "day";
  return undefined;
}

function dropdown(key: string, label: string, steps: Array<string | number>): DimState {
  return { key, label, control: "dropdown", steps, count: steps.length, index: 0, isTemporal: false };
}

/** Show a table dataset: every row is read once, and each feature of the collection the rows
 * report on is coloured by its value for one period and one value of each other choice. */
async function loadTable(datasetId: string, savedSelector?: Record<string, number>): Promise<void> {
  const app = state.app;
  if (!app?.registerExternalNativeLayer || !app.getMap?.()) {
    setStatus("GeoLibre map is not available.", true);
    return;
  }
  const token = beginDatasetLoad();
  setStatus(`Loading ${datasetId}…`);
  try {
    const collection = await fetchCollection(collectionHref(datasetId));
    const meanings = columnMeanings(collection);
    if (!isMappable(meanings)) {
      throw new Error("its rows do not each name a feature, a period and a value, so it cannot be drawn on a map");
    }
    const [rows, names] = await Promise.all([
      fetchRows(state.ocsUrl, datasetId),
      sourceRasters(collection).then(classNames),
    ]);
    if (token !== datasetLoad) return;
    const periods = periodsOf(rows, meanings);
    const collections = collectionsOf(rows, meanings);
    if (!periods.length || !collections.length) throw new Error("the table has no rows to draw yet");
    const choices = choicesOf(rows, meanings);
    const dims: DimState[] = [
      {
        key: "period",
        label: "Period",
        control: "slider",
        steps: periods.map((p) => p.label),
        count: periods.length,
        index: periods.length - 1,
        isTemporal: true,
      },
      ...(collections.length > 1 ? [dropdown("collection", "Feature collection", collections.map(listedTitle))] : []),
      ...(meanings.values.length > 1 ? [dropdown("value", "Value", meanings.values)] : []),
      // A class code reads as its name, from the categorical raster the table was computed from.
      ...choices.map((choice) =>
        dropdown(
          `choice:${choice.column}`,
          columnLabel(choice.column),
          choice.values.map((v) => (v === null ? "(none)" : (names.get(String(v)) ?? v))),
        ),
      ),
    ];
    if (savedSelector) applySavedSelector(dims, savedSelector);
    else if (app.registerTemporalLayer) startAtFirstPeriod(dims);

    removeLayer();
    removeTable();
    state.spec = null;
    committedRaster = null;
    state.datasetId = datasetId;
    const title = state.collections.find((c) => c.id === datasetId)?.title ?? datasetId;
    const view: TableView = {
      id: datasetId,
      title,
      collection,
      rows,
      meanings,
      periods,
      collections,
      choices,
      dims,
      colours: tableColours(collection),
      layer: new TableLayer(app, TABLE_LAYER_ID),
      drawn: null,
      legend: null,
    };
    state.table = view;
    state.selector = Object.fromEntries(dims.map((d) => [d.key, d.index]));
    if (!(await selectTable(view, () => token === datasetLoad && state.table === view))) return;
    bindTableToTimeSlider(view);
    renderTablePanel(view);
    panel?.datasetSection.classList.remove("ocs-hidden");
    setStatus("");
  } catch (err) {
    if (token === datasetLoad) setStatus(`Failed to load ${datasetId}: ${(err as Error).message}`, true);
  } finally {
    if (pendingDatasetLoad === token) pendingDatasetLoad = null;
  }
}

function tableSelection(view: TableView): Selection {
  const at = (key: string) => view.dims.find((d) => d.key === key)?.index ?? 0;
  return {
    period: view.periods[at("period")]?.start ?? null,
    collection: view.collections[at("collection")] ?? null,
    value: view.meanings.values[at("value")] ?? "",
    choices: Object.fromEntries(
      view.choices.map((choice) => [choice.column, choice.values[at(`choice:${choice.column}`)] ?? null]),
    ),
  };
}

/** Draw the selection: the feature collection it reports on, when another than the one drawn,
 * and the colours of its values. False when `isCurrent` says the user moved on meanwhile. */
async function selectTable(view: TableView, isCurrent: () => boolean = () => state.table === view): Promise<boolean> {
  const selection = tableSelection(view);
  if (selection.collection !== view.drawn?.collection) {
    const collectionId = String(selection.collection);
    if (!state.collections.some((c) => c.kind === "vector" && c.id === collectionId)) {
      throw new Error(`the feature collection "${collectionId}" this table reports on is not published`);
    }
    const features = await fetchCollection(collectionHref(collectionId));
    const idProperty = featureIdProperty(features);
    if (!idProperty) {
      throw new Error(`the feature collection "${collectionId}" does not say which property identifies a feature`);
    }
    const spec = buildVectorSpec(features, await fetchVectorStyle(features));
    if (!isCurrent()) return false;
    view.layer.draw(spec, `OCS: ${view.title}`, lowestVectorLayerId());
    keepVectorsOnTop(TABLE_LAYER_ID);
    if (!view.drawn && spec.bbox && state.app?.fitBounds && shouldFitToDataset()) state.app.fitBounds(spec.bbox);
    view.drawn = { collection: selection.collection, idProperty };
  }
  const idProperty = view.drawn?.idProperty ?? "";
  const byFeature = valuesByFeature(view.rows, view.meanings, selection);
  const range = valueRange(view.rows, view.meanings, selection) ?? [0, 1];
  const colour = valueScale(view.colours, range);
  view.layer.setColours(
    colorExpression(idProperty, byFeature, colour, NO_VALUE_FILL),
    colorExpression(idProperty, byFeature, colour, NO_VALUE_CIRCLE),
  );
  view.legend = { range, units: valueUnit(view.collection, view.rows, view.meanings, selection.value) };
  return true;
}

/** Redraw after a control changed, reporting a collection that cannot be drawn in the panel. */
function reselectTable(view: TableView): void {
  state.selector = Object.fromEntries(view.dims.map((d) => [d.key, d.index]));
  selectTable(view)
    .then((drawn) => {
      if (!drawn || state.table !== view) return;
      renderTablePanel(view);
      setStatus("");
    })
    .catch((err) => {
      if (state.table !== view) return;
      // The map shows what the controls say: nothing of the collection drawn before.
      view.layer.remove();
      view.drawn = null;
      setStatus(`Cannot draw this selection: ${(err as Error).message}`, true);
    });
}

/** Step the table's periods from GeoLibre's Time Slider, as a raster's time axis is. */
function bindTableToTimeSlider(view: TableView): void {
  const app = state.app;
  const period = view.dims.find((d) => d.key === "period");
  if (!app?.registerTemporalLayer || !period || period.count < 2) return;
  const starts = view.periods.map((p) => String(p.start));
  const granularity = granularityForLabel(view.periods[0]?.label);
  state.temporalDetach = app.registerTemporalLayer(
    TABLE_LAYER_ID,
    {
      dimension: "period",
      getTimeValues: () => starts,
      setTime: (date) => {
        const index = nearestTimeIndex(starts, date);
        if (index < 0 || index === period.index || state.table !== view) return;
        period.index = index;
        reselectTable(view);
      },
      ...(granularity ? { granularity, displayUnits: [granularity] } : {}),
    },
    { bind: true },
  );
}

function removeTable(): void {
  const view = state.table;
  if (!view) return;
  if (state.temporalDetach) {
    state.temporalDetach();
    state.temporalDetach = null;
  }
  view.layer.remove();
  state.table = null;
}

function renderTablePanel(view: TableView): void {
  const selection = tableSelection(view);
  renderMeta([
    // The built-in schema's column is just "value": naming it says nothing the title does not.
    ...(selection.value === "value" ? [] : [["Value", columnLabel(selection.value)] as [string, string]]),
    ["Units", view.legend?.units ?? ""],
    ["Feature collection", listedTitle(selection.collection)],
    ["Periods", `${view.periods[0]?.label} – ${view.periods[view.periods.length - 1]?.label}`],
  ]);
  renderDimControls(view.dims, (_dim, _index, sliding) => {
    window.clearTimeout(_selectDebounce);
    if (sliding) _selectDebounce = window.setTimeout(() => reselectTable(view), 120);
    else reselectTable(view);
  });
  if (view.legend) renderLegend(view.colours, view.legend.range, view.legend.units);
  // A table's colours are decided by Open Geo Service, so there is no colormap or range to set.
  panel?.styleControls.replaceChildren();
}

// --- panel sub-renders ------------------------------------------------------

function renderCollectionOptions(): void {
  if (!panel) return;
  const sel = panel.collectionSelect;
  sel.replaceChildren();
  const placeholder = el("option", undefined, "Select a dataset…");
  placeholder.value = "";
  sel.appendChild(placeholder);
  const rasters = state.collections.filter((x) => x.kind === "raster");
  const tables = state.collections.filter((x) => x.kind === "table");
  // Tables are grouped apart only when there are any, so a raster-only instance lists as before.
  const groups: Array<[string | null, OcsCollectionSummary[]]> = tables.length
    ? [["Rasters", rasters], ["Tables", tables]]
    : [[null, rasters]];
  for (const [label, members] of groups) {
    if (members.length === 0) continue;
    const host = label ? el("optgroup") : sel;
    if (label) (host as HTMLOptGroupElement).label = label;
    for (const c of members) {
      const opt = el("option", undefined, c.title);
      opt.value = c.id;
      host.appendChild(opt);
    }
    if (host !== sel) sel.appendChild(host);
  }
  sel.value = state.datasetId ?? "";
  sel.disabled = rasters.length + tables.length === 0;
}

/** One checkbox per feature collection; each toggles its own vector layer. */
function renderVectorOptions(): void {
  if (!panel) return;
  const host = panel.vectors;
  host.replaceChildren();
  const vectors = state.collections.filter((c) => c.kind === "vector");
  host.classList.toggle("ocs-hidden", vectors.length === 0);
  if (vectors.length === 0) return;
  host.appendChild(el("span", "ocs-field-label", "Vector data"));
  for (const c of vectors) {
    const label = el("label", "ocs-check");
    const box = el("input");
    box.type = "checkbox";
    box.checked = state.vectors.has(c.id);
    box.addEventListener("change", () => {
      if (box.checked) {
        void addVectorLayer(c.id).then((ok) => {
          if (!ok) box.checked = false;
        });
      } else {
        removeVectorLayer(c.id);
      }
    });
    label.appendChild(box);
    label.appendChild(el("span", undefined, c.title));
    host.appendChild(label);
  }
}

function renderMeta(rows: Array<[string, string | null]>): void {
  if (!panel) return;
  panel.meta.replaceChildren();
  for (const [label, value] of rows) {
    const r = el("div", "ocs-meta-row");
    r.appendChild(el("span", "ocs-meta-label", label));
    r.appendChild(el("span", "ocs-meta-value", value || "—"));
    panel.meta.appendChild(r);
  }
}

function renderRasterPanel(spec: RenderSpec): void {
  renderMeta([
    ["Variable", spec.variable],
    ["Units", spec.units],
    ...(spec.temporalResolution ? [["Period type", spec.temporalResolution] as [string, string]] : []),
    ["CRS", spec.crs],
    ...(spec.source ? [["Source", spec.source] as [string, string]] : []),
  ]);
  renderDimControls(spec.dims, (dim, index, sliding) => {
    state.selector[dim.key] = index;
    if (!sliding) return applySelector();
    window.clearTimeout(_selectDebounce);
    _selectDebounce = window.setTimeout(applySelector, 120);
  });
  renderLegend(buildColormap(state.style.colormapName), state.style.clim, spec.units);
  renderStyleControls(spec);
}

let _selectDebounce: number | undefined;

function stepLabel(dim: DimState, i: number): string {
  const v = dim.steps[i];
  return v == null ? String(i) : String(v);
}

/** A control per dimension with more than one step; `onChange` gets the step chosen, and
 * whether it came from a slider being dragged (worth debouncing). */
function renderDimControls(
  dims: DimState[],
  onChange: (dim: DimState, index: number, sliding: boolean) => void,
): void {
  if (!panel) return;
  panel.dims.replaceChildren();
  // The temporal axis, when bound to GeoLibre's Time Slider (#1448), is driven there — not
  // here — so drop it from our panel to avoid a duplicate time control.
  const stepping = dims.filter((d) => d.count > 1 && !(d.isTemporal && state.temporalDetach != null));
  panel.dims.classList.toggle("ocs-hidden", stepping.length === 0);

  for (const dim of stepping) {
    const block = el("div", "ocs-dim");
    const header = el("div", "ocs-dim-header");
    header.appendChild(el("span", "ocs-dim-label", dim.label));
    const valueEl = el("span", "ocs-dim-value", stepLabel(dim, dim.index));
    header.appendChild(valueEl);
    block.appendChild(header);

    if (dim.control === "slider") {
      const slider = el("input", "ocs-slider");
      slider.type = "range";
      slider.min = "0";
      slider.max = String(dim.count - 1);
      slider.step = "1";
      slider.value = String(dim.index);
      slider.addEventListener("input", () => {
        const idx = Number(slider.value);
        dim.index = idx;
        valueEl.textContent = stepLabel(dim, idx);
        onChange(dim, idx, true);
      });
      block.appendChild(slider);
    } else {
      const select = el("select", "ocs-select");
      dim.steps.forEach((s, i) => {
        const opt = el("option", undefined, String(s));
        opt.value = String(i);
        select.appendChild(opt);
      });
      select.value = String(dim.index);
      select.addEventListener("change", () => {
        const idx = Number(select.value);
        dim.index = idx;
        valueEl.textContent = stepLabel(dim, idx);
        onChange(dim, idx, false);
      });
      block.appendChild(select);
    }
    panel.dims.appendChild(block);
  }
}

// A measured range arrives as 36.84123456789; keep four significant digits.
const formatValue = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 4 }).format;

function renderLegend(colors: string[], clim: [number, number], units: string): void {
  if (!panel) return;
  panel.legend.replaceChildren();
  const bar = el("div", "ocs-legend-bar");
  bar.style.background = `linear-gradient(to right, ${colors.join(",")})`;
  const scale = el("div", "ocs-legend-scale");
  scale.appendChild(el("span", undefined, formatValue(clim[0])));
  scale.appendChild(el("span", undefined, units || ""));
  scale.appendChild(el("span", undefined, formatValue(clim[1])));
  panel.legend.appendChild(bar);
  panel.legend.appendChild(scale);
}

// Colormap + rescale styling — owned here because GeoLibre's right-panel raster controls
// don't reach zarr-layer's colormap/clim. Opacity is intentionally NOT offered here: it's
// driven by GeoLibre's Style panel on the native addZarrLayer layer, so exposing our own
// slider would duplicate that control.
function renderStyleControls(spec: RenderSpec): void {
  if (!panel) return;
  const host = panel.styleControls;
  host.replaceChildren();

  // Colormap dropdown → layer.setColormap
  const cmRow = el("div", "ocs-row");
  cmRow.appendChild(el("label", "ocs-field-label", "Colormap"));
  const cmSelect = el("select", "ocs-select");
  for (const name of [state.style.colormapName, ...COLORMAP_NAMES.filter((n) => n !== state.style.colormapName)]) {
    const opt = el("option", undefined, name);
    opt.value = name;
    cmSelect.appendChild(opt);
  }
  cmSelect.value = state.style.colormapName;
  cmSelect.addEventListener("change", () => {
    if (!canStyleRaster(spec)) return;
    state.style.colormapName = cmSelect.value;
    applyStyle(spec);
    renderLegend(buildColormap(state.style.colormapName), state.style.clim, spec.units);
  });
  cmRow.appendChild(cmSelect);
  host.appendChild(cmRow);

  // Min / max rescale → layer.setClim
  const climRow = el("div", "ocs-row");
  climRow.appendChild(el("label", "ocs-field-label", "Range (min / max)"));
  const climInputs = el("div", "ocs-clim");
  const minInput = el("input", "ocs-input");
  minInput.type = "number";
  minInput.value = String(state.style.clim[0]);
  const maxInput = el("input", "ocs-input");
  maxInput.type = "number";
  maxInput.value = String(state.style.clim[1]);
  const applyClim = () => {
    if (!canStyleRaster(spec)) return;
    const mn = Number(minInput.value);
    const mx = Number(maxInput.value);
    if (Number.isFinite(mn) && Number.isFinite(mx) && mn < mx) {
      state.style.clim = [mn, mx];
      applyStyle(spec);
      renderLegend(buildColormap(state.style.colormapName), state.style.clim, spec.units);
    }
  };
  minInput.addEventListener("change", applyClim);
  maxInput.addEventListener("change", applyClim);
  climInputs.appendChild(minInput);
  climInputs.appendChild(maxInput);
  climRow.appendChild(climInputs);
  host.appendChild(climRow);
}

// --- panel shell ------------------------------------------------------------

function renderPanel(container: HTMLElement): () => void {
  container.replaceChildren();
  const root = el("div", "ocs-panel");

  const urlRow = el("div", "ocs-row");
  const urlInput = el("input", "ocs-input");
  urlInput.type = "text";
  urlInput.placeholder = "https://my-climate-service.org";
  urlInput.value = state.ocsUrl;
  urlInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") void connect(urlInput.value);
  });
  urlRow.appendChild(el("label", "ocs-field-label", "Open Geo Service URL"));
  urlRow.appendChild(urlInput);
  const actions = el("div", "ocs-actions");
  actions.appendChild(button("Connect", () => void connect(urlInput.value)));
  const demo = button("Try Nepal demo", () => {
    urlInput.value = DEMO_URL;
    void connect(DEMO_URL);
  });
  demo.classList.add("ocs-btn-secondary");
  demo.title = DEMO_URL;
  actions.appendChild(demo);
  urlRow.appendChild(actions);
  root.appendChild(urlRow);

  const status = el("div", "ocs-status");
  root.appendChild(status);

  const collectionSelect = el("select", "ocs-select");
  collectionSelect.disabled = true;
  collectionSelect.setAttribute("aria-label", "Climate dataset");
  collectionSelect.addEventListener("change", () => {
    if (collectionSelect.value) void loadDataset(collectionSelect.value);
    else clearDataset();
  });
  root.appendChild(collectionSelect);

  const datasetSection = el("div", "ocs-dataset ocs-hidden");
  const meta = el("div", "ocs-meta");
  const dims = el("div", "ocs-dims ocs-hidden");
  const legend = el("div", "ocs-legend");
  const styleControls = el("div", "ocs-style");
  datasetSection.append(meta, dims, legend, styleControls);
  root.appendChild(datasetSection);

  const vectors = el("div", "ocs-vectors ocs-hidden");
  root.appendChild(vectors);

  container.appendChild(root);
  panel = { datasetSection, status, collectionSelect, meta, dims, legend, styleControls, vectors };

  // Restore state if the panel is reopened after being built once.
  if (state.collections.length) {
    renderCollectionOptions();
    renderVectorOptions();
  }
  if (state.spec) renderRasterPanel(state.spec);
  if (state.table) renderTablePanel(state.table);
  datasetSection.classList.toggle("ocs-hidden", state.spec == null && state.table == null);

  return () => {
    panel = null;
  };
}

// --- plugin object ----------------------------------------------------------

let unregisterPanel: (() => void) | undefined;

export const plugin: GeoLibrePlugin = {
  id: PLUGIN_ID,
  name: "Open Geo Service",
  // Injected from package.json at build time (see vite.geolibre.config.ts) so the
  // manifest, bundle, and package.json versions stay in lockstep.
  version: __OCS_PLUGIN_VERSION__,
  urlParameterNames: [OCS_URL_PARAM, DATASET_PARAM, FEATURES_PARAM],

  activate(app) {
    state.app = app;
    unregisterPanel = app.registerRightPanel?.({
      id: PANEL_ID,
      title: "Open Geo Service",
      dock: "right-of-layers",
      defaultWidth: 320,
      render: (container) => renderPanel(container),
    });
    app.openRightPanel?.(PANEL_ID);
  },

  deactivate(app) {
    datasetLoad++; // a raster or table still loading must not draw once the plugin is off
    committedRaster = null;
    removeLayer();
    removeTable();
    removeAllVectorLayers();
    unregisterPanel?.();
    unregisterPanel = undefined;
    app.unregisterRightPanel?.(PANEL_ID);
    panel = null;
    state.app = undefined;
  },

  async handleUrlParameters(app, params) {
    state.app = app;
    const ocsUrl = params.get(OCS_URL_PARAM);
    const dataset = params.get(DATASET_PARAM);
    const features = (params.get(FEATURES_PARAM) ?? "").split(",").map((f) => f.trim()).filter(Boolean);
    if (ocsUrl) {
      await connect(ocsUrl);
      if (dataset) await loadDataset(dataset);
      restoreVectorSelection(features);
      for (const id of features) await addVectorLayer(id);
      renderVectorOptions();
    }
  },

  getProjectState() {
    return {
      ocsUrl: state.ocsUrl,
      datasetId: state.datasetId,
      selector: state.selector,
      features: [...state.vectors.keys()],
    };
  },

  applyProjectState(app, raw) {
    state.app = app;
    const s = (raw ?? {}) as OcsProjectState;
    if (typeof s.ocsUrl === "string" && s.ocsUrl) {
      const savedSelector = s.selector && typeof s.selector === "object" ? s.selector : undefined;
      const features = Array.isArray(s.features) ? s.features.filter((f): f is string => typeof f === "string") : [];
      void connect(s.ocsUrl).then(async () => {
        if (s.datasetId) await loadDataset(s.datasetId, savedSelector);
        restoreVectorSelection(features);
        for (const id of features) await addVectorLayer(id);
        renderVectorOptions();
      });
    }
  },
};

export default plugin;
