/**
 * Dependency-free runner for the Extract Audio Metadata tests.
 *
 * Runs the real operation, parsers and test definitions without node_modules, by
 * stubbing only the CyberChef framework modules (Operation, Utils, Hash, TestRegister).
 * It is a quick check, not a replacement for `npm test`.
 *
 * Usage: node run-audio-tests.mjs <path to CyberChef> [test file ...]
 * Needs Node 22.15 or later (module.registerHooks). Writes nothing.
 */
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const STUBS = {
    "Operation.mjs": "export default class Operation {}",
    "OperationError.mjs": "export default class OperationError extends Error {}",
    "Utils.mjs": `
        const MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;", "\`": "&#x60;" };
        export default { escapeHtml: (s) => String(s).replace(/[&<>"'\`]/g, (c) => MAP[c]) };`,
    "Hash.mjs": `
        import crypto from "node:crypto";
        export const runHash = (name, input) => crypto.createHash(name).update(new Uint8Array(input)).digest("hex");`,
    "TestRegister.mjs": "export default { tests: [], addTests(t) { this.tests.push(...t); } };",
};

registerHooks({
    resolve(specifier, context, next) {
        const name = specifier.split("/").pop();
        return STUBS[name] ? { url: `stub:${name}`, format: "module", shortCircuit: true } : next(specifier, context);
    },
    load(url, context, next) {
        return url.startsWith("stub:") ?
            { format: "module", source: STUBS[url.slice(5)], shortCircuit: true } :
            next(url, context);
    },
});

const root = resolve(process.argv[2] || ".");
const files = process.argv.length > 3 ? process.argv.slice(3) : [`${root}/tests/operations/tests/ExtractAudioMetadata.mjs`];
const load = (path) => import(pathToFileURL(resolve(path)).href);

const Op = (await load(`${root}/src/core/operations/ExtractAudioMetadata.mjs`)).default;
const register = (await import("TestRegister.mjs")).default;
for (const file of files) await load(file);

let passed = 0;
for (const test of register.tests) {
    const op = new Op();
    const input = new Uint8Array(Buffer.from(test.input, "hex")).buffer;
    let output;
    try {
        output = op.present(op.run(input, test.recipeConfig[1].args));
    } catch (e) {
        output = `threw ${e.stack}`;
    }
    const ok = (!test.expectedMatch || test.expectedMatch.test(output)) &&
        (!test.unexpectedMatch || !test.unexpectedMatch.test(output));
    if (ok) passed++;
    else {
        console.log(`FAIL ${test.name}`);
        if (process.env.VERBOSE) console.log(output.replace(/<\/tr>/g, "\n").replace(/<[^>]+>/g, " "));
    }
}
console.log(`${passed}/${register.tests.length} passed`);
process.exitCode = passed === register.tests.length ? 0 : 1;
