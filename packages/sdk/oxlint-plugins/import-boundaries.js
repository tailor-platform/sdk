// `local/import-boundaries`: checks every import against the module boundaries
// its options declare. Importer globs (`files`, `excludeFiles`, `ignore`,
// `allowFrom`) match the file's path with its extension; module globs (`to`,
// private `path`) match the imported path without one. Both are relative to
// the directory of the nearest `.oxlintrc.json`. An `aliases` key ending in `/`
// maps every specifier that starts with it; any other key maps only itself.

import fs from "node:fs";
import path from "node:path";

const VERDICTS = ["all", "type", "none"];
const EXTENSION = /(?:\.d)?\.[cm]?[jt]sx?$/;

function configRoot(dir) {
  if (fs.existsSync(path.join(dir, ".oxlintrc.json"))) return dir;
  const parent = path.dirname(dir);
  return parent === dir ? undefined : configRoot(parent);
}

function fail(message) {
  throw new Error(`local/import-boundaries: ${message}`);
}

function object(value, where, item) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${where}${item ? `each \`${item}\` item ` : ""}must be an object`);
  }
}

function checkKeys(value, allowed, where, item) {
  object(value, where, item);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${where}unknown option \`${key}\``);
  }
}

function list(value, name, where) {
  if (value !== undefined && !Array.isArray(value)) fail(`${where}\`${name}\` must be an array`);
}

function nonEmpty(value, name, where) {
  list(value, name, where);
  if (!value?.length) fail(`${where}\`${name}\` must not be empty`);
}

function strings(value, name, where) {
  list(value, name, where);
  if (value?.some((item) => typeof item !== "string")) {
    fail(`${where}\`${name}\` items must be strings`);
  }
}

function string(value, name, where) {
  if (value !== undefined && typeof value !== "string")
    fail(`${where}\`${name}\` must be a string`);
}

function required(value, name, where) {
  string(value, name, where);
  if (!value) fail(`${where}\`${name}\` is required`);
}

function validate(options) {
  checkKeys(options, ["aliases", "files", "ignore", "zones", "layers", "private"], "");
  if (options.aliases !== undefined) {
    object(options.aliases, "aliases: ");
    for (const [key, target] of Object.entries(options.aliases)) {
      if (key === "") fail("aliases: a key must not be empty");
      if (key.includes("*")) {
        fail(`aliases: \`${key}\` must not contain \`*\`; end a key with \`/\` to map a prefix`);
      }
      if (typeof target !== "string") fail(`aliases: \`${key}\` must map to a string`);
    }
  }
  nonEmpty(options.files, "files", "");
  strings(options.files, "files", "");
  strings(options.ignore, "ignore", "");
  list(options.zones, "zones", "");
  list(options.private, "private", "");
  for (const zone of options.zones ?? []) {
    object(zone, "", "zones");
    required(zone.name, "name", "zone: ");
    const where = `zone \`${zone.name}\`: `;
    checkKeys(zone, ["name", "files", "excludeFiles", "imports"], where);
    nonEmpty(zone.files, "files", where);
    strings(zone.files, "files", where);
    strings(zone.excludeFiles, "excludeFiles", where);
    nonEmpty(zone.imports, "imports", where);
    for (const entry of zone.imports) {
      checkKeys(entry, ["to", "packages", "allow", "hint"], where, "imports");
      if (!VERDICTS.includes(entry.allow))
        fail(`${where}\`allow\` must be "none", "type", or "all"`);
      strings(entry.to, "to", where);
      strings(entry.packages, "packages", where);
      string(entry.hint, "hint", where);
      if (!entry.to?.length && !entry.packages?.length) {
        fail(`${where}an import entry needs \`to\` or \`packages\``);
      }
    }
  }
  if (options.layers !== undefined) {
    checkKeys(options.layers, ["root", "excludeFiles", "order"], "layers: ");
    required(options.layers.root, "root", "layers: ");
    strings(options.layers.excludeFiles, "excludeFiles", "layers: ");
    const order = options.layers.order;
    nonEmpty(order, "order", "layers: ");
    for (const layer of order) {
      checkKeys(layer, ["name", "entries"], "layers: ", "order");
      required(layer.name, "name", "layers: ");
      if (layer.entries !== "*") {
        if (!Array.isArray(layer.entries)) fail('layers: `entries` must be an array or "*"');
        strings(layer.entries, "entries", "layers: ");
      }
    }
    if (order.filter(({ entries }) => entries === "*").length !== 1) {
      fail('layers: exactly one layer must have `entries: "*"`');
    }
    const seen = new Set();
    for (const { entries } of order) {
      for (const entry of entries === "*" ? [] : entries) {
        if (seen.has(entry)) fail(`layers: \`${entry}\` is listed in two layers`);
        seen.add(entry);
      }
    }
  }
  for (const entry of options.private ?? []) {
    object(entry, "", "private");
    checkKeys(entry, ["path", "allowFrom", "excludeFiles", "hint"], "private: ");
    required(entry.path, "path", "private: ");
    if (entry.path.includes("**")) fail("private: `path` must not contain `**`");
    strings(entry.allowFrom, "allowFrom", "private: ");
    strings(entry.excludeFiles, "excludeFiles", "private: ");
    string(entry.hint, "hint", "private: ");
  }
}

const matchesAny = (file, globs = []) => globs.some((glob) => path.matchesGlob(file, glob));

