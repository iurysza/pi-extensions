import { style } from "../../render.js";
import { argDetail, summarize, expandedLines } from "../card.js";
import { shellCommand, type CardArgs, type CardSpec } from "../spec.js";
import { hcToolSpec } from "./herdr.js";
export function builtinSpec(name: string, args?: CardArgs): CardSpec {
  if (name === "bash") {
    const hc = hcToolSpec(args);
    if (hc) return hc;
  }
  return { ...style(name), label: name, legacy: true, headline: (a) => argDetail(name, a), target: (a) => argDetail(name, a),
    summary: (r, a) => summarize(name, r, !!r.isError, a), expanded: (r, a) => expandedLines(name, a, r),
    ...(name === "bash" ? { command: shellCommand } : {}) };
}
