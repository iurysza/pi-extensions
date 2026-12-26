import { CYAN } from "../../render.js";
import { count, firstLine, joinFacts, rawExpanded, resultText, type CardSpec } from "../spec.js";

const VERBS: Record<string, string> = { snap: "read", act: "switch", fill: "fill", open: "show", here: "find this terminal", shot: "look" };
/** A shot by its numbers: the picture itself is the image block. */
const shot = (s: any) => s.unchanged ? "unchanged" : joinFacts(`${s.width}x${s.height}`, `${Math.max(1, Math.round(s.bytes / 1024))} KB`,
  s.shot && `shot ${s.shot} of 6`, s.sent ? "" : "saved, not sent", s.moved ? "changed during capture" : "");
/** The lines inside the CLI's <ui-data> frame. */
const lines = (r: Parameters<typeof resultText>[0]) => resultText(r).split("\n").filter((l) => l && !/^<\/?ui-data>$/.test(l));

export const herdrUiSpecs: Record<string, CardSpec> = {
  herdr_ui: {
    icon: "󰕰", color: CYAN, label: "herdr",
    headline: (a) => VERBS[a.verb] ?? String(a.verb ?? ""),
    target: (a) => (a.verb === "shot" ? [a.region, a.ifChanged && "if changed", a.withSnap && "with snap"] : [a.target, a.value]).filter(Boolean).join(" "),
    summary: (r, a) => {
      if (r.details?.herdrShot) return shot(r.details.herdrShot);
      const all = lines(r);
      if (a.verb !== "snap") return all[0] ?? firstLine(r);
      const rows = all.filter((l) => /^(?:@e\d+|-) /.test(l));
      return joinFacts(count(rows.length, "elements"), all[0]?.split(" | ").slice(1).join(" · "));
    },
    failed: (r) => /^error \w+:/.test(resultText(r)),
    errorSummary: (r) => firstLine(r),
    expanded: rawExpanded,
  },
};
