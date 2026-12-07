import chroma from "chroma-js";
import { buildColormap } from "./colormap";

// Drawing a table dataset's values over the feature collection it reports on, ported from the
// Open Geo Service map viewer (app/src/pages/map/tables.ts) so both clients read a table alike.
//
// A table has no fixed schema, so nothing here reads a column by name: each column of a table's
// STAC collection says what it represents (`ogs:represents`) and whether it is a key column
// (`ogs:key`), and a feature collection marks its identifier column as representing `feature_id`.

// STAC/JSON documents are dynamic; type them loosely at the boundary.
type StacJson = Record<string, any>;

export type Row = Record<string, string | number | null | undefined>;
export type Cell = string | number | null;

/** The columns a table's rows are read by: those that place a row, its values and its choices. */
export interface Meanings {
  feature_id?: string;
  collection_id?: string;
  period_start?: string;
  unit?: string;
  /** The value columns. */
  values: string[];
  /** The key columns a reader picks one value of, such as a class. */
  choices: string[];
}

/** One choice a reader has: a column, and its values in the order the rows hold them. */
export interface Choice {
  column: string;
  values: Cell[];
}

/** Picks one row per feature: the period, collection and value column chosen, and a value of each choice. */
export interface Selection {
  period: Cell;
  collection: Cell;
  value: string;
  choices: Record<string, Cell>;
}

// Key columns that place a row rather than tell its values apart: one feature of one collection
// in one period. Every other key column with more than one value is a choice, such as a class.
const PLACING = new Set(["collection_id", "collection_version", "feature_id", "period_start", "dataset_id"]);
const NAMED = new Set(["feature_id", "collection_id", "period_start", "unit"]);

/** What a table's columns represent, from its STAC collection. */
export function columnMeanings(collection: StacJson): Meanings {
  const meanings: Meanings = { values: [], choices: [] };
  const columns: StacJson[] = Array.isArray(collection["table:columns"]) ? collection["table:columns"] : [];
  for (const column of columns) {
    const meaning: string | undefined = column["ogs:represents"];
    if (meaning === "value") {
      meanings.values.push(column.name);
    } else if (meaning && NAMED.has(meaning)) {
      const key = meaning as "feature_id" | "collection_id" | "period_start" | "unit";
      meanings[key] ??= column.name;
    }
    if (column["ogs:key"] && !PLACING.has(meaning ?? "")) meanings.choices.push(column.name);
  }
  return meanings;
}

/** A table can be drawn when its rows name a feature of a collection, a period and a value. */
export function isMappable(meanings: Meanings): boolean {
  return Boolean(meanings.feature_id && meanings.collection_id && meanings.period_start && meanings.values.length);
}

/** The periods in a table's rows, oldest first: `label` is the `period` the rows route adds
 * (`2026-01`), else the stored first day. */
export function periodsOf(rows: Row[], meanings: Meanings): { start: Cell; label: string }[] {
  const labels = new Map<Cell, string>();
  for (const row of rows) {
    const start = row[meanings.period_start ?? ""] ?? null;
    if (start !== null && !labels.has(start)) labels.set(start, String(row.period ?? start));
  }
  return [...labels]
    .sort(([a], [b]) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0))
    .map(([start, label]) => ({ start, label }));
}

/** Each choice column holding more than one value, with its values in order of first appearance.
 * An empty value (a row without a class) is offered as null. */
export function choicesOf(rows: Row[], meanings: Meanings): Choice[] {
  return meanings.choices
    .map((column) => ({ column, values: [...new Set(rows.map((row) => row[column] ?? null))] }))
    .filter((choice) => choice.values.length > 1);
}

/** The collections a table's rows report on, in order of first appearance. */
export function collectionsOf(rows: Row[], meanings: Meanings): Cell[] {
  return [...new Set(rows.map((row) => row[meanings.collection_id ?? ""] ?? null))].filter((id) => id !== null);
}

function selected(row: Row, meanings: Meanings, selection: Selection): boolean {
  return (
    row[meanings.collection_id ?? ""] === selection.collection &&
    row[selection.value] != null &&
    Object.entries(selection.choices).every(([column, value]) => (row[column] ?? null) === value)
  );
}

