import type { NexusReminderDetails } from "../../../../shared/nexus-reminder.js";
import { CYAN, DIM, RESET } from "../../render.js";
import { oneLine, type CardArgs, type CardSpec } from "../spec.js";
import { redactSecrets } from "./talkto.js";

/** A scheduled reminder that `nexus-remind` put into the session. */
export const nexusReminderSpec: CardSpec = {
  icon: "󰀠",
  color: CYAN,
  label: "reminder",
  headline: (a: CardArgs) => (a?.scheduled ? `reminder · ${oneLine(a.scheduled)}` : "reminder"),
  target: (a: CardArgs) => redactSecrets(oneLine(a?.message ?? "")),
  summary: () => "received",
  expanded: (_r, a: CardArgs) => {
    const details = a as Partial<NexusReminderDetails>;
    return [...(details.reminderId ? [`${DIM}${details.reminderId}${RESET}`, ""] : []), ...redactSecrets(details.message ?? "").split("\n")];
  },
};
