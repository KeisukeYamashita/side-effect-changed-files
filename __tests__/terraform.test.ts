import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, jest } from "@jest/globals";
import fg from "fast-glob";
import micromatch from "micromatch";

const warning = jest.fn();
jest.unstable_mockModule("@actions/core", () => ({
	debug: jest.fn(),
	warning,
}));
const {
	extractModuleSources,
	generateTerraformMapping,
	matchSelfReferenceSubpath,
	stripComments,
} = await import("../src/generators/terraform.ts");

const selfRepo = { host: "ghe.example.com", slug: "org/infra" };
let workingDir: string;
beforeEach(async () => {
	workingDir = await mkdtemp(join(tmpdir(), "tf-mapping-"));
});
afterEach(async () => {
	jest.restoreAllMocks();
	await rm(workingDir, { recursive: true, force: true });
});
async function consumer(rel: string, ...sources: string[]) {
	const file = join(workingDir, rel);
	await mkdir(dirname(file), { recursive: true });
	await writeFile(
		file,
		sources
			.map((source, i) => `module "m${i}" { source = "${source}" }`)
			.join("\n"),
	);
}

it("deduplicates local and self references, rejects invalid paths and ignores excluded files", async () => {
	await consumer(
		"env/prod/main.tf",
		"../../modules/a",
		"./",
		"../../../outside",
		"../..",
		"ghe.example.com/org/infra//modules/b",
	);
	await consumer("env/prod/more.tf", "../../modules/b");
	await consumer("main.tf", "./modules/a");
	for (const name of [".terraform", "node_modules", "ignored", ".hidden"])
		await consumer(`${name}/main.tf`, "../modules/a");
	expect(
		await generateTerraformMapping({
			workingDir,
			selfRepo,
			ignore: ["ignored/**"],
		}),
	).toEqual({
		"env/prod/**/*.tf": ["modules/a/**/*.tf", "modules/b/**/*.tf"],
		"**/*.tf": ["modules/a/**/*.tf"],
	});
});

it("keeps the other consumers when a file disappears after discovery", async () => {
	await consumer("a/main.tf", "../modules/shared");
	await consumer("b/main.tf", "../modules/shared");
	jest
		.spyOn(fg, "glob")
		.mockResolvedValueOnce(["a/main.tf", "deleted/main.tf", "b/main.tf"]);
	expect(await generateTerraformMapping({ workingDir, selfRepo })).toEqual({
		"a/**/*.tf": ["modules/shared/**/*.tf"],
		"b/**/*.tf": ["modules/shared/**/*.tf"],
	});
	expect(warning).toHaveBeenCalledWith(
		expect.stringContaining("deleted/main.tf"),
	);
});

it("groups exact remote sources across consumers without transitive edges", async () => {
	const remote = "git::https://ghe.example.com/org/infra.git//m?ref=v1";
	await consumer("a/main.tf", remote, remote);
	await consumer("b/main.tf", remote, "org/net/aws");
	await consumer("c/main.tf", "org/net/aws");
	await consumer("d/main.tf", `${remote}0`);
	expect(await generateTerraformMapping({ workingDir, selfRepo })).toEqual({
		"a/**/*.tf": ["b/**/*.tf"],
		"b/**/*.tf": ["a/**/*.tf", "c/**/*.tf"],
		"c/**/*.tf": ["b/**/*.tf"],
	});
});

it("recognizes SSH and HTTPS subpaths while keeping pinned sources remote", () => {
	for (const source of [
		"git::ssh://git@ghe.example.com/org/infra.git",
		"git@ghe.example.com:org/infra",
		"https://ghe.example.com/org/infra",
	]) {
		expect(
			matchSelfReferenceSubpath(`${source}//modules/vpc/?depth=1`, selfRepo),
		).toBe("modules/vpc");
		expect(
			matchSelfReferenceSubpath(
				`${source}//modules/vpc?depth=1&ref=v1`,
				selfRepo,
			),
		).toBeUndefined();
	}
});

it.each([
	{ server: "", host: "github.com" },
	{ server: "https://ghe.example.com:8443/", host: "ghe.example.com:8443" },
])(
	"resolves unpinned modules on $host from the runner environment",
	async ({ server, host }) => {
		jest.replaceProperty(process, "env", {
			GITHUB_REPOSITORY: " org/infra.git ",
			GITHUB_SERVER_URL: server,
		});
		const repo = `git::https://${host}/org/infra.git`;
		await consumer(
			"env/main.tf",
			`${repo}//modules/vpc?depth=1`,
			`${repo}//modules/db?ref=v1`,
			`${repo}//../outside`,
			repo,
		);
		expect(await generateTerraformMapping({ workingDir })).toEqual({
			"env/**/*.tf": ["modules/vpc/**/*.tf"],
		});
	},
);

