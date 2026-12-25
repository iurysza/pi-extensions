/**
 * Curated summary prompts, chosen with `promptPreset`. They live in JSON so
 * Herdr Pilot can offer the same list. summarize.ts adds the tool ban and the
 * previous-summary rule, and policy.ts the first message, so no preset repeats them.
 */
import presets from "./presets.json" with { type: "json" };

export interface CompactionPromptPreset {
  id: string;
  label: string;
  description: string;
  prompt: string;
}

export const COMPACTION_PROMPT_PRESETS: readonly CompactionPromptPreset[] = presets;

export function findPromptPreset(id: string | null | undefined): CompactionPromptPreset | undefined {
  return COMPACTION_PROMPT_PRESETS.find((preset) => preset.id === id);
}
