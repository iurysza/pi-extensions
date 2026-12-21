import { CYAN, MAGENTA } from "../../render.js";
import { launchName, shortAgentId, subagentLabel } from "../../../../shared/agent-names.js";
import { basename, count, firstLine, joinFacts, rawExpanded, resultText, type CardSpec, type CardResult } from "../spec.js";
const shortId = shortAgentId;
// Launch name first (the `name` or type the Agent call gave it), then the short id. Names are
// recorded from tool events in tidy/index.ts; renders only read them.
const agentRef = subagentLabel;
const status = (r: CardResult): string => r.details?.status ?? resultText(r).match(/Status:\s*([\w-]+)/i)?.[1]?.toLowerCase() ?? "";
const failed = (r: CardResult) => ["error", "aborted", "stopped"].includes(status(r)) || ["not_found", "not_running"].includes(r.details?.kind) || /Agent not found|No agent found|not running|Unknown agent type|Error:/i.test(resultText(r));
const resultSummary = (r: CardResult): string => {
  const d = r.details ?? {}; const s = status(r);
  if (r.details?.kind === "not_found" || /Agent not found|No agent found/i.test(resultText(r))) return "no such agent";
  if (s === "background") return joinFacts("background", shortId(d.agentId));
  if (s === "error") return d.error ?? firstLine(r);
  if (s === "aborted") return "max turns";
  if (s === "stopped") return "stopped";
  if (s === "steered") return "wrapped up";
  return joinFacts(s === "running" ? d.activity ?? "running" : s === "completed" ? "done" : s || firstLine(r), count(d.toolUses ?? (Number(resultText(r).match(/Tool uses:\s*(\d+)/i)?.[1]) || undefined), "tools"), d.tokens ? `${d.tokens} tok` : resultText(r).match(/([\d.]+k?)\s*(?:tok|tokens)/i)?.[0]);
};
export const subagentSpecs: Record<string, CardSpec> = {
  Agent: { icon: "󰚩", color: MAGENTA, label: "subagents", headline: (a) => a.description ?? "run agent", target: (a) => `@${launchName(a) ?? "agent"}`, // its short id is in the summary ("background · 0a1b2c3d")
    summary: resultSummary, failed, running: resultSummary,
    expanded: (r, a) => [joinFacts(r.details?.modelName, r.details?.tags?.join(", "), count(r.details?.turnCount, "turns")), String(a.prompt ?? ""), ...rawExpanded(r)].filter(Boolean) },
  SubagentWorkflow: { icon: "󰚩", color: MAGENTA, label: "subagents", headline: (a) => a.meta?.description ?? (basename(a.scriptPath) || "workflow"),
    target: (a, r) => r?.details?.taskId ?? basename(a.scriptPath), summary: (r) => joinFacts(r.details?.taskId ? "background" : firstLine(r), count(r.details?.agentCount, "agents"), r.details?.tokens ? `${r.details.tokens} tok` : ""),
    failed: (r) => !!r.isError || /error|missing|failed/i.test(firstLine(r)), expanded: rawExpanded,
    running: (r) => r.details?.workflowProgress?.phaseTitle ?? "running" },
  get_subagent_result: { icon: "󰚩", color: CYAN, label: "subagents", headline: (a) => a.wait ? "wait for result" : "get result", target: (a) => agentRef(a.agent_id), summary: resultSummary, failed, expanded: rawExpanded },
  steer_subagent: { icon: "󰚩", color: MAGENTA, label: "subagents", headline: () => "steer agent", target: (a) => agentRef(a.agent_id),
    summary: (r, a) => r.details?.kind === "not_running" || /not running|already finished|not found/i.test(resultText(r)) ? firstLine(r) : `${/queued/i.test(resultText(r)) ? "queued" : "sent"} "${a.message ?? ""}"`, failed, expanded: rawExpanded },
  answer_subagent: { icon: "󰚩", color: MAGENTA, label: "subagents", headline: () => "answer agent", target: (a) => agentRef(a.agent_id),
    summary: (r, a) => failed(r) || /not running|already finished|not found|no open question/i.test(resultText(r)) ? firstLine(r) : `answered "${a.answer ?? ""}"`, failed, expanded: rawExpanded },
};
