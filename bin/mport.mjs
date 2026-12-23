#!/usr/bin/env node
// mport build   [specifier...] [--config mport.config.mjs] [--out importmap.json] [--lock mport.lock.json] [--relock]
//               [--conflicts error|scope] [--graph [--max-files N] [--max-depth N]]
//               [--dependencies [--dependency-depth N]] [--html url...] [--manifest integrity.json]
// mport outdated [name...] [--config file] [--lock mport.lock.json] [--json]
// mport update   [name...] [--config file] [--lock mport.lock.json] [--json]
// mport resolve <specifier> [--config mport.config.mjs] [--trace]
//
// The config module's default export is one of
//   { routes, specifiers?, scopes?, options? }   a config object (mport builds the router)
//   ({ lock, relock }) => router | config object  a function, called with the parsed lockfile
//   a router (from createRouter)                 prebuilt: it can't take --lock/--relock, so the
//                                                lock file is neither read nor written
import { readFile, writeFile, access } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createRouter } from "../src/router.mjs";
import { esmSh, jsDelivr, unpkg } from "../src/providers.mjs";
import { outdated, selectEntries } from "../src/outdated.mjs";
import { integrityManifest } from "../src/graph.mjs";

const USAGE = `usage:
  mport build [specifier...] [--config file] [--out importmap.json] [--lock mport.lock.json] [--relock] [--conflicts error|scope]
              [--graph [--max-files N] [--max-depth N]] [--dependencies [--dependency-depth N]]
              [--html url...] [--manifest integrity.json]
  mport resolve <specifier> [--config file] [--trace]
  mport outdated [name...] [--config file] [--lock mport.lock.json] [--json]
  mport update   [name...] [--config file] [--lock mport.lock.json] [--json]`;

const numeric = (flag, text) => {
  if (!/^\d+$/.test(text)) throw new Error(`mport: ${flag} must be a non-negative integer, got "${text}"`);
  return +text;
};
const isHtmlFile = (url) => /\.html?$/i.test(new URL(url, "file:///").pathname);
const exists = (p) => access(p).then(() => true, () => false);

// The lockfile's `files` doesn't say which HTML modules were the roots; `update` needs them to walk the same graph.
const withHtmlRoots = (lock, html) => (html ? { ...lock, html: Array.isArray(html) ? html : html.roots } : lock);

