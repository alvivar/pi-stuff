import path from "node:path";
import ts from "typescript";
import { piEntries } from "./pi-runtime.mjs";

const root = path.resolve(import.meta.dirname, "..");
const options = {
	target: ts.ScriptTarget.ES2022,
	module: ts.ModuleKind.NodeNext,
	moduleResolution: ts.ModuleResolutionKind.NodeNext,
	strict: true,
	noEmit: true,
	skipLibCheck: true,
	allowImportingTsExtensions: true,
	typeRoots: [path.join(root, "node_modules/@types")],
	paths: Object.fromEntries(piEntries.map(([name, entry]) => [name, [`${entry}.d.ts`]])),
};

const files = ts.sys.readDirectory(root, [".ts"], undefined, ["*.ts"]);
if (!files.length) throw new Error(`No TypeScript files found in ${root}`);
const host = ts.createCompilerHost(options);
const program = ts.createProgram(files, options, host);
const diagnostics = ts.getPreEmitDiagnostics(program);
if (diagnostics.length) {
	process.stderr.write(ts.formatDiagnostics(diagnostics, host));
	process.exitCode = 1;
}
