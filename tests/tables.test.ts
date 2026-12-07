import { describe, expect, it } from "vitest";
import {
  choicesOf,
  classNames,
  colorExpression,
  columnMeanings,
  featureIdProperty,
  isMappable,
  periodsOf,
  tableColours,
  valueRange,
  valuesByFeature,
  valueUnit,
} from "../src/tables";

// A per-class table with its own column names, as a table template's schema may declare.
const collection = {
  "table:columns": [
    { name: "area", "ogs:represents": "collection_id", "ogs:key": true },
    { name: "district", "ogs:represents": "feature_id", "ogs:key": true },
    { name: "month", "ogs:represents": "period_start", "ogs:key": true },
    { name: "landcover", "ogs:key": true },
    { name: "method", "ogs:key": true },
    { name: "share", "ogs:represents": "value", unit: "1" },
    { name: "written_at" },
  ],
};
const row = (district: string, month: string, landcover: string, share: number | null) => ({
  area: "districts",
  district,
  month,
  landcover,
  method: "share",
  share,
});
const rows = [
  row("D1", "2026-02-01", "forest", 0.6),
  row("D1", "2026-01-01", "forest", 0.5),
  row("D1", "2026-01-01", "crops", 0.2),
  row("D2", "2026-01-01", "forest", null),
  { ...row("D3", "2026-01-01", "forest", 0.9), area: "regions" },
];

describe("table datasets", () => {
  it("finds the columns by what they represent, and the choices among the other key columns", () => {
    const meanings = columnMeanings(collection);
    expect(meanings).toEqual({
      collection_id: "area",
      feature_id: "district",
      period_start: "month",
      values: ["share"],
      choices: ["landcover", "method"],
    });
    expect(isMappable(meanings)).toBe(true);
    // A choice is offered only when the rows hold more than one value of it.
    expect(choicesOf(rows, meanings)).toEqual([{ column: "landcover", values: ["forest", "crops"] }]);
    expect(periodsOf(rows, meanings).map((p) => p.start)).toEqual(["2026-01-01", "2026-02-01"]);
    expect(valueUnit(collection, rows, meanings, "share")).toBe("1");
    // A table without a feature column cannot be drawn.
    const national = {
      "table:columns": [
        { name: "month", "ogs:represents": "period_start" },
        { name: "total", "ogs:represents": "value" },
      ],
    };
    expect(isMappable(columnMeanings(national))).toBe(false);
  });

  it("colours the features of one period, collection and class, on a scale over every period", () => {
    const meanings = columnMeanings(collection);
    const selection = { collection: "districts", value: "share", choices: { landcover: "forest" } };
    const values = valuesByFeature(rows, meanings, { ...selection, period: "2026-01-01" });
    expect([...values]).toEqual([["D1", 0.5]]);
    expect(valueRange(rows, meanings, { ...selection, period: null })).toEqual([0.5, 0.6]);
    expect(colorExpression("code", values, (v) => `c${v}`, "none")).toEqual([
      "match",
      ["to-string", ["get", "code"]],
      "D1",
      "c0.5",
      "none",
    ]);
    expect(colorExpression("code", new Map(), String, "none")).toBe("none");
  });

  it("names the classes of a per-class table as the categorical raster it was computed from does", () => {
    const landcover = {
      assets: {
        icechunk: {
          href: "x",
          "classification:classes": [
            { value: 10, title: "Cropland, rainfed" },
            { value: 20, name: "Irrigated" },
          ],
        },
      },
    };
    expect([...classNames([{ assets: {} }, landcover])]).toEqual([
      ["10", "Cropland, rainfed"],
      ["20", "Irrigated"],
    ]);
  });

  it("joins on the feature collection's identifier column, and colours as Open Geo Service publishes", () => {
    const features = {
      "table:columns": [
        { name: "name" },
        { name: "id", "ogs:represents": "feature_id", "ogs:key": true },
      ],
    };
    expect(featureIdProperty(features)).toBe("id");
    expect(featureIdProperty({})).toBeNull();
    // The render's colormap is the published colours, keyed 0-255, in order.
    expect(tableColours({ renders: { default: { colormap: { "0": "#000000", "1": "#ffffff" } } } })).toEqual([
      "#000000",
      "#ffffff",
    ]);
    expect(tableColours({})).toHaveLength(256);
  });
});
