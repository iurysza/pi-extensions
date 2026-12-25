/**
 * Small JSON object files owned by one extension, such as pi-handoff.json in Pi's agent folder.
 * `agents2 apply` regenerates settings.json, so choices made in the UI live in files like these.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type JsonObject = Record<string, unknown>;

export function isJsonObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The stored object, or {} when the file is missing or unusable. Only an unusable file is reported. */
export function readJsonObject(path: string, warn: (message: string) => void = () => {}): JsonObject {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (isJsonObject(parsed)) return parsed;
		warn(`${path} must hold a JSON object; ignoring it.`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") warn(`Could not read ${path}; ignoring it.`);
	}
	return {};
}

/** Write beside the target, then rename, so a reader never sees half a file. */
export function writeJsonObject(path: string, value: JsonObject): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
		renameSync(temp, path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

export function removeJsonFile(path: string): void {
	rmSync(path, { force: true });
}
