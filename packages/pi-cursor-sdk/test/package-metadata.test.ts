import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models";
import { describe, expect, it } from "vitest";
import { FALLBACK_MODEL_ITEMS } from "../src/cursor-fallback-models.generated.js";
import { readInstalledPackageVersion } from "./helpers/installed-package.js";

const require = createRequire(import.meta.url);
const packageJson = require("../package.json") as {
	version: string;
	dependencies: Record<string, string>;
	devDependencies: Record<string, string>;
	peerDependencies: Record<string, string>;
	bundledDependencies?: string[];
	overrides?: Record<string, string>;
};
const packageLock = require("../../../package-lock.json") as {
	version: string;
	packages: Record<string, { name?: string; version?: string; dependencies?: Record<string, string>; bundleDependencies?: boolean | string[] }>;
};

const PI_PACKAGES = [
	"@earendil-works/pi-ai",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
] as const;

const PI_PACKAGE_VERSIONS: Record<(typeof PI_PACKAGES)[number], string> = {
	"@earendil-works/pi-ai": "1.11.0",
	"@earendil-works/pi-coding-agent": "1.11.0",
	"@earendil-works/pi-tui": "1.11.0",
};

const BUNDLED_MCP_HONO_CLOSURE = ["@hono/node-server", "@modelcontextprotocol/sdk"] as const;

function lockPackageVersion(packageName: string): string | undefined {
	// npm ci ignores stale inBundle workspace entries. Only prefer a nested lock
	// entry when that package is installed locally, rather than resolving at the root.
	const localVersion = existsSync(join(process.cwd(), "node_modules", packageName, "package.json"))
		? packageLock.packages[`packages/pi-cursor-sdk/node_modules/${packageName}`]?.version
		: undefined;
	return localVersion ?? packageLock.packages[`node_modules/${packageName}`]?.version;
}

function isPathWithin(root: string, target: string): boolean {
	const pathFromRoot = relative(root, target);
	return pathFromRoot === "" || (pathFromRoot !== ".." && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot));
}

function packageIdentitiesFromTarListing(listing: string): Set<string> {
	const identities = new Set<string>();
	for (const line of listing.split(/\r?\n/)) {
		const match = line.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json$/);
		if (match?.[1]) identities.add(match[1]);
	}
	return identities;
}

function npmPack(args: string[], cwd: string): string {
	const npmCli = process.env.npm_execpath;
	return npmCli
		? execFileSync(process.execPath, [npmCli, ...args], {
				cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			})
		: execFileSync("npm", args, {
				cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
				shell: process.platform === "win32",
			});
}

