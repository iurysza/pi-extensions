import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Bare-name suffix candidates per platform. Windows pins the probe to
 *  agy.exe: that is the only artifact Google ships there, and .bat/.cmd
 *  cannot spawn anyway (shell:false + EINVAL since CVE-2024-27980). */
function executableSuffixes(platform: NodeJS.Platform): string[] {
	return platform === "win32" ? [".EXE"] : [""];
}

/** True when the `agy` CLI binary can be found. A binRef carrying a path
 *  separator must exist as a file - backslashes count as separators on
 *  win32, where path.join would mangle a bare "C:\..." AGY_BIN into a PATH
 *  segment. Otherwise the bare name is searched on PATH, appending the
 *  Windows candidate (agy.exe only: Google ships nothing else there, and
 *  an extensionless or .cmd file cannot be spawned anyway). A bare
 *  AGY_BIN that already ends in .exe probes the raw name too. Only a
 *  regular file counts; races fail closed. */
export function isAgyInstalled(
	binRef: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (binRef.includes("/") || (platform === "win32" && binRef.includes("\\"))) {
		try {
			return fs.statSync(binRef).isFile();
		} catch {
			return false;
		}
	}
	let suffixes = executableSuffixes(platform);
	// A bare AGY_BIN=agy.exe already carries the extension; name+suffix
	// would stat agy.exe.EXE and miss the real file (issue #11 class).
	if (platform === "win32" && path.extname(binRef).toLowerCase() === ".exe") {
		suffixes = ["", ...suffixes];
	}
	return (env.PATH ?? "")
		.split(path.delimiter)
		.filter(Boolean)
		.some((dir) =>
			suffixes.some((suffix) => {
				try {
					return fs.statSync(path.join(dir, binRef) + suffix).isFile();
				} catch {
					return false;
				}
			}),
		);
}

/** Toast copy for the missing-CLI warning. Fires every pi start while the
 *  binary is absent. */
export function agyMissingMessage(): string {
	return "The `agy` CLI is not installed. Install it from https://antigravity.google/product/antigravity-cli and log in on it to use Antigravity models.";
}

export interface AgyInstallCommand {
	command: string;
	args: string[];
}

export function agyInstallCommand(platform: NodeJS.Platform = process.platform): AgyInstallCommand {
	if (platform === "win32") {
		return {
			command: "powershell.exe",
			args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://antigravity.google/cli/install.ps1 | iex"],
		};
	}
	// curl|bash under pipefail turned install.sh's early "already installed"
	// exit into curl write error 23, reported as a failed install (issue #19).
	// Download to a file first so a consumer early-exit cannot fake one.
	return {
		command: "bash",
		args: ["-c", "t=$(mktemp) && trap 'rm -f \"$t\"' EXIT && curl -fsSL https://antigravity.google/cli/install.sh -o \"$t\" && bash \"$t\""],
	};
}

export function agyAuthenticationMessage(): string {
	return "Run `agy` in your terminal and complete the Google sign-in. Restart pi afterwards.";
}

type InstallRunner = (command: AgyInstallCommand, timeoutMs: number) => Promise<{ code: number | null; output: string }>;

const defaultRunner: InstallRunner = ({ command, args }, timeoutMs) =>
	new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			stdio: ["ignore", "pipe", "pipe"],
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		let output = "";
		let settled = false;
		const append = (chunk: Buffer) => {
			output = (output + chunk.toString("utf8")).slice(-64_000);
		};
		const fail = (err: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(watchdog);
			reject(err);
		};
		child.stdout?.on("data", append);
		child.stderr?.on("data", append);
		child.on("error", fail);
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(watchdog);
			resolve({ code, output: output.trim() });
		});
		const watchdog = setTimeout(() => {
			try {
				if (child.pid && process.platform === "win32") {
					const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
					killer.on("error", () => {});
					killer.unref();
				} else if (child.pid) process.kill(-child.pid, "SIGKILL");
				else child.kill("SIGKILL");
			} catch {
				// The process may have exited between the deadline and kill.
			}
			fail(new Error("Antigravity CLI installer exceeded 10 minutes"));
		}, timeoutMs);
	});

export async function installAgyCli(opts: {
	platform?: NodeJS.Platform;
	run?: InstallRunner;
	verify?: () => boolean | Promise<boolean>;
	timeoutMs?: number;
} = {}): Promise<{ ok: true; output: string } | { ok: false; error: string }> {
	try {
		const result = await (opts.run ?? defaultRunner)(agyInstallCommand(opts.platform), opts.timeoutMs ?? 10 * 60_000);
		if (result.code !== 0) return { ok: false, error: result.output || `installer exited with code ${result.code ?? "unknown"}` };
		const verify = opts.verify ?? (() => isAgyInstalled(process.env.AGY_BIN || "agy"));
		if (!(await verify())) {
			// The installer output often names where agy already lives (the
			// already-installed notice); the tail turns the guidance actionable.
			const tail = result.output.split("\n").slice(-3).join("\n");
			return { ok: false, error: `installer finished, but agy is not available in this pi process; set AGY_BIN to the binary path or add its directory to PATH, then restart pi${tail ? `\n${tail}` : ""}` };
		}
		return { ok: true, output: result.output };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}
