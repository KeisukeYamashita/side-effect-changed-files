import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import remapping from "@jridgewell/remapping";
import ncc from "@vercel/ncc";

// Node 24 only maps modules loaded after source map support is enabled.
// Keep this entry point small and let Node load the bundle as a module.
const entry = `import { setSourceMapsSupport } from "node:module";
setSourceMapsSupport(true);
import("./action.js");
`;

// TypeScript 7 compiles the sources before ncc bundles the JavaScript.
// Compose the two source maps so stack traces still point to the original .ts.
function writeBundle({ err, code, map, assets }) {
	if (err) throw err;
	const sourceMap = remapping(map, (file) => {
		if (file.startsWith("../.build/src/")) {
			return readFileSync(join("dist", `${file}.map`), "utf8");
		}
		return null;
	});
	mkdirSync("dist", { recursive: true });
	for (const [name, asset] of Object.entries(assets)) {
		if (name !== "action.js.map")
			writeFileSync(join("dist", name), asset.source);
	}
	writeFileSync("dist/action.js.map", sourceMap.toString());
	writeFileSync("dist/action.js", code);
	writeFileSync("dist/index.js", entry);
}

const watch = process.argv.includes("--watch");
const build = ncc(resolve(".build/src/index.js"), {
	filename: "action.js",
	license: "licenses.txt",
	minify: true,
	sourceMap: true,
	sourceMapRegister: false,
	target: "es2022",
	watch,
});
if (watch) build.handler(writeBundle);
else writeBundle(await build);