export async function main(argv = process.argv.slice(2), { log = console.log, cwd = process.cwd() } = {}) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string", short: "c" },
      out: { type: "string", short: "o", default: "importmap.json" },
      lock: { type: "string", short: "l" },
      relock: { type: "boolean", default: false },
      trace: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      conflicts: { type: "string" },
      graph: { type: "boolean", default: false },
      "max-files": { type: "string" },
      "max-depth": { type: "string" },
      dependencies: { type: "boolean", default: false },
      "dependency-depth": { type: "string" },
      html: { type: "string", multiple: true },
      manifest: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...specs] = positionals;
  if (values.help || !command) return log(USAGE), 0;

  const configPath = values.config ?? (await exists(resolvePath(cwd, "mport.config.mjs")) ? "mport.config.mjs" : null);
  let config = configPath ? (await import(pathToFileURL(resolvePath(cwd, configPath)).href)).default : {};
  const lockName = values.lock ?? "mport.lock.json";
  const lockPath = resolvePath(cwd, lockName);
  const lockFile = (await exists(lockPath)) ? JSON.parse(await readFile(lockPath, "utf8")) : undefined;
  if ((command === "outdated" || command === "update") && !lockFile) throw new Error(`mport ${command}: no lockfile at ${lockName} (run \`mport build\` first)`);
  if (command === "update" && values.relock) throw new Error("mport update: --relock is what update does; it takes names instead (mport update [name...])");
  // update re-resolves what it selects, so those entries must not pin themselves; graph hashes are re-recorded
  const toUpdate = command === "update" ? selectEntries(lockFile, specs) : [];
  if (command === "update" && specs.length && !toUpdate.length) {
    throw new Error(`mport update: no locked entry matches ${specs.map((n) => `"${n}"`).join(", ")} (names are lock keys, specifiers or package names)`);
  }
  const lock = command === "update"
    ? { ...lockFile, files: undefined, packages: Object.fromEntries(Object.entries(lockFile.packages ?? {}).filter(([k]) => !toUpdate.some(([u]) => u === k))) }
    : !values.relock ? lockFile : undefined;
  const fromFunction = typeof config === "function";
  if (fromFunction) config = await config({ lock, relock: values.relock, lockPath });
  // A router built ahead of time can't take --lock/--relock: reading or rewriting the lock
  // file around it would be a lie, so refuse rather than ignore the flags.
  const prebuilt = typeof config.resolve === "function" && !fromFunction;
  if (prebuilt && (values.lock !== undefined || values.relock)) {
    throw new Error(
      `mport: ${values.relock ? "--relock" : "--lock"} has no effect because ${configPath} exports a prebuilt router. ` +
      "Export a function, `export default ({ lock }) => createRouter(routes, { lock })`, or a { routes, options } object.",
    );
  }
  const router = typeof config.resolve === "function"
    ? config
    : createRouter(config.routes ?? { "*": [esmSh(), jsDelivr(), unpkg()] }, { ...config.options, lock });

  if (command === "outdated") {
    if (typeof router.registry?.info !== "function") throw new Error("mport outdated: the router has no registry client to ask (does the config export a createRouter() router?)");
    const { outdated: rows, skipped } = await outdated(lockFile, { registry: router.registry, names: specs });
    if (values.json) log(JSON.stringify({ outdated: rows, skipped }, null, 2));
    else {
      if (!rows.length) log("mport: everything in the lockfile is up to date");
      else {
        const table = [["package", "current", "wanted", "latest"], ...rows.map((r) => [r.specifier, r.current, r.wanted, r.latest])];
        const w = [0, 1, 2, 3].map((c) => Math.max(...table.map((row) => String(row[c]).length)));
        for (const row of table) log(row.map((cell, c) => String(cell).padEnd(w[c])).join("  ").trimEnd());
      }
      for (const k of skipped) log(`mport: skipped ${k.key}: ${k.reason}`);
    }
    return 0;
  }
  if (command === "update") {
    if (prebuilt) throw new Error(`mport update: ${configPath} exports a prebuilt router, which can't take the lockfile. Export a function, \`export default ({ lock }) => createRouter(routes, { lock })\`, or a { routes, options } object.`);
    const keep = Object.entries(lockFile.packages ?? {});
    const specifiers = [...new Set(keep.map(([k, e]) => e.specifier ?? k))];
    // The HTML roots `build` recorded; a lockfile written before they were recorded has only the config's to go on.
    const html = lockFile.html
      ? { ...(!Array.isArray(config.html) && config.html), roots: lockFile.html }
      : config.html;
    if (!html && Object.keys(lockFile.files ?? {}).some(isHtmlFile)) {
      throw new Error(`mport update: ${lockName} has hashes of HTML modules but does not record their roots, so updating would drop them. Run \`mport build --html <url>\` again, or set \`html\` in the config.`);
    }
    // A lockfile that has JavaScript graph hashes keeps having them. With HTML roots, `files` may hold only the HTML
    // graph, so a JavaScript graph was walked only if a locked entry's own file is in it.
    const jsGraph = lockFile.files && (!html || keep.some(([, e]) => e.url && lockFile.files[new URL(e.url, "file:///").href]));
    const graph = config.graph || Boolean(jsGraph);
    const { lock: built } = await router.build(specifiers, { conflicts: "scope", graph, ...(html && { html }), ...(config.dependencies && { dependencies: config.dependencies, ...(config.dependencyDepth !== undefined && { dependencyDepth: config.dependencyDepth }) }) });
    const next = withHtmlRoots(built, html);
    const updated = [];
    for (const [key] of toUpdate) {
      const from = lockFile.packages[key]?.version;
      const to = next.packages[key]?.version;
      if (from !== to) updated.push({ key, specifier: lockFile.packages[key].specifier ?? key, name: lockFile.packages[key].name, from, to });
    }
    const changed = JSON.stringify(next) !== JSON.stringify(lockFile);
    if (changed) await writeFile(lockPath, JSON.stringify(next, null, 2) + "\n");
    if (values.json) log(JSON.stringify({ updated, checked: toUpdate.length, lockfile: lockName, written: changed }, null, 2));
    else if (!updated.length) log(`mport: ${toUpdate.length} locked entr${toUpdate.length === 1 ? "y" : "ies"} already at the newest version their range allows${changed ? `; ${lockName} rewritten` : ""}`);
    else {
      for (const u of updated) log(`mport: ${u.specifier}: ${u.from} -> ${u.to}`);
      const flags = lockFile.html ? lockFile.html.map((u) => ` --html ${u}`).join("") : "";
      log(`mport: wrote ${lockName}; run \`mport build${flags}\` to regenerate the import map`);
    }
    return 0;
  }
  if (command === "resolve") {
    if (!specs[0]) throw new Error(USAGE);
    const { module, trace, ...r } = (await router.resolve(specs[0])) ?? {};
    log(JSON.stringify(values.trace ? { ...r, trace } : r, null, 2));
    return 0;
  }
  if (command === "build") {
    const list = specs.length ? specs : config.specifiers ?? [];
    const html = values.html?.length ? { ...(config.html && !Array.isArray(config.html) ? config.html : {}), roots: values.html } : config.html;
    if (!list.length && !html) throw new Error("mport build: no specifiers (pass them or set `specifiers` in the config)");
    const graph = values.graph || values["max-files"] !== undefined || values["max-depth"] !== undefined
      ? {
          ...(config.graph === true ? {} : config.graph),
          ...(values["max-files"] !== undefined && { maxFiles: numeric("--max-files", values["max-files"]) }),
          ...(values["max-depth"] !== undefined && { maxDepth: numeric("--max-depth", values["max-depth"]) }),
        }
      : config.graph;
    const dependencies = values.dependencies || values["dependency-depth"] ? true : config.dependencies;
    const dependencyDepth = values["dependency-depth"] !== undefined ? numeric("--dependency-depth", values["dependency-depth"]) : config.dependencyDepth;
    const { importMap, lock: newLock, graph: walked, html: htmlWalked, dependencies: deps } = await router.build(list, {
      scopes: config.scopes, conflicts: values.conflicts ?? config.conflicts, graph, ...(html && { html }),
      ...(dependencies && { dependencies, ...(dependencyDepth !== undefined && { dependencyDepth }) }),
    });
    for (const d of deps?.added ?? []) log(`mport: dependency ${d.specifier} (needed by ${d.from}, depth ${d.depth}) -> ${d.url}`);
    for (const s of deps?.skipped ?? []) if (s.name) log(`mport: warning: dependency ${s.name}@${s.range} of ${s.from} was not added: ${s.reason}`);
    for (const t of deps?.truncated ?? []) log(`mport: warning: dependency ${t.name}@${t.range} of ${t.from} is deeper than --dependency-depth ${t.limit} and was not added`);
    for (const t of walked?.truncated ?? []) {
      log(`mport: warning: the import graph of ${t.root} was cut short at ${t.reason} ${t.limit} (${t.skipped} file(s) not hashed)`);
    }
    for (const t of htmlWalked?.truncated ?? []) {
      log(`mport: warning: the HTML module graph of ${t.root} was cut short at ${t.reason} ${t.limit} (${t.skipped} file(s) not hashed)`);
    }
    await writeFile(resolvePath(cwd, values.out), JSON.stringify(importMap, null, 2) + "\n");
    if (values.manifest) await writeFile(resolvePath(cwd, values.manifest), JSON.stringify(integrityManifest({ importMap }), null, 2) + "\n");
    const n = Object.keys(importMap.imports).length;
    if (prebuilt) {
      log(`mport: wrote ${values.out} (${n} imports); ${lockName} was not written because ${configPath} exports a prebuilt router (export a function to use a lockfile)`);
      return 0;
    }
    await writeFile(lockPath, JSON.stringify(withHtmlRoots(newLock, html), null, 2) + "\n");
    log(`mport: wrote ${values.out} (${n} imports) and ${lockName}${walked ? ` (${walked.files} files hashed)` : ""}${htmlWalked ? ` (${htmlWalked.files} HTML module graph files hashed)` : ""}${values.manifest ? `; integrity manifest ${values.manifest}` : ""}`);
    return 0;
  }
  throw new Error(`unknown command "${command}"\n${USAGE}`);
}

const invoked = (() => { try { return pathToFileURL(realpathSync(process.argv[1])).href; } catch { return ""; } })();
if (import.meta.url === invoked) {
  main().then((code) => process.exit(code ?? 0), (e) => {
    console.error(e.message);
    process.exit(1);
  });
}
