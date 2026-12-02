// Real ACP JSON-RPC response payloads captured live from `agy 1.5.21`
// (`agy acp --stdio`) on 2026-12-01.

import type { AcpInitializeResult, AcpSessionNewResult } from "../../src/models.js";

export const AGY_1_5_21_INITIALIZE_RESULT: AcpInitializeResult = {
	protocolVersion: 1,
	agentCapabilities: {
		promptCapabilities: {
			image: true,
			audio: false,
			embeddedContext: true,
		},
		_meta: {
			antigravity: {
				tier: true,
				systemPrompt: { append: true },
			},
		},
	},
	agentInfo: {
		name: "Antigravity ACP Server",
		version: "1.5.21",
	},
};

export const AGY_1_5_21_SESSION_NEW_RESULT: AcpSessionNewResult = {
	sessionId: "fa723906-3e5c-4962-94b7-15e2075b06a7",
	models: {
		availableModels: [
			{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
			{ modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
			{ modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
			{ modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
			{ modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
			{ modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
			{ modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
			{ modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
			{ modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
			{ modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
			{ modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
			{ modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
			{ modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
			{ modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
			{ modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
			{ modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
			{ modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
			{ modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
			{ modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
			{ modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
		],
		currentModelId: "gemini-4-neon-high",
	},
	configOptions: [
		{
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: "gemini-4-neon",
			options: [
				{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
				{ value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
				{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
				{ value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
				{ value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
				{ value: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
				{ value: "claude-opus-5-5", name: "Claude Opus 5.5" },
				{ value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
			],
		},
		{
			id: "thought_level",
			name: "Thinking Level",
			category: "thought_level",
			type: "select",
			currentValue: "high",
			options: [
				{ value: "low", name: "Low" },
				{ value: "medium", name: "Medium" },
				{ value: "high", name: "High" },
				{ value: "xhigh", name: "Extra" },
			],
		},
		{
			id: "mode",
			name: "Mode",
			category: "mode",
			type: "select",
			currentValue: "default",
			options: [
				{ value: "default", name: "Default" },
				{ value: "accept-edits", name: "Accept edits" },
				{ value: "auto", name: "Auto" },
				{ value: "plan", name: "Plan" },
			],
		},
	],
	_meta: {
		antigravity: {
			tier: {
				name: "Google AI Pro",
				id: "g1-pro-tier",
			},
		},
	},
};

export const AGY_1_5_21_SWITCH_TO_SONNET_CONFIG_OPTIONS = [
	{
		id: "model",
		name: "Model",
		category: "model",
		type: "select",
		currentValue: "claude-sonnet-5-5",
		options: AGY_1_5_21_SESSION_NEW_RESULT.configOptions![0]!.options,
	},
	{
		id: "thought_level",
		name: "Thinking Level",
		category: "thought_level",
		type: "select",
		currentValue: "high",
		options: [
			{ value: "low", name: "Low" },
			{ value: "medium", name: "Medium" },
			{ value: "high", name: "High" },
		],
	},
	AGY_1_5_21_SESSION_NEW_RESULT.configOptions![2]!,
];

export const AGY_1_5_21_SWITCH_TO_ORCHESTRATOR_CONFIG_OPTIONS = [
	{
		id: "model",
		name: "Model",
		category: "model",
		type: "select",
		currentValue: "gemini-pro-orchestrator-neon",
		options: AGY_1_5_21_SESSION_NEW_RESULT.configOptions![0]!.options,
	},
	AGY_1_5_21_SESSION_NEW_RESULT.configOptions![2]!,
];

export const AGY_1_5_21_AUTH_REQUIRED_ERROR = {
	jsonrpc: "2.0",
	error: {
		code: -32000,
		message: "Authentication required",
	},
	id: 2,
};
