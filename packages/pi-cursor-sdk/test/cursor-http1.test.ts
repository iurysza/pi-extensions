import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CursorConfigureOptions } from "@cursor/sdk";
import type { CursorResolvedSetting } from "../src/cursor-config.js";
import {
	__testUtils,
	configureCursorSdkHttp1,
} from "../src/cursor-http1.js";

function setting(
	value: boolean,
	source: "environment" | "user" | "session" | "builtin",
): CursorResolvedSetting<boolean> {
	return {
		value,
		source,
		trustLevel: source === "environment" ? "environment" : source,
	};
}

function sdkWithConfigure(configure: (options: CursorConfigureOptions) => void) {
	return { Cursor: { configure } };
}

describe("Cursor SDK HTTP/1.1 configuration", () => {
	beforeEach(() => {
		__testUtils.reset();
	});

	it("matches the installed Cursor SDK configure and null-clear contract", () => {
		const sdkConfigTypes = readFileSync(
			join(process.cwd(), "node_modules/@cursor/sdk/dist/esm/sdk-config.d.ts"),
			"utf8",
		);
		expect(sdkConfigTypes).toContain("useHttp1ForAgent?: boolean | null");
		expect(sdkConfigTypes).toContain("Pass `null` to clear a previous default.");
		const sdkImplementation = readFileSync(
			join(process.cwd(), "node_modules/@cursor/sdk/dist/esm/index.js"),
			"utf8",
		);
		expect(sdkImplementation).toMatch(
			/void 0!==([A-Za-z_$][\w$]*)\.local&&"useHttp1ForAgent"in \1\.local&&\(\w+=\1\.local\.useHttp1ForAgent\?\?void 0\)/,
		);
		expect(sdkImplementation).toContain('e.d(r,{Il:()=>c,Mu:()=>m,it:()=>l,xP:()=>u})');
		const httpVersionSelection = sdkImplementation.indexOf('httpVersion:u?"1.1":"2"');
		expect(httpVersionSelection).toBeGreaterThan(-1);
		expect(
			sdkImplementation.slice(httpVersionSelection - 700, httpVersionSelection),
		).toMatch(/const e=\(0,[\w$]+\.it\)\(\),n=[\w$]+\(t\)\|\|\(e\?\?[\w$]+\(\)\)/);
		const http1Branch = sdkImplementation.slice(httpVersionSelection, httpVersionSelection + 400);
		expect(http1Branch).toContain("if(!u)return c;");
		expect(http1Branch).toContain("Bidi SSE transport error:");
		const cacheKeyStart = sdkImplementation.indexOf("workingDirectory:t.workingDirectory");
		const cacheKeyEnd = sdkImplementation.indexOf("customSubagents:t.customSubagents", cacheKeyStart);
		expect(cacheKeyStart).toBeGreaterThan(-1);
		expect(cacheKeyEnd).toBeGreaterThan(cacheKeyStart);
		expect(sdkImplementation.slice(cacheKeyStart, cacheKeyEnd)).not.toContain("useHttp1ForAgent");
		expect(sdkImplementation).toMatch(/r\.refs-=1,!\(r\.refs>0\|\|([\w$]+)\.get\(t\)!==r\)\)\{\1\.delete\(t\)/);
	});

	it.each([
		[true, "environment"],
		[false, "user"],
	] as const)("configures an explicit %s value from %s", (value, source) => {
		const configure = vi.fn<(options: CursorConfigureOptions) => void>();

		expect(configureCursorSdkHttp1(sdkWithConfigure(configure), setting(value, source))).toBe(value);
		expect(configure).toHaveBeenCalledWith({
			local: { useHttp1ForAgent: value },
		});
	});

	it("does not configure the SDK when the setting is unset", () => {
		const configure = vi.fn<(options: CursorConfigureOptions) => void>();

		expect(configureCursorSdkHttp1(sdkWithConfigure(configure), setting(false, "builtin"))).toBeUndefined();
		expect(configure).not.toHaveBeenCalled();
	});

	it("uses the documented null clear after an extension-owned explicit value", () => {
		const configure = vi.fn<(options: CursorConfigureOptions) => void>();
		const sdk = sdkWithConfigure(configure);

		configureCursorSdkHttp1(sdk, setting(true, "session"));
		expect(configureCursorSdkHttp1(sdk, setting(false, "builtin"))).toBeUndefined();
		expect(configure).toHaveBeenLastCalledWith({
			local: { useHttp1ForAgent: null },
		});
	});
});
