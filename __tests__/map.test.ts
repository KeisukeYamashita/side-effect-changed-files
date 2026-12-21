import { afterEach, describe, expect, it, jest } from "@jest/globals";
import fg from "fast-glob";
import micromatch from "micromatch";

const setOutput = jest.fn();
const debug = jest.fn();
const isDebug = jest.fn(() => false);
jest.unstable_mockModule("@actions/core", () => ({
	startGroup: jest.fn(),
	endGroup: jest.fn(),
	info: jest.fn(),
	debug,
	isDebug,
	setOutput,
}));
const { map } = await import("../src/map.ts");

afterEach(() => {
	jest.restoreAllMocks();
	isDebug.mockReturnValue(false);
});

describe("mapping", () => {
	it("bounds concurrent globs and preserves rule order across batches", async () => {
		const keys = Array.from({ length: 17 }, (_, i) => `out/${i}.ts`);
		const rules = Object.fromEntries(keys.map((key) => [key, ["src/**"]]));
		const completed: string[] = [];
		let active = 0;
		let peak = 0;
		jest.spyOn(fg, "glob").mockImplementation(async (key) => {
			active++;
			peak = Math.max(peak, active);
			// Let the other globs finish before the first without relying on timers.
			await Promise.resolve();
			if (key === keys[0]) await Promise.resolve();
			active--;
			completed.push(String(key));
			return [String(key)];
		});

		const files = await map("files", ["src/main.ts"], rules);
		expect(peak).toBeGreaterThan(1);
		expect(peak).toBeLessThanOrEqual(8);
		expect(completed[0]).not.toBe(keys[0]);
		expect(files).toEqual(keys);
	});

	it("does not publish partial outputs when a glob fails", async () => {
		const error = new Error("glob failed");
		jest
			.spyOn(fg, "glob")
			.mockResolvedValueOnce(["a.ts"])
			.mockRejectedValueOnce(error);
		await expect(
			map("files", ["src/main.ts"], { "a.ts": ["src/**"], "b.ts": ["src/**"] }),
		).rejects.toBe(error);
		expect(setOutput).not.toHaveBeenCalled();
	});

	it("reuses both matching and non-matching globs within one run", async () => {
		const compile = jest.spyOn(micromatch, "matcher");
		const files = await map("files", ["src/main.ts"], {
			"src/map.ts": ["docs/**", "src/**"],
			"src/util.ts": ["docs/**", "src/**"],
			"src/index.ts": ["docs/**"],
		});
		expect(files).toEqual(["src/map.ts", "src/util.ts"]);
		expect(compile.mock.calls.map(([pattern]) => pattern).sort()).toEqual([
			"docs/**",
			"src/**",
		]);
	});

	it("matches large unsorted change sets without reordering or losing paths", async () => {
		const files = [
			"src/main.ts",
			...Array.from({ length: 100 }, (_, i) => `packages/p${99 - i}/a.ts`),
			"packages/ui",
			"packages/ui/.hidden/a.ts",
			"packages/uix/main.ts",
			"packages/lib-2/sub/main.ts",
			"src/main.ts",
		];
		const original = files.slice();
		const patterns = [
			"a/**",
			"b/**",
			"c/**",
			"d/**",
			"packages/ui/**", // The directory itself is a match.
			"packages/ui/**/*.ts", // Neither .hidden nor uix is a match.
			"packages/p1/**/*.ts",
			"packages/p100/**",
			"packages/lib-2/sub/*.ts",
			"packages/lib-2/**/*.ts",
			"packages/p?/*.ts",
			"packages/{ui,lib-2}/**",
			"missing/file|src/main.ts",
			"./src/**",
			"**/main.ts",
			"zzz/**",
		];
		const entries = patterns.map<[string, string[]]>((p, i) => [
			`out/${i}`,
			[p],
		]);
		const expected = entries
			.filter(([, [pattern]]) => micromatch(files, pattern).length > 0)
			.map(([key]) => key);
		jest.spyOn(fg, "glob").mockImplementation(async (key) => [String(key)]);
		const rules = Object.fromEntries(entries);
		expect(await map("files", files, rules, { merge: true })).toEqual([
			...expected,
			...original,
		]);
		expect(files).toEqual(original);
	});

	it("checks every candidate when all changes share one directory", async () => {
		const dir = "packages/frontend/src";
		const files = Array.from({ length: 100 }, (_, i) => `${dir}/${i}.js`);
		files.push(`${dir}/main.ts`);
		const misses = Array.from(
			{ length: 5 },
			(_, i) => `${dir}/**/*.test-${i}.ts`,
		);
		const rules = {
			"src/util.ts": misses,
			"src/map.ts": [`${dir}/**/*.ts`],
		};
		expect(await map("files", files, rules)).toEqual(["src/map.ts"]);
	});

	it("keeps repeated exclusions and re-inclusions ordered and scoped to one call", async () => {
		const exclude = ["src/**", "src/main.ts", "!src/**"];
		const include = ["src/**", "!src/**", "src/main.ts"];
		const rules = {
			"src/index.ts": exclude,
			"src/map.ts": include,
			"src/main.ts": [...exclude],
			"src/util.ts": [...include],
		};
		expect(await map("files", ["src/main.ts"], rules)).toEqual([
			"src/map.ts",
			"src/util.ts",
		]);
		expect(await map("files", ["src/other.ts"], rules)).toEqual([]);
	});

	it("rechecks shared exclusion lists after include appends another key", async () => {
		const shared = ["src/**", "!src/**"];
		const rules = { "src/map.ts": shared, "src/main.ts": shared };
		expect(
			await map("files", ["src/main.ts"], rules, { include: true }),
		).toEqual(["src/main.ts"]);
		expect(shared).toEqual(["src/**", "!src/**"]);
	});

	it("preserves rule order, overlapping matches, bypass and merged duplicates", async () => {
		const files = ["docs/a.md", "src/main.ts", "src/main.ts"];
		const result = await map(
			"files",
			files,
			{
				"src/util.ts": ["src/**/*.ts"],
				"src/map.ts": ["src/**/*.ts"],
				"src/m[ae]p.ts": ["**/*.ts"],
			},
			{ bypass: ["docs/**"], merge: true, json: true },
		);
		expect(result).toEqual([
			"docs/a.md",
			"src/util.ts",
			"src/map.ts",
			"src/map.ts",
			...files,
		]);
		expect(setOutput.mock.calls).toEqual([
			["files", JSON.stringify(result)],
			["files_count", 7],
			["changed", true],
		]);
	});

	it("reports empty results and resets matches on every call", async () => {
		const rules = { "src/map.ts": ["src/**/*.ts"] };
		expect(await map("files", ["src/main.ts"], rules)).toEqual(["src/map.ts"]);
		setOutput.mockClear();
		expect(await map("files", [], rules)).toEqual([]);
		expect(setOutput.mock.calls).toEqual([
			["files", ""],
			["files_count", 0],
			["changed", false],
		]);
	});

	it.each([
		["**/*.ts", "!src/map.ts", "src/map.ts"],
		["src/map.ts", "!**/*.ts"],
		["!**/*.md", "!**/*.js"],
		["!(docs)/*.ts", "docs/*.js"],
		["src/{main,map}.[jt]s", "*.md"],
		["**/.*/**", "**/*.tf"],
		["./**/*", "!./src/**/*.ts"],
		["*.md", "src/@(map|main).ts"],
		[],
	])("uses micromatch semantics for %j", async (...patterns: string[]) => {
		for (const files of [
			[],
			["src/map.ts"],
			["docs/a.md", "src/map.ts", ".d/a.tf", "src/main.ts"],
		]) {
			const want = micromatch(files, patterns).length ? ["src/util.ts"] : [];
			expect(await map("files", files, { "src/util.ts": patterns })).toEqual(
				want,
			);
		}
	});

	it("matches included keys after exclusions", async () => {
		expect(
			await map(
				"files",
				["src/map.ts"],
				{ "src/map.ts": ["!src/**"] },
				{ include: true },
			),
		).toEqual(["src/map.ts"]);
	});

	it("filters before normalizing directory paths and keeps first occurrence order", async () => {
		const files = ["b/b/c.tf", "a/a/b.tf", "b/a/a.tf", "file.tf", "c/a.md"];
		expect(
			await map(
				"files",
				files,
				{},
				{
					merge: true,
					filter: ["**/*.tf"],
					dirNames: true,
					dirNamesMaxDepth: 1,
				},
			),
		).toEqual(["b", "a", "."]);
		expect(
			await map(
				"files",
				files,
				{},
				{ merge: true, dirNames: true, dirNamesMaxDepth: 0 },
			),
		).toEqual(["b/b", "a/a", "b/a", ".", "c"]);
	});
	it("supports escaped JSON and unmodified comma-separated output", async () => {
		const files = ["a!", "b$"];
		await map(
			"files",
			files,
			{},
			{ merge: true, json: true, escape_json: true },
		);
		expect(setOutput).toHaveBeenCalledWith(
			"files",
			String.raw`[\"a\!\",\"b\$\"]`,
		);
		await map("files", files, {}, { merge: true });
		expect(setOutput).toHaveBeenCalledWith("files", "a!,b$");
	});
	it("records all matches when debugging", async () => {
		isDebug.mockReturnValue(true);
		await map("files", ["a.ts", "b.ts"], { "src/map.ts": ["*.ts"] });
		expect(debug).toHaveBeenCalledWith('Micromatch-ed: ["a.ts","b.ts"]');
	});
});

it("reports invalid patterns even after an earlier match", async () => {
	await expect(
		map("files", ["src/map.ts"], { "src/map.ts": ["src/**/*.ts", ""] }),
	).rejects.toThrow("non-empty string");
});

it("does not retain included keys when reused across calls", async () => {
	const rules = { "src/map.ts": ["docs/*"] };
	expect(await map("files", ["src/map.ts"], rules, { include: true })).toEqual([
		"src/map.ts",
	]);
	expect(await map("files", ["src/map.ts"], rules)).toEqual([]);
	expect(rules).toEqual({ "src/map.ts": ["docs/*"] });
});