it.each([
	{ repository: "missing-owner", server: "" },
	{ repository: "org/infra", server: "invalid URL" },
	{ repository: "org/infra", server: "file:///no-host" },
])(
	"falls back to remote grouping with invalid identity %j",
	async ({ repository, server }) => {
		jest.replaceProperty(process, "env", {
			GITHUB_REPOSITORY: repository,
			GITHUB_SERVER_URL: server,
		});
		const remote = "github.com/org/infra//modules/net";
		await consumer("a/main.tf", remote);
		await consumer("b/main.tf", remote);
		expect(await generateTerraformMapping({ workingDir })).toEqual({
			"a/**/*.tf": ["b/**/*.tf"],
			"b/**/*.tf": ["a/**/*.tf"],
		});
	},
);

it.each([
	"ghe.example.com/org/infra-old//vpc",
	"ghe.example.com/other/infra//vpc",
	"https://ghe.example.com/org",
	"git::https://[invalid/org/infra",
	"unqualified",
])("does not treat %s as a reference to this repository", (source) => {
	expect(matchSelfReferenceSubpath(source, selfRepo)).toBeUndefined();
});

it("ignores files without modules, dynamic sources and source-like attributes", () => {
	expect(
		extractModuleSources('variable "source" { default = "./other" }'),
	).toEqual([]);
	expect(
		extractModuleSources(`
		module "dynamic" { source = var.path }
		module "other" { other_source = "./wrong" }
		module "valid" {source = "./local"}
	`),
	).toEqual(["./local"]);
});

it("respects escaped quotes, comment markers and braces inside HCL strings", () => {
	const content = String.raw`
		module "a" {
			label = "escaped \" } # /* //"
			source = "./a" /* } */
		}
		module "b" { source = "git::https://host/org/repo//path#fragment" }
	`;
	expect(extractModuleSources(content)).toEqual([
		"./a",
		"git::https://host/org/repo//path#fragment",
	]);
});

it("ignores comments and nested source fields, retaining quoted URLs and braces", () => {
	expect(
		extractModuleSources(`
		# module "skip" { source = "a" }
		/* module "skip" { source = "b" } */
		module "a" {
			providers { source = "ignored" }
			x = "}"
			source = "https://host/path#fragment" // comment
		}
		module "b" { source = "../local" }
		module "open" {
	`),
	).toEqual(["https://host/path#fragment", "../local"]);
	expect(stripComments("a/*x*/b// comment\nc#last")).toBe("ab\nc");
	expect(stripComments("a/* unfinished")).toBe("a");
});

it("reduces large remote groups without changing which consumers are triggered", async () => {
	for (let i = 0; i < 20; i++) {
		await consumer(
			`env/${i}/main.tf`,
			"org/db/aws",
			i % 2 ? "org/cache/aws" : "../../modules/shared",
		);
	}
	const all = await generateTerraformMapping({ workingDir, selfRepo });
	expect(Object.keys(all)).toHaveLength(20);
	for (const targets of [
		[],
		["other.tf"],
		["env/1/main.tf"],
		["env/2/main.tf", "env/7/new.tf"],
		["modules/shared/main.tf"],
		["env/1/a.tf", "env/3/b.tf", "env/5/c.tf"],
		[
			...Array.from({ length: 100 }, (_, i) => `env/other/${i}.tf`),
			"env/15/sub/main.tf",
		],
	]) {
		const reduced = await generateTerraformMapping({
			workingDir,
			selfRepo,
			targets,
		});
		expect(Object.keys(reduced).sort()).toEqual(Object.keys(all).sort());
		for (const key of Object.keys(all)) {
			expect(reduced[key].length).toBeLessThanOrEqual(4);
			for (const include of [false, true]) {
				const extra = include ? [key] : [];
				expect(
					micromatch(targets, [...reduced[key], ...extra]).length > 0,
				).toBe(micromatch(targets, [...all[key], ...extra]).length > 0);
			}
		}
	}
});

it("keeps full remote groups for negated local globs", async () => {
	await consumer("a/main.tf", "org/db/aws", "../!test");
	await consumer("b/main.tf", "org/db/aws");
	await consumer("c/main.tf", "org/db/aws");
	const all = await generateTerraformMapping({ workingDir, selfRepo });
	expect(
		await generateTerraformMapping({ workingDir, selfRepo, targets: [] }),
	).toEqual(all);
});
