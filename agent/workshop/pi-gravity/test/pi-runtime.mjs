import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Same version format as Pi's managed installer, including prerelease and build tags.
const releaseVersion = /^(\d+\.\d+\.\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const manifest = (nm) => path.join(nm, "@earendil-works", "pi-ai", "package.json");

function newestFirst([, a], [, b]) {
	return b.localeCompare(a, "en", { numeric: true });
}

function resolvePiNodeModules() {
	if (process.env.PI_NODE_MODULES) return path.resolve(process.env.PI_NODE_MODULES);
	const install = path.join(os.homedir(), ".pi", "agent", "install");
	const releases = path.join(install, "releases");
	const marker = path.join(install, "current-version");
	if (fs.lstatSync(marker, { throwIfNoEntry: false })) {
		const version = fs.readFileSync(marker, "utf8").trim();
		if (!releaseVersion.test(version)) throw new Error(`Invalid Pi version in ${marker}: ${JSON.stringify(version)}`);
		const nm = path.join(releases, version, "node_modules");
		if (!fs.existsSync(manifest(nm))) throw new Error(`${marker} selects Pi ${version}, but ${manifest(nm)} is missing`);
		return nm;
	}

	const current = path.join(install, "current", "node_modules");
	if (fs.existsSync(manifest(current))) return current;
	if (fs.existsSync(releases)) {
		const versions = fs.readdirSync(releases).map((name) => name.match(releaseVersion)).filter(Boolean);
		for (const [version] of versions.sort(newestFirst)) {
			const nm = path.join(releases, version, "node_modules");
			if (fs.existsSync(manifest(nm))) return nm;
		}
	}
	throw new Error("Could not locate Pi node_modules; set PI_NODE_MODULES=/path/to/node_modules");
}

export const PI_NM = resolvePiNodeModules();
const { version } = JSON.parse(fs.readFileSync(manifest(PI_NM), "utf8"));
console.log(`Pi ${version}: ${PI_NM}`);

// Jiti loads the JavaScript and TypeScript checks the corresponding declarations.
const scope = path.join(PI_NM, "@earendil-works");
export const piEntries = [
	["@earendil-works/pi-ai", path.join(scope, "pi-ai/dist/index")],
	["@earendil-works/pi-ai/providers/all", path.join(scope, "pi-ai/dist/providers/all")],
	["@earendil-works/pi-tui", path.join(scope, "pi-tui/dist/index")],
	["@earendil-works/pi-coding-agent", path.join(scope, "pi-coding-agent/dist/index")],
];