describe("package metadata cutover baselines", () => {
	it("keeps package, lockfile, and changelog release versions aligned", () => {
		const changelogVersion = readFileSync(join(process.cwd(), "CHANGELOG.md"), "utf8").match(/^## (\S+) /m)?.[1];

		const workspaceLockEntry = packageLock.packages["packages/pi-cursor-sdk"];
		expect(workspaceLockEntry?.name).toBe("@iurysza/pi-cursor-sdk");
		expect(workspaceLockEntry?.version).toBe(packageJson.version);
		expect(changelogVersion).toBe(packageJson.version);
	});

	it("pins Cursor SDK exactly", () => {
		expect(packageJson.dependencies["@cursor/sdk"]).toBe("1.7.0");
		expect(lockPackageVersion("@cursor/sdk")).toBe("1.7.0");
		expect(readInstalledPackageVersion("@cursor/sdk")).toBe("1.7.0");
	});

	it("ships an exact MCP/Hono bundledDependencies closure for published installs", () => {
		expect(packageJson.dependencies["@modelcontextprotocol/sdk"]).toBe("1.32.3");
		expect(lockPackageVersion("@modelcontextprotocol/sdk")).toBe("1.32.3");
		expect(packageJson.dependencies["@hono/node-server"]).toBe("2.2.0");
		expect(lockPackageVersion("@hono/node-server")).toBe("2.2.0");
		expect(readInstalledPackageVersion("@hono/node-server")).toBe("2.2.0");
		expect(packageJson.bundledDependencies).toEqual([...BUNDLED_MCP_HONO_CLOSURE]);
	});

	it("keeps local agent ID policy aligned with the installed public string contract", () => {
		const sdkOptions = readFileSync(join(process.cwd(), "node_modules/@cursor/sdk/dist/esm/options.d.ts"), "utf8");

		expect(sdkOptions).toMatch(/export interface AgentOptions[\s\S]*?\bagentId\?: string;/);
	});

	it("pins the Node ConnectRPC transport required by Cursor SDK's Node seam", () => {
		const sdkTransportDts = readFileSync(
			join(process.cwd(), "node_modules/@cursor/sdk/dist/esm/transport.d.ts"),
			"utf8",
		);

		expect(sdkTransportDts).toContain("Node");
		expect(sdkTransportDts).toContain("`@connectrpc/connect-node`");
		// Since 1.5.2 the SDK bundles Connect itself. The published package no longer depends on the siblings.
		const sdkDependencies = packageLock.packages["node_modules/@cursor/sdk"]?.dependencies;
		expect(sdkDependencies?.["@connectrpc/connect"]).toBeUndefined();
		expect(sdkDependencies?.["@connectrpc/connect-web"]).toBeUndefined();
		expect(sdkDependencies?.["@connectrpc/connect-node"]).toBeUndefined();
		expect(packageJson.dependencies["@connectrpc/connect-node"]).toBeUndefined();
		expect(lockPackageVersion("@connectrpc/connect")).toBeUndefined();
		expect(lockPackageVersion("@connectrpc/connect-web")).toBeUndefined();
		expect(lockPackageVersion("@connectrpc/connect-node")).toBeUndefined();
	});

	it("keeps installed ConnectRPC transport siblings aligned", () => {
		expect(lockPackageVersion("@connectrpc/connect")).toBeUndefined();
		expect(lockPackageVersion("@connectrpc/connect-web")).toBeUndefined();
		expect(lockPackageVersion("@connectrpc/connect-node")).toBeUndefined();
	});

	it("leaves the Cursor SDK transport dependency tree to npm resolution", () => {
		expect(packageJson.dependencies.undici).toBeUndefined();
		expect(packageJson.bundledDependencies).toEqual([...BUNDLED_MCP_HONO_CLOSURE]);
		expect(packageJson.bundledDependencies).not.toContain("undici");
		expect(packageJson.bundledDependencies).not.toContain("@cursor/sdk");
		expect(packageJson.overrides).toBeUndefined();
		expect(packageLock.packages["node_modules/@connectrpc/connect-node"]).toBeUndefined();
		expect(packageLock.packages["node_modules/@connectrpc/connect-node/node_modules/undici"]).toBeUndefined();
	});

	it("removes the obsolete sqlite override", () => {
		expect(packageJson.overrides).toBeUndefined();
	});

	// npm only bundles dependencies installed under the package's own node_modules. In this monorepo the root
	// lockfile hoists @modelcontextprotocol/sdk, so the tarball cannot carry the closure; the standalone upstream
	// layout can. Root `check:packs` still validates the publishable manifest.
	const bundledClosureInstalledLocally = BUNDLED_MCP_HONO_CLOSURE.every((name) =>
		existsSync(join(process.cwd(), "node_modules", name)),
	);
	it.skipIf(!bundledClosureInstalledLocally)("packs an isolated MCP/Hono closure that beats a hostile host @hono/node-server", () => {
		const tempRoot = mkdtempSync(join(tmpdir(), "pi-cursor-sdk-hono-bundle-"));
		try {
			const packOutput = npmPack(["pack", "--ignore-scripts", "--pack-destination", tempRoot], process.cwd());
			const tarballName = packOutput.trim().split(/\r?\n/).at(-1)?.trim();
			expect(tarballName).toMatch(/^iurysza-pi-cursor-sdk-.*\.tgz$/);

			const listing = execFileSync("tar", ["-tzf", tarballName!], { cwd: tempRoot, encoding: "utf8" });
			expect(listing).toContain("package/package.json");
			const packedIdentities = packageIdentitiesFromTarListing(listing);
			expect(packedIdentities.has("@modelcontextprotocol/sdk")).toBe(true);
			expect(packedIdentities.has("@hono/node-server")).toBe(true);
			expect(packedIdentities.has("@cursor/sdk")).toBe(false);
			expect(packedIdentities.has("undici")).toBe(false);

			const extractDirName = "extract";
			const extractDir = join(tempRoot, extractDirName);
			mkdirSync(extractDir);
			execFileSync("tar", ["-xzf", tarballName!, "-C", extractDirName], { cwd: tempRoot });

			const packedPackageJson = JSON.parse(readFileSync(join(extractDir, "package", "package.json"), "utf8")) as {
				bundledDependencies?: string[];
				dependencies?: Record<string, string>;
			};
			expect(packedPackageJson.bundledDependencies).toEqual([...BUNDLED_MCP_HONO_CLOSURE]);
			expect(packedPackageJson.dependencies?.["@modelcontextprotocol/sdk"]).toBe("1.32.3");
			expect(packedPackageJson.dependencies?.["@hono/node-server"]).toBe("2.2.0");

			const hostRoot = join(tempRoot, "host");
			const hostNodeModules = join(hostRoot, "node_modules");
			const packageDir = join(hostNodeModules, "pi-cursor-sdk");
			mkdirSync(packageDir, { recursive: true });
			cpSync(join(extractDir, "package"), packageDir, { recursive: true });

			const hostileDir = join(hostNodeModules, "@hono", "node-server");
			mkdirSync(hostileDir, { recursive: true });
			writeFileSync(
				join(hostileDir, "package.json"),
				`${JSON.stringify({ name: "@hono/node-server", version: "1.19.14", main: "index.js" }, null, 2)}\n`,
			);
			writeFileSync(join(hostileDir, "index.js"), "module.exports = { hostile: true };\n");

			const mcpPackageJsonPath = join(packageDir, "node_modules", "@modelcontextprotocol", "sdk", "package.json");
			const bundledMcpPackageJson = JSON.parse(readFileSync(mcpPackageJsonPath, "utf8")) as { version: string };
			expect(bundledMcpPackageJson.version).toBe("1.32.3");
			const mcpRequire = createRequire(mcpPackageJsonPath);
			const resolvedHonoEntry = realpathSync(mcpRequire.resolve("@hono/node-server"));
			const bundledHonoRoot = realpathSync(join(packageDir, "node_modules", "@hono", "node-server"));
			const hostileHonoRoot = realpathSync(join(hostNodeModules, "@hono", "node-server"));
			expect(isPathWithin(bundledHonoRoot, resolvedHonoEntry)).toBe(true);
			expect(isPathWithin(hostileHonoRoot, resolvedHonoEntry)).toBe(false);
			const resolvedVersion = (
				JSON.parse(readFileSync(join(bundledHonoRoot, "package.json"), "utf8")) as { version: string }
			).version;
			expect(resolvedVersion).toBe("2.2.0");
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	}, 60_000);

	it("pins pi validation baselines", () => {
		for (const packageName of PI_PACKAGES) {
			expect(packageJson.devDependencies[packageName]).toBe(PI_PACKAGE_VERSIONS[packageName]);
			expect(lockPackageVersion(packageName)).toBe(PI_PACKAGE_VERSIONS[packageName]);
		}
	});

	it("locks one aligned copy of each Pi package", () => {
		for (const packageName of [
			...PI_PACKAGES,
			"@earendil-works/pi-agent-core",
			"@earendil-works/pi-schema",
			"@earendil-works/pi-telemetry",
		]) {
			const entries = Object.entries(packageLock.packages)
				.filter(([path]) => path.endsWith(`node_modules/${packageName}`))
				.map(([path, metadata]) => [path, metadata.version]);
			expect(entries).toEqual([[`node_modules/${packageName}`, "1.11.0"]]);
		}
	});

	it("pins the TypeBox devDependency to the installed baseline", () => {
		expect(packageJson.devDependencies.typebox).toBe("^1.4.12");
		expect(lockPackageVersion("typebox")).toBe("1.4.13");
	});

	it("tracks installed GPT-5.6 Codex metadata", () => {
		for (const modelId of ["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra"] as const) {
			expect(OPENAI_CODEX_MODELS[modelId]).toMatchObject({
				contextWindow: 272000,
				maxTokens: 128000,
				thinkingLevelMap: { xhigh: "xhigh", max: "max", minimal: "low" },
			});
		}
	});

	it("keeps Grok UX examples aligned with the generated Cursor catalog", () => {
		const spec = readFileSync(join(process.cwd(), "docs/cursor-model-ux-spec.md"), "utf8");
		const grok = FALLBACK_MODEL_ITEMS.find((item) => item.id === "grok-4.5");

		expect(grok?.parameters?.map((parameter) => parameter.id)).toEqual(["effort", "fast"]);
		expect(FALLBACK_MODEL_ITEMS.some((item) => item.id === "grok-4.3")).toBe(false);
		expect(spec).toContain("### `grok-4.5`");
		expect(spec).not.toContain("grok-4.3");
	});

	it("keeps @earendil-works peer dependency ranges unpinned per pi package guidance", () => {
		for (const packageName of PI_PACKAGES) {
			expect(packageJson.peerDependencies[packageName]).toBe("*");
		}
	});
});
