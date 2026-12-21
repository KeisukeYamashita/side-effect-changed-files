import * as path from "node:path";
import * as core from "@actions/core";
import fg from "fast-glob";
import micromatch from "micromatch";
import { makeTargetMatcher } from "./matcher.ts";
import type { Kind } from "./util.ts";
import * as util from "./util.ts";

export type MapArgs = {
	/**
	 * Bypass the check and outputs for the matching files.
	 */
	bypass?: string[];

	/**
	 * Output unique changed directories instead of filenames.
	 */
	dirNames?: boolean;

	/**
	 * Maximum depth of directory paths when using dirNames.
	 * A value of 1 will include only the top-level directory.
	 */
	dirNamesMaxDepth?: number;

	/**
	 * Escape JSON special characters.
	 */
	escape_json?: boolean;

	/**
	 * Filter glob patterns.
	 */
	filters?: string[];

	/** Backwards-compatible name for direct map() callers. */
	filter?: string[];

	/**
	 * Include the target glob pattern to match the inputs.
	 */
	include?: boolean;

	/**
	 * Merge the output of the mapping with the existing inputs.
	 *
	 * @default true
	 */
	merge?: boolean;

	/**
	 * Output in JSON format.
	 *
	 * @default false
	 */
	json?: boolean;
};

// A mapping only needs to know whether at least one changed file matched.
// Negation and re-inclusion depend on pattern order, so leave them to micromatch.
function makeRuleMatcher(targets: string[], debug: boolean, include = false) {
	const matches = makeTargetMatcher(targets);
	const ordered = new Map<string, boolean>();
	return (patterns: string[]) => {
		if (
			debug ||
			!Array.isArray(patterns) ||
			patterns.some((p) => typeof p !== "string")
		) {
			const files = micromatch(targets, patterns);
			if (debug) core.debug(`Micromatch-ed: ${JSON.stringify(files)}`);
			return files.length > 0;
		}
		if (patterns.some((p) => p.includes("!"))) {
			// With include each list ends in a unique key and cannot be reused.
			if (include) return micromatch(targets, patterns).length > 0;
			const key = JSON.stringify(patterns);
			let found = ordered.get(key);
			if (found === undefined) {
				found = micromatch(targets, patterns).length > 0;
				ordered.set(key, found);
			}
			return found;
		}

		// Still compile later patterns so invalid globs fail even after a hit.
		let hit = false;
		for (const pattern of patterns) {
			if (matches(pattern)) hit = true;
		}
		return hit;
	};
}

/**
 * Map processes the mapping and the input and output of the data.
 */
export async function map(
	kind: Kind,
	targets: string[] = [],
	mapping: Record<string, string[]> = {},
	args?: MapArgs,
): Promise<string[]> {
	let results: string[] = [];

	const debug = core.isDebug();
	const matches = makeRuleMatcher(targets, debug, args?.include);
	core.startGroup(`Mapping files for ${kind}...`);
	if (debug) core.debug(`Arguments: ${JSON.stringify(args)}`);

	if (args?.bypass?.length) {
		results = micromatch(targets, args.bypass);
		if (debug)
			core.debug(
				`Bypassed ${JSON.stringify(results)} with ${JSON.stringify(args.bypass)}`,
			);
	}

	const keys: string[] = [];
	// Preserve shared lists from YAML aliases without modifying the caller's rules.
	const rules = args?.include ? structuredClone(mapping) : mapping;
	for (const [key, globs] of Object.entries(rules)) {
		if (debug) core.debug(`For ${key} with condition ${JSON.stringify(globs)}`);
		if (args?.include) globs.push(key);
		if (matches(globs)) keys.push(key);
	}

	// Glob each key separately. Combining patterns would deduplicate overlaps.
	for await (const files of util.inBatches(keys, 8, (key) => fg.glob(key))) {
		core.info(`Found ${JSON.stringify(files)}`);
		for (const file of files) results.push(file);
	}

	if (args?.merge) {
		for (const file of targets) results.push(file);
	}

	const filters = args?.filters ?? args?.filter;
	if (filters?.length) {
		if (debug)
			core.debug(
				`Filtering results ${JSON.stringify(results)} with filter ${JSON.stringify(filters)}`,
			);
		results = micromatch(results, filters);
		if (debug) core.debug(`Filtered: ${JSON.stringify(results)}`);
	}

	if (args?.dirNames) {
		const depth = args.dirNamesMaxDepth;
		const dirs = new Set<string>();
		for (const file of results) {
			const dir = path.dirname(file);
			dirs.add(
				depth && depth > 0
					? dir.split(path.sep).slice(0, depth).join(path.sep)
					: dir,
			);
		}
		results = [...dirs];
	}

	core.info(`Result: ${JSON.stringify(results)}`);

	util.setOutput(kind, results, {
		count: true, // Note: As for now, always count the results
		json: args?.json,
		escape_json: args?.escape_json,
	});

	core.endGroup();

	return results;
}
