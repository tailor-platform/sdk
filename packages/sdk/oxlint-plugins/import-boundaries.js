// `local/import-boundaries`: checks every import against the module boundaries
// its options declare. Importer globs (`files`, `excludeFiles`, `ignore`,
// `allowFrom`) match the file's path with its extension; module globs (`to`,
// private `path`) match the imported path without one. Both are relative to
// the directory of the nearest `.oxlintrc.json`.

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

function checkKeys(object, allowed, where) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) fail(`${where}unknown option \`${key}\``);
  }
}

function nonEmpty(list, name, where) {
  if (!Array.isArray(list) || list.length === 0) fail(`${where}\`${name}\` must not be empty`);
}

function required(value, name, where) {
  if (typeof value !== "string" || value === "") fail(`${where}\`${name}\` is required`);
}

function validate(options) {
  checkKeys(options, ["aliases", "files", "ignore", "zones", "layers", "private"], "");
  nonEmpty(options.files, "files", "");
  for (const zone of options.zones ?? []) {
    required(zone.name, "name", "zone: ");
    const where = `zone \`${zone.name}\`: `;
    checkKeys(zone, ["name", "files", "excludeFiles", "imports"], where);
    nonEmpty(zone.files, "files", where);
    nonEmpty(zone.imports, "imports", where);
    for (const entry of zone.imports) {
      checkKeys(entry, ["to", "packages", "allow", "hint"], where);
      if (!VERDICTS.includes(entry.allow))
        fail(`${where}\`allow\` must be "none", "type", or "all"`);
      if (!entry.to?.length && !entry.packages?.length) {
        fail(`${where}an import entry needs \`to\` or \`packages\``);
      }
    }
  }
  if (options.layers) {
    checkKeys(options.layers, ["root", "excludeFiles", "order"], "layers: ");
    required(options.layers.root, "root", "layers: ");
    const order = options.layers.order;
    for (const layer of order) {
      checkKeys(layer, ["name", "entries"], "layers: ");
      required(layer.name, "name", "layers: ");
      if (layer.entries !== "*" && !Array.isArray(layer.entries)) {
        fail('layers: `entries` must be an array or "*"');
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
    checkKeys(entry, ["path", "allowFrom", "excludeFiles", "hint"], "private: ");
    required(entry.path, "path", "private: ");
    if (entry.path.includes("**")) fail("private: `path` must not contain `**`");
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
  const alias = Object.keys(aliases).find((prefix) => bare.startsWith(prefix));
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

// The first `depth` segments of `modulePath` when they match `glob`.
function capture(modulePath, glob) {
  const depth = glob.split("/").length;
  const prefix = modulePath.split("/").slice(0, depth).join("/");
  return path.matchesGlob(prefix, glob) ? prefix : undefined;
}

function checkPrivate(options, importer, target) {
  for (const entry of options.private ?? []) {
    const captured = capture(target, entry.path);
    if (captured === undefined) continue;
    if (capture(importer.module, entry.path) === captured) continue;
    if (
      matchesAny(importer.file, entry.allowFrom) ||
      matchesAny(importer.file, entry.excludeFiles)
    ) {
      continue;
    }
    const name = captured.split("/").at(-1);
    const hint = entry.hint ? ` ${entry.hint.replaceAll("{name}", name)}` : "";
    return `This import reaches into ${captured}, which only its own modules may import.${hint}`;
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
