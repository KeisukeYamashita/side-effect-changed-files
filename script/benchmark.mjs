// Usage: node script/benchmark.mjs [path/to/other/dist/index.js ...]
// Each run starts the packaged action in a fresh Node process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const bundles = process.argv.slice(2).map((file) => resolve(file));
if (!bundles.length) bundles.push(resolve("dist/index.js"));
const root = mkdtempSync(join(tmpdir(), "side-effect-bench-"));
const output = join(root, "output");
const repetitions = 11;

function measure(name, inputs, expectedFiles) {
	const times = bundles.map(() => []);
	for (let run = 0; run <= repetitions; run++) {
		// Rotate the starting bundle. Discard the first round to warm filesystem caches.
		for (let i = 0; i < bundles.length; i++) {
			const index = (i + run) % bundles.length;
			writeFileSync(output, "");
			const start = performance.now();
			const child = spawnSync(process.execPath, [bundles[index]], {
				cwd: root,
				env: {
					INPUT_DIR_NAMES: "false",
					INPUT_ESCAPE_JSON: "false",
					INPUT_JSON: "true",
					INPUT_MERGE: "false",
					GITHUB_OUTPUT: output,
					...inputs,
				},
				stdio: ["ignore", "ignore", "pipe"],
			});
			const elapsed = performance.now() - start;
			if (child.error) throw child.error;
			assert.equal(child.status, 0, child.stderr.toString());
			const values = readFileSync(output, "utf8").trim().split(/\r?\n/);
			// Ignore random heredoc delimiters, compare all three output values.
			const result = JSON.parse(values[1]);
			// Directory traversal order varies between runs in fast-glob.
			if (inputs.INPUT_AUTO) result.sort();
			assert.deepEqual(result, expectedFiles);
			assert.equal(values[4], String(expectedFiles.length));
			assert.equal(values[7], String(expectedFiles.length > 0));
			if (run > 0) times[index].push(elapsed);
		}
	}
	for (const [index, samples] of times.entries()) {
		samples.sort((a, b) => a - b);
		const percentile = (q) =>
			samples[Math.ceil(samples.length * q) - 1].toFixed(1);
		console.log(
			name,
			bundles[index],
			"median",
			percentile(0.5),
			"ms, p90",
			percentile(0.9),
			"ms",
		);
	}
}

try {
	writeFileSync(join(root, "out.txt"), "");
	measure(
		"small",
		{ INPUT_MAPPING: "out.txt: [src/**/*.ts]", INPUT_FILES: "src/main.ts" },
		["out.txt"],
	);
	const changes = Array.from({ length: 1000 }, (_, i) => `src/${i}.ts`).join(
		" ",
	);
	for (const shared of [true, false]) {
		const rules = Array.from(
			{ length: 400 },
			(_, i) => `out${i}.txt: [lib/${shared ? "common" : i}/**/*.ts]`,
		);
		writeFileSync(
			join(root, "rules.yml"),
			`out.txt: [src/**/*.ts]\n${rules.join("\n")}`,
		);
		measure(
			shared ? "shared" : "distinct",
			{ INPUT_FILES: changes, INPUT_MAPPING_FILE: "rules.yml" },
			["out.txt"],
		);
	}
	// Many packages share the same parent. Only a few contain changed files.
	const outputs = Array.from({ length: 10 }, (_, i) => `out${i * 40}.txt`);
	for (const file of outputs) writeFileSync(join(root, file), "");
	const packages = Array.from(
		{ length: 400 },
		(_, i) => `out${i}.txt: [packages/p${i}/**/*.ts]`,
	);
	writeFileSync(join(root, "rules.yml"), packages.join("\n"));
	measure(
		"packages",
		{
			INPUT_FILES: Array.from(
				{ length: 2000 },
				(_, i) => `packages/p${(i % 10) * 40}/src/${i}.ts`,
			).join(" "),
			INPUT_MAPPING_FILE: "rules.yml",
		},
		outputs,
	);
	const exclusions = Array.from(
		{ length: 100 },
		(_, i) => `out${i}.txt: [src/**/*.ts, "!src/**"]`,
	);
	writeFileSync(join(root, "rules.yml"), exclusions.join("\n"));
	measure(
		"exclusions",
		{ INPUT_FILES: changes, INPUT_MAPPING_FILE: "rules.yml" },
		[],
	);
	// Exercise the worst case for prefix selection: every file is a candidate.
	const dir = "packages/frontend/src";
	const broad = Array.from(
		{ length: 300 },
		(_, i) => `out${i}.txt: [${dir}/**/*.test-${i}.ts]`,
	);
	writeFileSync(join(root, "rules.yml"), broad.join("\n"));
	measure(
		"same-directory",
		{
			INPUT_FILES: Array.from(
				{ length: 3000 },
				(_, i) => `${dir}/${i}.js`,
			).join(" "),
			INPUT_MAPPING_FILE: "rules.yml",
		},
		[],
	);
	mkdirSync(join(root, "stacks"));
	for (let i = 0; i < 180; i++) {
		const dir = join(root, "stacks", String(i));
		mkdirSync(dir);
		writeFileSync(
			join(dir, "main.tf"),
			'module "vpc" { source = "acme/vpc/aws" }',
		);
	}
	measure(
		"remote",
		{
			INPUT_AUTO: "terraform",
			INPUT_FILES: "stacks/1/main.tf",
			INPUT_DIR_NAMES: "true",
		},
		Array.from({ length: 180 }, (_, i) => `stacks/${i}`)
			.filter((dir) => dir !== "stacks/1")
			.sort(),
	);
	for (let i = 0; i < 1200; i++) {
		writeFileSync(
			join(root, "stacks", String(i % 180), `${i}.tf`),
			'variable "name" { type = string }\n'.repeat(32),
		);
	}
	for (let i = 0; i < 180; i++) {
		writeFileSync(
			join(root, "stacks", String(i), "main.tf"),
			`module "vpc" { source = "../../modules/${i}" }`,
		);
	}
	measure(
		"local",
		{
			INPUT_AUTO: "terraform",
			INPUT_FILES: "modules/1/main.tf",
			INPUT_DIR_NAMES: "true",
		},
		["stacks/1"],
	);
} finally {
	rmSync(root, { recursive: true, force: true });
}