/** The values of the period, collection and choices selected, by feature id. */
export function valuesByFeature(rows: Row[], meanings: Meanings, selection: Selection): Map<string, number> {
  const values = new Map<string, number>();
  for (const row of rows) {
    if (row[meanings.period_start ?? ""] === selection.period && selected(row, meanings, selection)) {
      values.set(String(row[meanings.feature_id ?? ""]), Number(row[selection.value]));
    }
  }
  return values;
}

/** The lowest and highest value over every period of the collection and choices selected, so a
 * colour means the same value while the reader moves through the periods. Null without values. */
export function valueRange(rows: Row[], meanings: Meanings, selection: Selection): [number, number] | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (const row of rows) {
    if (selected(row, meanings, selection)) {
      const value = Number(row[selection.value]);
      lo = Math.min(lo, value);
      hi = Math.max(hi, value);
    }
  }
  return lo <= hi ? [lo, hi] : null;
}

/** A MapLibre expression giving each feature the colour of its value, matched on the tiles'
 * identifier property, and `fallback` to a feature without one. */
export function colorExpression(
  idProperty: string,
  values: Map<string, number>,
  color: (value: number) => string,
  fallback: string,
): unknown[] | string {
  if (values.size === 0) return fallback;
  const pairs = [...values].flatMap(([id, value]) => [id, color(value)]);
  return ["match", ["to-string", ["get", idProperty]], ...pairs, fallback];
}

/** The value column's unit: declared on the column, else the unit column of its rows. */
export function valueUnit(collection: StacJson, rows: Row[], meanings: Meanings, value: string): string {
  const columns: StacJson[] = Array.isArray(collection["table:columns"]) ? collection["table:columns"] : [];
  const declared = columns.find((column) => column.name === value)?.unit;
  if (declared) return String(declared);
  const row = meanings.unit ? rows.find((r) => r[meanings.unit ?? ""] != null && r[value] != null) : undefined;
  return row ? String(row[meanings.unit ?? ""]) : "";
}

/** The names of the classes of the categorical rasters a table was computed from, by code as the
 * table stores it: a per-class table names a class by its code. */
export function classNames(rasters: StacJson[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const raster of rasters) {
    for (const asset of Object.values((raster.assets ?? {}) as StacJson)) {
      const classes: StacJson[] = Array.isArray(asset?.["classification:classes"]) ? asset["classification:classes"] : [];
      for (const entry of classes) {
        names.set(String(entry.value), entry.title ?? entry.description ?? entry.name ?? String(entry.value));
      }
    }
  }
  return names;
}

/** The property a feature collection's tiles identify a feature by: its key column that
 * represents `feature_id`. Null when the collection does not say. */
export function featureIdProperty(features: StacJson): string | null {
  const columns: StacJson[] = Array.isArray(features["table:columns"]) ? features["table:columns"] : [];
  const column = columns.find((c) => c["ogs:represents"] === "feature_id" && c["ogs:key"]);
  return typeof column?.name === "string" ? column.name : null;
}

/** A table's colours, decided by Open Geo Service once for every client and published as its
 * default render: those of the raster it was computed from, else viridis. */
export function tableColours(collection: StacJson): string[] {
  const render: StacJson = collection.renders?.default ?? {};
  if (render.colormap && typeof render.colormap === "object") {
    const colours = Object.values(render.colormap as Record<string, unknown>).filter(
      (c): c is string => typeof c === "string",
    );
    if (colours.length) return colours;
  }
  return buildColormap(typeof render.colormap_name === "string" ? render.colormap_name : "viridis");
}

/** A continuous scale over `range` in the colours given; a range of one value is widened. */
export function valueScale(colours: string[], [lo, hi]: [number, number]): (value: number) => string {
  const scale = chroma.scale(colours).domain(lo === hi ? [lo, lo + 1] : [lo, hi]);
  return (value) => scale(value).hex();
}

/** Every row of a table, from the instance's `/tables/{id}/rows`. */
export async function fetchRows(ocsUrl: string, tableId: string): Promise<Row[]> {
  const res = await fetch(`${ocsUrl.replace(/\/+$/, "")}/tables/${encodeURIComponent(tableId)}/rows`);
  if (!res.ok) throw new Error(`Failed to load the table's rows (HTTP ${res.status})`);
  const body = (await res.json()) as { items?: Row[] };
  return Array.isArray(body.items) ? body.items : [];
}