// A module path also matches as `<path>/index`, which a folder import resolves to.
const moduleMatches = (modulePath, globs = []) =>
  matchesAny(modulePath, globs) || matchesAny(`${modulePath}/index`, globs);

function packageName(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

// The imported module: `{ path }` relative to the root, without its extension,
// or `{ package }` for a bare specifier.
function importedModule(specifier, importerDir, root, aliases) {
  const bare = specifier.replace(/\?.*$/, "");
  const alias = Object.keys(aliases).find((key) =>
    key.endsWith("/") ? bare.startsWith(key) : bare === key,
  );
  let absolute;
  if (alias !== undefined) absolute = path.join(root, aliases[alias], bare.slice(alias.length));
  else if (bare.startsWith(".")) absolute = path.resolve(importerDir, bare);
  else return { package: packageName(bare) };
  return { path: toPosix(path.relative(root, absolute)).replace(EXTENSION, "") };
}

const toPosix = (p) => p.replaceAll(path.sep, "/");

function isTypeOnly(node) {
  if (node.type === "TSImportType" || node.importKind === "type" || node.exportKind === "type") {
    return true;
  }
  const specifiers = node.specifiers ?? [];
  return (
    specifiers.length > 0 &&
    specifiers.every((s) => s.importKind === "type" || s.exportKind === "type")
  );
}

// The outermost folder matching `glob` that holds `target` but not the importer.
function foreignPrivateFolder(importer, target, glob) {
  const segments = target.split("/");
  for (let depth = 1; depth <= segments.length; depth++) {
    const folder = segments.slice(0, depth).join("/");
    if (!path.matchesGlob(folder, glob)) continue;
    if (importer.module !== folder && !importer.module.startsWith(`${folder}/`)) return folder;
  }
  return undefined;
}

function checkPrivate(options, importer, target) {
  for (const entry of options.private ?? []) {
    const folder = foreignPrivateFolder(importer, target, entry.path);
    if (folder === undefined) continue;
    if (
      matchesAny(importer.file, entry.allowFrom) ||
      matchesAny(importer.file, entry.excludeFiles)
    ) {
      continue;
    }
    const name = folder.split("/").at(-1);
    const hint = entry.hint ? ` ${entry.hint.replaceAll("{name}", name)}` : "";
    return `This import reaches into ${folder}, which only its own modules may import.${hint}`;
  }
}

function layerOf(layers, modulePath) {
  const prefix = `${layers.root}/`;
  if (!modulePath.startsWith(prefix)) return undefined;
  const segment = modulePath.slice(prefix.length).split("/")[0];
  const listed = layers.order.findIndex(
    ({ entries }) => entries !== "*" && entries.includes(segment),
  );
  const index = listed === -1 ? layers.order.findIndex(({ entries }) => entries === "*") : listed;
  return { index, folder: `${layers.root}/${segment}` };
}

function checkLayers(options, importer, target) {
  const { layers } = options;
  if (!layers || matchesAny(importer.file, layers.excludeFiles)) return undefined;
  const own = layerOf(layers, importer.module);
  const imported = layerOf(layers, target);
  if (own === undefined || imported === undefined || imported.index <= own.index) return undefined;
  return `${own.folder} is in the ${layers.order[own.index].name} layer and must not import ${imported.folder} from the higher ${layers.order[imported.index].name} layer. Move the code both need into a layer both may import.`;
}

function checkZones(options, importer, module, specifier, typeOnly) {
  let typeViolation;
  for (const zone of options.zones ?? []) {
    if (!matchesAny(importer.file, zone.files) || matchesAny(importer.file, zone.excludeFiles)) {
      continue;
    }
    const entry = zone.imports.find((candidate) =>
      module.path === undefined
        ? matchesAny(module.package, candidate.packages)
        : moduleMatches(module.path, candidate.to),
    );
    const hint = entry?.hint ? ` ${entry.hint}` : "";
    if (entry?.allow === "none") return `${zone.name} must not import \`${specifier}\`.${hint}`;
    if (entry?.allow === "type" && !typeOnly) {
      typeViolation ??= `${zone.name} may import \`${specifier}\` only as a type.${hint}`;
    }
  }
  return typeViolation;
}

export const importBoundaries = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Check each import against the module boundaries the rule's options declare: zones, layers, and private folders.",
    },
    schema: false,
  },
  create(context) {
    const options = context.options[0] ?? {};
    validate(options);
    const filename = path.resolve(context.filename);
    const root = configRoot(path.dirname(filename));
    if (root === undefined) fail("no .oxlintrc.json above the linted file");
    const file = toPosix(path.relative(root, filename));
    if (!matchesAny(file, options.files) || matchesAny(file, options.ignore)) return {};
    const importer = { file, module: file.replace(EXTENSION, "") };
    const aliases = options.aliases ?? {};

    function check(node, source) {
      if (typeof source?.value !== "string") return;
      const module = importedModule(source.value, path.dirname(filename), root, aliases);
      const message =
        checkZones(options, importer, module, source.value, isTypeOnly(node)) ??
        (module.path === undefined
          ? undefined
          : (checkPrivate(options, importer, module.path) ??
            checkLayers(options, importer, module.path)));
      if (message) context.report({ node, message });
    }
    return {
      ImportDeclaration: (node) => check(node, node.source),
      ExportNamedDeclaration: (node) => check(node, node.source),
      ExportAllDeclaration: (node) => check(node, node.source),
      ImportExpression: (node) => check(node, node.source),
      TSImportType: (node) => check(node, node.source),
    };
  },
};
