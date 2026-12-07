import type { VectorSpec } from "./ocs";
import type { GeoLibreAppAPI } from "./types/geolibre";

/** GeoLibre's native PMTiles layer ids: one fill, line and circle layer per source layer,
 * named the way the host's layer sync expects (`pmtilesNativeLayerIds` in GeoLibre). */
export function pmtilesNativeLayerIds(sourceId: string, sourceLayers: string[]): string[] {
  return sourceLayers.flatMap((sl) =>
    ["fill", "line", "circle"].map((kind) => `${sourceId}-${encodeURIComponent(sl).replaceAll("%", "_")}-${kind}`),
  );
}

const FILL_OPACITY = 0.8;
const OUTLINE = "#ffffff";

/**
 * A table dataset's feature collection, drawn by GeoLibre from its PMTiles archive with each
 * feature coloured by the plugin. Registered with `paintMode: "plugin"`, so GeoLibre's layer
 * sync leaves the colours alone; its opacity reaches the layer through the paint bridge.
 */
export class TableLayer {
  private fill: unknown = "#999999";
  private circle: unknown = "#999999";
  private opacity = 1;
  private nativeIds: string[] = [];
  private listening = false;

  constructor(
    private readonly app: GeoLibreAppAPI,
    readonly id: string,
  ) {}

  /** Draw the features of `spec` under `name`, beneath `beforeId` when given. */
  draw(spec: VectorSpec, name: string, beforeId?: string): void {
    this.remove();
    this.nativeIds = pmtilesNativeLayerIds(this.id, spec.sourceLayers);
    this.app.registerExternalNativeLayer?.({
      id: this.id,
      name,
      type: "pmtiles",
      sourceId: this.id,
      source: { url: spec.pmtilesHref, sourceLayers: spec.sourceLayers, tileType: "vector", type: "vector" },
      sourcePath: spec.pmtilesHref,
      nativeLayerIds: this.nativeIds,
      style: { fillColor: "#999999", fillOpacity: FILL_OPACITY, strokeColor: OUTLINE, strokeWidth: 0.5 },
      ...(beforeId ? { beforeId } : {}),
      metadata: {
        sourceKind: "pmtiles-url",
        sourceLayers: spec.sourceLayers,
        tileType: "vector",
        pickable: true,
        ...(spec.attribution ? { attribution: spec.attribution } : {}),
      },
      paintMode: "plugin",
      paintBridge: {
        setOpacity: (opacity) => {
          this.opacity = opacity;
          this.apply();
        },
      },
    });
    // GeoLibre adds the native layers when it syncs the store, and again after a style
    // reload, so the colours are applied whenever the map's style changes.
    const map = this.app.getMap?.();
    if (map?.on && !this.listening) {
      map.on("styledata", this.apply);
      this.listening = true;
    }
    this.apply();
  }

  /** Colour the features: `fill` for polygons and `circle` for points, each a colour or expression. */
  setColours(fill: unknown, circle: unknown): void {
    this.fill = fill;
    this.circle = circle;
    this.apply();
  }

  remove(): void {
    const map = this.app.getMap?.();
    if (this.listening) {
      map?.off?.("styledata", this.apply);
      this.listening = false;
    }
    if (this.nativeIds.length) this.app.unregisterExternalNativeLayer?.(this.id);
    this.nativeIds = [];
  }

  private readonly apply = (): void => {
    const map = this.app.getMap?.();
    if (!map?.setPaintProperty) return;
    for (const layerId of this.nativeIds) {
      if (!map.getLayer(layerId)) continue;
      if (layerId.endsWith("-fill")) {
        this.set(layerId, "fill-color", this.fill);
        this.set(layerId, "fill-opacity", FILL_OPACITY * this.opacity);
      } else if (layerId.endsWith("-circle")) {
        this.set(layerId, "circle-color", this.circle);
        this.set(layerId, "circle-opacity", this.opacity);
      } else if (layerId.endsWith("-line")) {
        this.set(layerId, "line-opacity", this.opacity);
      }
    }
  };

  /** Set a paint property only when it differs, so applying from `styledata` does not loop. */
  private set(layerId: string, name: string, value: unknown): void {
    const map = this.app.getMap?.();
    if (!map?.setPaintProperty) return;
    if (JSON.stringify(map.getPaintProperty?.(layerId, name)) === JSON.stringify(value)) return;
    map.setPaintProperty(layerId, name, value);
  }
}
