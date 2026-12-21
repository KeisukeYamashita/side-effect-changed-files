import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "@actions/core";
import { afterEach, beforeEach, expect, it, jest } from "@jest/globals";

const setOutput = jest.fn();
const setFailed = jest.fn();
jest.unstable_mockModule("@actions/core", () => ({
	...core,
	setOutput,
	setFailed,
	startGroup: jest.fn(),
	endGroup: jest.fn(),
	info: jest.fn(),
	debug: jest.fn(),
}));
const { run } = await import("../src/main.ts");

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "mapping-"));
	jest.replaceProperty(process, "env", {
		INPUT_DIR_NAMES: "false",
		INPUT_ESCAPE_JSON: "false",
		INPUT_JSON: "false",
		INPUT_MATRIX: "true",
		INPUT_MERGE: "false",
	});
});
afterEach(async () => {
	jest.restoreAllMocks();
	await rm(dir, { recursive: true, force: true });
});

it("reports missing required inputs when the action starts", async () => {
	delete process.env.INPUT_DIR_NAMES;
	await import("../src/index.ts");
	expect(setFailed).toHaveBeenCalledWith(expect.stringContaining("dir_names"));
	expect(setOutput).not.toHaveBeenCalled();
});

it("reads multiline inputs and gives file rules precedence over inline rules", async () => {
	const file = join(dir, "mapping.yml");
	await writeFile(file, "src/map.ts: [never]\nsrc/util.ts: [src/**/*.ts]");
	Object.assign(process.env, {
		INPUT_MAPPING: "src/map.ts: [src/**/*.ts]",
		INPUT_MAPPING_FILE: file,
		INPUT_FILES: "src/index.ts docs/one.md\n docs/two.md",
		INPUT_BYPASS: "docs/**",
		RUNNER_DEBUG: "1",
	});
	await run();
	expect(setFailed).not.toHaveBeenCalled();
	expect(setOutput.mock.calls).toEqual([
		["files", '["docs/one.md","docs/two.md","src/util.ts"]'],
		["files_count", 3],
		["changed", true],
	]);
});

it.each(["0", "1"])(
	"uses Terraform rules when the file is missing (debug=%s)",
	async (debug) => {
		jest.spyOn(process, "cwd").mockReturnValue(dir);
		for (const stack of ["a", "b", "c"]) {
			await mkdir(join(dir, stack));
			await writeFile(
				join(dir, stack, "main.tf"),
				'module "vpc" { source = "org/vpc/aws" }',
			);
		}
		Object.assign(process.env, {
			INPUT_AUTO: "terraform",
			INPUT_MAPPING_FILE: join(dir, ".github", "side-effect.yml"),
			// A change to stack a triggers its peers. The inline rule for a must be overridden.
			INPUT_MAPPING:
				'"a/**/*.tf": ["a/**"]\n"b/**/*.tf": [never]\n"c/**/*.tf": [never]',
			INPUT_FILES: "a/main.tf",
			RUNNER_DEBUG: debug,
		});
		await run();
		expect(setFailed).not.toHaveBeenCalled();
		expect(setOutput.mock.calls).toEqual([
			["files", '["b/main.tf","c/main.tf"]'],
			["files_count", 2],
			["changed", true],
		]);
	},
);

it("does not swallow other mapping file errors in Terraform mode", async () => {
	jest.spyOn(process, "cwd").mockReturnValue(dir);
	await writeFile(join(dir, "config"), "not a directory");
	Object.assign(process.env, {
		INPUT_AUTO: "terraform",
		INPUT_MAPPING: "src/map.ts: [src/**/*.ts]",
		INPUT_MAPPING_FILE: join(dir, "config", "mapping.yml"),
	});
	await run();
	expect(setFailed).toHaveBeenCalledWith(expect.stringContaining("ENOTDIR"));
	expect(setOutput).not.toHaveBeenCalled();
});

it("runs with only generated rules and an empty mapping file", async () => {
	jest.spyOn(process, "cwd").mockReturnValue(dir);
	await mkdir(join(dir, "env"));
	await writeFile(
		join(dir, "env/main.tf"),
		'module "net" { source = "../net" }',
	);
	const file = join(dir, "mapping.yml");
	await writeFile(file, "");
	Object.assign(process.env, {
		INPUT_AUTO: "terraform",
		INPUT_MAPPING_FILE: file,
		INPUT_FILES: "net/main.tf",
	});
	await run();
	expect(setFailed).not.toHaveBeenCalled();
	expect(setOutput.mock.calls).toEqual([
		["files", '["env/main.tf"]'],
		["files_count", 1],
		["changed", true],
	]);
});

it("reports malformed YAML even when no files changed", async () => {
	process.env.INPUT_MAPPING = "src/main.ts: [";
	await run();
	expect(setFailed).toHaveBeenCalledWith(
		expect.stringContaining("src/main.ts: ["),
	);
	expect(setOutput).not.toHaveBeenCalled();
});

it("preserves shared YAML conditions with include enabled", async () => {
	Object.assign(process.env, {
		INPUT_FILES: "src/map.ts",
		INPUT_MAPPING: "src/map.ts: &ts [not/changed]\nsrc/util.ts: *ts",
		INPUT_INCLUDE: "true",
	});
	await run();
	expect(setOutput).toHaveBeenCalledWith(
		"files",
		'["src/map.ts","src/util.ts"]',
	);
});

it("applies multiline exclusions to bypassed, mapped and merged files", async () => {
	Object.assign(process.env, {
		INPUT_MAPPING: "src/map.ts: [src/**]\nsrc/util.ts: [src/**]",
		INPUT_FILES: "docs/skip.md src/main.ts src/skip.ts",
		INPUT_BYPASS: "docs/**",
		INPUT_MERGE: "true",
		INPUT_FILTERS: "!docs/**\n   \n!src/util.ts   !src/skip.ts",
		RUNNER_DEBUG: "1",
	});
	await run();
	expect(setFailed).not.toHaveBeenCalled();
	expect(setOutput.mock.calls).toEqual([
		["files", '["src/map.ts","src/main.ts"]'],
		["files_count", 2],
		["changed", true],
	]);
});

it.each([
	{ filters: "!src/**", expected: [] },
	{ filters: "**/*.ts\n!src/**\nsrc/map.ts", expected: ["src"] },
	{ filters: "   ", expected: ["src", "src/generators"] },
])(
	"filters files before computing directories for '$filters'",
	async ({ filters, expected }) => {
		Object.assign(process.env, {
			INPUT_MAPPING:
				"src/map.ts: [trigger]\nsrc/generators/terraform.ts: [trigger]",
			INPUT_FILES: "trigger",
			INPUT_DIR_NAMES: "true",
			INPUT_FILTERS: filters,
		});
		await run();
		expect(setFailed).not.toHaveBeenCalled();
		expect(setOutput.mock.calls).toEqual([
			["files", JSON.stringify(expected)],
			["files_count", expected.length],
			["changed", expected.length > 0],
		]);
	},
);

it.each([
	[{ INPUT_AUTO: "unknown" }, "Unsupported `auto`"],
	[{}, "No mapping resolved"],
	[{ INPUT_MAPPING_FILE: "missing-file.yml" }, "ENOENT"],
])("reports invalid action configuration %j", async (inputs, message) => {
	Object.assign(process.env, inputs);
	await run();
	expect(setFailed).toHaveBeenCalledWith(expect.stringContaining(message));
	expect(setOutput).not.toHaveBeenCalled();
});
