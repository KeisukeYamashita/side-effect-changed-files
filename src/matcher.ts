import micromatch from "micromatch";

/** Find either edge of the contiguous range of files sharing a prefix. */
function prefixBound(sorted: string[], prefix: string, upper: boolean) {
	let lo = 0;
	let hi = sorted.length;
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2);
		const file = sorted[mid];
		if (file < prefix || (upper && file.startsWith(prefix))) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

function directoryPrefix(pattern: string) {
	// Alternation, escapes and Windows path normalization can change the prefix.
	if (process.platform === "win32" || /[^\w./*?-]/.test(pattern)) return;
	// Leave off the slash because "dir/**" can also match "dir" itself.
	return /^([\w-]+(?:\/[\w-]+)*)\//.exec(pattern)?.[1];
}

/** Test individual positive globs against the same set of changed files. */
export function makeTargetMatcher(targets: string[]) {
	const cache = new Map<string, boolean>();
	let sorted: string[] | undefined;
	let misses = 0;

	function test(pattern: string): boolean {
		// Compile even when a prefix can rule out every file, so errors still surface.
		const matches = micromatch.matcher(pattern);
		// Only pay for sorting after repeated scans of a large change set.
		const prefix =
			targets.length >= 64 && misses >= 4 && directoryPrefix(pattern);
		let files = targets;
		let start = 0;
		let end = targets.length;
		if (prefix) {
			sorted ??= [...targets].sort();
			start = prefixBound(sorted, prefix, false);
			if (!sorted[start]?.startsWith(prefix)) return false;
			// Find the end once. Checking every path's prefix is expensive when
			// thousands of files share the same long directory name.
			end = prefixBound(sorted, prefix, true);
			if (end - start < targets.length) files = sorted;
		}
		for (let i = start; i < end; i++) {
			if (matches(files[i])) return true;
		}
		return false;
	}

	return (pattern: string) => {
		let found = cache.get(pattern);
		if (found === undefined) {
			found = test(pattern);
			if (!found) misses++;
			cache.set(pattern, found);
		}
		return found;
	};
}
