const TABLE_WIDTH = 240;
const TABLE_HEIGHT = 38;
const FIELD_ROW_HEIGHT = 26;
const FIELD_SECTION_BORDER_HEIGHT = 1;
const X_GAP = 160;
const Y_GAP = 40;
const CARDINALITY_MARKER_WIDTH = 36;
const CROW_FOOT_TIP_OFFSET = 0;
const CROW_FOOT_JOIN_OFFSET = 13;
const CARDINALITY_OUTER_OFFSET = 23;
const CROW_FOOT_SPREAD = 8;
const CARDINALITY_ONE_HALF = 7;
const CARDINALITY_CIRCLE_RADIUS = 4;
const DRAG_THRESHOLD = 4;
const FIT_PADDING = 80;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2.2;
const READABLE_ZOOM = 0.85;
const DEFAULT_SHOW_MODE = "ALL_FIELDS";
const DEFAULT_VIEW_MODE = "diff";
const SHOW_MODE_OPTIONS = [
  { value: "ALL_FIELDS", label: "All fields" },
  { value: "KEY_ONLY", label: "Keys only" },
  { value: "TABLE_NAME", label: "Names only" },
];

const elements = {
  title: document.getElementById("erd-title"),
  kind: document.getElementById("erd-kind"),
  kindLabel: document.getElementById("erd-kind-label"),
  revision: document.getElementById("revision"),
  search: document.getElementById("search"),
  tablesButton: document.getElementById("tables-button"),
  tablesMenu: document.getElementById("tables-menu"),
  tableSummary: document.getElementById("table-count-summary"),
  toggleAllTables: document.getElementById("toggle-all-tables"),
  tableList: document.getElementById("table-list"),
  canvas: document.getElementById("canvas"),
  world: document.getElementById("world"),
  edges: document.getElementById("edges"),
  nodes: document.getElementById("nodes"),
  details: document.getElementById("details"),
  emptyState: document.getElementById("empty-state"),
  status: document.getElementById("status"),
  zoomIn: document.getElementById("zoom-in"),
  zoomOut: document.getElementById("zoom-out"),
  zoomLabel: document.getElementById("zoom-label"),
  fitView: document.getElementById("fit-view"),
  showMode: document.getElementById("show-mode"),
  viewModeControl: document.getElementById("view-mode-control"),
  viewModeCurrent: document.getElementById("view-mode-current"),
  viewModeDiff: document.getElementById("view-mode-diff"),
  copyLink: document.getElementById("copy-link"),
  reload: document.getElementById("reload"),
};

let schema;
let diffViewSchema;
let currentViewSchema;
let diffMetadata;
let erdDiff;
let layout;
let selectedTable;
let searchText = "";
let viewport = { x: 32, y: 32, z: 1 };
let hasZoomFromHash = false;
let userAdjustedViewport = false;
let hashUpdatesDisabled = false;
let showMode = DEFAULT_SHOW_MODE;
let activeCardDrag;
let activeCanvasPan;
let activeViewportAnimation;
let suppressNextCanvasClick = false;
let viewMode = DEFAULT_VIEW_MODE;
const manualNodePositions = new Map();
const hiddenTableNames = new Set();
let diffIndex = new Map();
let tableDiffIndex = new Map();

const DIFF_LABELS = {
  added: "Added",
  changed: "Changed",
  removed: "Removed",
};

const DIFF_MARKS = {
  added: "+",
  changed: "~",
  removed: "-",
};

const DIFF_ACTION_RANK = {
  added: 2,
  changed: 1,
  removed: 3,
};

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function tableByName(name) {
  return schema?.tables.find((table) => table.name === name);
}

function strongestDiffAction(current, next) {
  if (!current) return next;
  if (!next) return current;
  return DIFF_ACTION_RANK[next] > DIFF_ACTION_RANK[current] ? next : current;
}

function diffKey(entity, path) {
  return `${entity}:${path}`;
}

function diffChange(entity, path) {
  return diffIndex.get(diffKey(entity, path));
}

function setTableDiffAction(tableName, action) {
  if (!tableName || !action) return;
  tableDiffIndex.set(tableName, strongestDiffAction(tableDiffIndex.get(tableName), action));
}

function tableNameFromEntityPath(path) {
  return path.split(".")[0];
}

function tableNamesFromRelationChange(change) {
  const relation = schema?.relations.find((item) => item.name === change.path);
  if (relation) return [relation.sourceTable, relation.targetTable];

  const [source, target] = change.path.split("->");
  return [tableNameFromEntityPath(source || ""), tableNameFromEntityPath(target || "")].filter(
    Boolean,
  );
}

function setDiff(nextDiff) {
  erdDiff = nextDiff;
  diffIndex = new Map();
  tableDiffIndex = new Map();
  if (!nextDiff?.changes) return;

  for (const change of nextDiff.changes) {
    diffIndex.set(diffKey(change.entity, change.path), change);
    if (change.entity === "table") {
      setTableDiffAction(change.path, change.action);
      continue;
    }
    if (change.entity === "column" || change.entity === "index") {
      setTableDiffAction(tableNameFromEntityPath(change.path), "changed");
      continue;
    }
    if (change.entity === "relation") {
      for (const tableName of tableNamesFromRelationChange(change)) {
        setTableDiffAction(tableName, "changed");
      }
    }
  }
}

function diffClass(action) {
  return action ? `is-diff-${action}` : "";
}

function diffBadge(action, detail) {
  if (!action) return "";
  const title = detail ? `${DIFF_LABELS[action]}: ${detail}` : DIFF_LABELS[action];
  return `<span class="diff-badge diff-badge-${action}" title="${escapeHtml(title)}">${DIFF_MARKS[action]}</span>`;
}

const DIFF_TONES = {
  added: "ok",
  changed: "warn",
  removed: "error",
};

function diffWord(action, detail) {
  if (!action) return "";
  const title = detail ? `${DIFF_LABELS[action]}: ${detail}` : DIFF_LABELS[action];
  return `<span class="studio-state studio-state--${DIFF_TONES[action]}" title="${escapeHtml(title)}">${DIFF_LABELS[action]}</span>`;
}

function tableDiffChange(tableName) {
  return diffChange("table", tableName);
}

function tableDiffAction(tableName) {
  return tableDiffIndex.get(tableName);
}

function columnDiffChange(tableName, columnName) {
  return diffChange("column", `${tableName}.${columnName}`);
}

function indexDiffChange(tableName, indexName) {
  return diffChange("index", `${tableName}.${indexName}`);
}

function relationDiffChange(relation) {
  return diffChange("relation", relation.name);
}

function relationDiffAction(relation) {
  return relationDiffChange(relation)?.action;
}

function showModeOption(value) {
  return SHOW_MODE_OPTIONS.find((option) => option.value === value);
}

function isTableHidden(tableName) {
  return hiddenTableNames.has(tableName);
}

function visibleTables() {
  return schema.tables.filter((table) => !isTableHidden(table.name));
}

function visibleTableNames() {
  return visibleTables().map((table) => table.name);
}

function readHashState() {
  const params = new URLSearchParams(location.hash.slice(1));
  selectedTable = params.get("table") || undefined;
  const nextShowMode = params.get("show");
  if (showModeOption(nextShowMode)) {
    showMode = nextShowMode;
  }
  const nextViewMode = params.get("view");
  if (nextViewMode === "current" || nextViewMode === "diff") {
    viewMode = nextViewMode;
  }
  hiddenTableNames.clear();
  for (const tableName of (params.get("hidden") || "").split(",")) {
    if (tableName) hiddenTableNames.add(tableName);
  }
  const z = Number(params.get("z"));
  if (params.has("z") && Number.isFinite(z)) {
    viewport = { ...viewport, z: clamp(z, MIN_ZOOM, MAX_ZOOM) };
    hasZoomFromHash = true;
  }
}

function writeHashState() {
  if (hashUpdatesDisabled) return;
  const params = new URLSearchParams();
  if (selectedTable) params.set("table", selectedTable);
  if (showMode !== DEFAULT_SHOW_MODE) params.set("show", showMode);
  if (hiddenTableNames.size > 0) {
    params.set("hidden", [...hiddenTableNames].toSorted((a, b) => a.localeCompare(b)).join(","));
  }
  if (canSwitchViewMode() && viewMode !== DEFAULT_VIEW_MODE) {
    params.set("view", viewMode);
  }
  params.set("z", viewport.z.toFixed(3));
  try {
    history.replaceState(null, "", `#${params.toString()}`);
  } catch {
    // Disable further hash writes once they fail (e.g. sandboxed artifact
    // preview) so panning/zooming does not throw on every frame.
    hashUpdatesDisabled = true;
  }
}

const SCHEMA_BLOCK_PATTERN =
  /<script type="application\/json" id="erd-schema">([\s\S]*?)<\/script>/;
const LOAD_ERROR_BLOCK_PATTERN =
  /<script type="application\/json" id="erd-load-error">([\s\S]*?)<\/script>/;

function embeddedJson(id) {
  if (typeof document === "undefined") return undefined;
  const element = document.getElementById(id);
  if (!element) return undefined;
  try {
    return JSON.parse(element.textContent);
  } catch {
    return undefined;
  }
}

// Read the schema from the embedded `#erd-schema` data block in the current
// document (the viewer is always a self-contained HTML).
function embeddedSchema() {
  return embeddedJson("erd-schema");
}

function embeddedDiff() {
  return embeddedJson("erd-diff");
}

function embeddedCurrentSchema() {
  return embeddedJson("erd-current-schema");
}

const relationKindByType = embeddedJson("erd-relation-kinds");

// Studio adds the Data flow tab's address and the reload address when it mounts the viewer.
const studioLinks = embeddedJson("erd-studio-links") ?? {};
const loadError = embeddedJson("erd-load-error");

function dataFlowHref(table) {
  if (!studioLinks.dataFlow || !schema?.namespace) return undefined;
  const params = new URLSearchParams({ table: `${schema.namespace}/${table.name}` });
  return `${studioLinks.dataFlow}#${params.toString()}`;
}

function dbIcon() {
  return `<svg class="db-icon" viewBox="0 0 16 16" aria-hidden="true"><ellipse cx="8" cy="4" rx="5" ry="2"></ellipse><path d="M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.2 2 5 2s5-.9 5-2"></path></svg>`;
}

function externalIcon() {
  return `<svg class="external-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M9 2.5h4.5V7M13.5 2.5L7.5 8.5M12 9.5v3.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.5"></path></svg>`;
}

// Re-fetch the served HTML and extract its embedded schema. Used by watch mode
// to pick up rebuilds without a separate schema.json, and by Reload schema.
async function fetchServedSchema(url = `./?t=${Date.now()}`) {
  const response = await fetch(url, { cache: "no-store" });
  const html = await response.text();
  if (!response.ok) {
    const failure = LOAD_ERROR_BLOCK_PATTERN.exec(html);
    throw new Error(failure ? JSON.parse(failure[1]) : `Failed to load ERD (${response.status})`);
  }
  const match = SCHEMA_BLOCK_PATTERN.exec(html);
  if (!match) {
    throw new Error("ERD schema block not found.");
  }
  return JSON.parse(match[1]);
}

function isKeyColumn(column) {
  return Boolean(column.primaryKey || column.unique || column.index || column.relation);
}

function columnsForShowMode(table) {
  if (showMode === "ALL_FIELDS") return table.columns;
  if (showMode === "KEY_ONLY") return table.columns.filter(isKeyColumn);
  return [];
}

function cardHeight(table) {
  const fieldCount = columnsForShowMode(table).length;
  return (
    TABLE_HEIGHT +
    (fieldCount > 0 ? FIELD_SECTION_BORDER_HEIGHT : 0) +
    fieldCount * FIELD_ROW_HEIGHT
  );
}

function computeRanks(tables, relations) {
  const ranks = new Map(tables.map((table) => [table.name, 0]));
  for (let i = 0; i < tables.length; i += 1) {
    let changed = false;
    for (const relation of relations) {
      const targetRank = ranks.get(relation.targetTable) ?? 0;
      const sourceRank = ranks.get(relation.sourceTable) ?? 0;
      if (sourceRank <= targetRank && relation.sourceTable !== relation.targetTable) {
        ranks.set(relation.sourceTable, targetRank + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return ranks;
}

function computeLayout(nextSchema) {
  const tables = nextSchema.tables.toSorted((a, b) => a.name.localeCompare(b.name));
  const ranks = computeRanks(tables, nextSchema.relations);
  const layers = new Map();
  for (const table of tables) {
    const rank = ranks.get(table.name) ?? 0;
    if (!layers.has(rank)) layers.set(rank, []);
    layers.get(rank).push(table);
  }

  const nodes = new Map();
  for (const rank of [...layers.keys()].toSorted((a, b) => a - b)) {
    const layerTables = layers.get(rank).toSorted((a, b) => a.name.localeCompare(b.name));
    let y = 0;
    for (const table of layerTables) {
      const height = cardHeight(table);
      const x = rank * (TABLE_WIDTH + X_GAP);
      nodes.set(table.name, { x, y, width: TABLE_WIDTH, height });
      y += height + Y_GAP;
    }
  }

  return {
    nodes,
    ...layoutBounds(nodes),
  };
}

function layoutBounds(nodes, tableNames) {
  const includedNames = tableNames ? new Set(tableNames) : undefined;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [tableName, node] of nodes) {
    if (includedNames && !includedNames.has(tableName)) continue;
    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
    maxX = Math.max(maxX, node.x + node.width);
    maxY = Math.max(maxY, node.y + node.height);
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return { x: 0, y: 0, width: TABLE_WIDTH, height: TABLE_HEIGHT };
  }

  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function visibleLayoutBounds() {
  return layoutBounds(layout.nodes, visibleTableNames());
}

function applyManualNodePositions() {
  for (const [tableName, position] of manualNodePositions) {
    const node = layout.nodes.get(tableName);
    if (node) {
      node.x = position.x;
      node.y = position.y;
    }
  }
  Object.assign(layout, layoutBounds(layout.nodes));
}

function isTableRelatedToSelection(tableName) {
  if (!selectedTable) return true;
  if (tableName === selectedTable) return true;
  return schema.relations.some(
    (relation) =>
      (relation.sourceTable === selectedTable && relation.targetTable === tableName) ||
      (relation.targetTable === selectedTable && relation.sourceTable === tableName),
  );
}

function columnMatchesSearch(column) {
  return Boolean(searchText) && column.name.toLowerCase().includes(searchText.toLowerCase());
}

function matchesSearch(table) {
  if (!searchText) return true;
  const needle = searchText.toLowerCase();
  return (
    table.name.toLowerCase().includes(needle) ||
    table.columns.some((column) => column.name.toLowerCase().includes(needle))
  );
}

function eyeIcon(hidden) {
  if (hidden) {
    return `
      <svg class="eye-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M3 3l18 18"></path>
        <path d="M10.6 10.6a2 2 0 0 0 2.8 2.8"></path>
        <path d="M8.4 5.6A9.3 9.3 0 0 1 12 5c5 0 8.4 4.1 9.5 6.2a2 2 0 0 1 0 1.6 14.3 14.3 0 0 1-2.7 3.5"></path>
        <path d="M6.1 6.9a14.7 14.7 0 0 0-3.6 4.3 2 2 0 0 0 0 1.6C3.6 14.9 7 19 12 19a9.8 9.8 0 0 0 4-.8"></path>
      </svg>
    `;
  }

  return `
    <svg class="eye-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M2.5 11.2C3.6 9.1 7 5 12 5s8.4 4.1 9.5 6.2a2 2 0 0 1 0 1.6C20.4 14.9 17 19 12 19s-8.4-4.1-9.5-6.2a2 2 0 0 1 0-1.6Z"></path>
      <circle cx="12" cy="12" r="3"></circle>
    </svg>
  `;
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function renderHeader() {
  elements.title.textContent = erdDiff ? "ERD diff" : "ERD";
  elements.kind.hidden = false;
  elements.kindLabel.textContent = `TailorDB · ${schema.namespace}`;
  elements.kind.title = elements.kindLabel.textContent;
  const counts = `${plural(schema.tables.length, "table")}, ${plural(schema.relations.length, "relation")}`;
  elements.revision.textContent = erdDiff
    ? `${counts} · ${erdDiff.summary.added} added, ${erdDiff.summary.changed} changed, ${erdDiff.summary.removed} removed`
    : counts;
  const visibleCount = visibleTables().length;
  elements.tableSummary.textContent =
    visibleCount === schema.tables.length
      ? String(schema.tables.length)
      : `${visibleCount}/${schema.tables.length}`;
  const allTablesHidden = schema.tables.length > 0 && visibleCount === 0;
  const allTableVisibilityLabel = allTablesHidden ? "Show all tables" : "Hide all tables";
  elements.toggleAllTables.disabled = schema.tables.length === 0;
  elements.toggleAllTables.innerHTML = eyeIcon(allTablesHidden);
  elements.toggleAllTables.setAttribute("aria-label", allTableVisibilityLabel);
  elements.toggleAllTables.title = allTableVisibilityLabel;
}

function focusedTableListControl() {
  const active = document.activeElement;
  if (!active || !elements.tableList.contains(active)) return undefined;
  return { table: active.dataset.table, className: active.classList[0] };
}

function renderTableList() {
  const focused = focusedTableListControl();
  const tables = schema.tables.filter(matchesSearch);
  elements.tableList.innerHTML = tables
    .map((table) => {
      const hidden = isTableHidden(table.name);
      const visibilityLabel = hidden ? "Show" : "Hide";
      const change = tableDiffChange(table.name);
      const action = tableDiffAction(table.name);
      return `
          <div class="table-list-row ${hidden ? "is-hidden" : ""} ${diffClass(action)}">
            <button
              type="button"
              class="table-select"
              data-table="${escapeHtml(table.name)}"
              aria-current="${table.name === selectedTable}"
            >
              ${dbIcon()}
              <span class="table-list-label">
                <span class="table-list-name">${escapeHtml(table.name)}</span>
                ${diffWord(action, change?.detail)}
              </span>
            </button>
            <button
              type="button"
              class="table-visibility-toggle"
              data-table="${escapeHtml(table.name)}"
              aria-label="${visibilityLabel} table ${escapeHtml(table.name)}"
              title="${visibilityLabel}"
            >
              ${eyeIcon(hidden)}
            </button>
          </div>
      `;
    })
    .join("");
  if (tables.length === 0) {
    elements.tableList.innerHTML = `<p class="table-list-empty">No table matches the search.</p>`;
  }
  if (focused) {
    [...elements.tableList.querySelectorAll(`.${focused.className}`)]
      .find((button) => button.dataset.table === focused.table)
      ?.focus();
  }

  elements.tableList.querySelectorAll(".table-select").forEach((button) => {
    button.addEventListener("click", () => {
      setTablesMenuOpen(false, { restoreFocus: true });
      if (button.dataset.table !== selectedTable) selectTable(button.dataset.table);
    });
  });
  elements.tableList.querySelectorAll(".table-visibility-toggle").forEach((button) => {
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleTableVisibility(button.dataset.table);
    });
  });
}

function tableFieldRows(table) {
  const columns = columnsForShowMode(table);
  if (columns.length === 0) return "";

  return `
    <div class="table-fields">
      ${columns
        .map((column) => {
          const change = columnDiffChange(table.name, column.name);
          const action = change?.action;
          return `
            <div class="table-field ${isKeyColumn(column) ? "is-key" : ""} ${columnMatchesSearch(column) ? "is-match" : ""} ${diffClass(action)}">
              <span class="field-name">
                <span class="field-name-text" title="${escapeHtml(column.name)}">${escapeHtml(column.name)}</span>
                ${diffBadge(action, change?.detail)}
              </span>
              <span class="field-type" title="${escapeHtml(column.type)}${column.array ? "[]" : ""}"
                >${escapeHtml(column.type)}${column.array ? "[]" : ""}</span
              >
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

function renderNodes() {
  elements.nodes.innerHTML = schema.tables
    .filter((table) => !isTableHidden(table.name))
    .map((table) => {
      const node = layout.nodes.get(table.name);
      const related = isTableRelatedToSelection(table.name);
      const muted = !matchesSearch(table) || !related;
      const change = tableDiffChange(table.name);
      const action = tableDiffAction(table.name);
      return `
        <button
          type="button"
          class="table-card ${table.name === selectedTable ? "is-selected" : ""} ${related ? "is-related" : ""} ${muted ? "is-muted" : ""} ${diffClass(action)}"
          data-table="${escapeHtml(table.name)}"
          aria-label="Focus table ${escapeHtml(table.name)}"
          aria-pressed="${table.name === selectedTable}"
          style="left: ${node.x}px; top: ${node.y}px; height: ${node.height}px"
        >
          <div class="table-head">
            <span class="table-head-icon">${dbIcon()}</span>
            <div class="table-name-wrap">
              <div class="table-name" title="${escapeHtml(table.name)}">${escapeHtml(table.name)}</div>
              ${diffBadge(action, change?.detail)}
            </div>
          </div>
          ${tableFieldRows(table)}
        </button>
      `;
    })
    .join("");

  elements.nodes.querySelectorAll(".table-card").forEach(wireTableCard);
}

function wireTableCard(card) {
  card.addEventListener("click", (event) => {
    event.stopPropagation();
    suppressNextCanvasClick = false;
    if (card.dataset.dragged === "true") {
      event.preventDefault();
      card.dataset.dragged = "false";
      return;
    }
    selectTable(card.dataset.table);
  });

  card.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    cancelViewportAnimation();
    const tableName = card.dataset.table;
    const node = layout.nodes.get(tableName);
    if (!node) return;

    activeCardDrag = {
      card,
      moved: false,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startX: node.x,
      startY: node.y,
      tableName,
    };
    card.setPointerCapture(event.pointerId);
  });

  card.addEventListener("pointermove", (event) => {
    if (!activeCardDrag || activeCardDrag.pointerId !== event.pointerId) return;

    const screenDeltaX = event.clientX - activeCardDrag.startClientX;
    const screenDeltaY = event.clientY - activeCardDrag.startClientY;
    if (!activeCardDrag.moved && Math.hypot(screenDeltaX, screenDeltaY) < DRAG_THRESHOLD) {
      return;
    }

    event.preventDefault();
    activeCardDrag.moved = true;
    activeCardDrag.card.classList.add("is-dragging");
    moveTableCard(
      activeCardDrag.tableName,
      activeCardDrag.card,
      activeCardDrag.startX + screenDeltaX / viewport.z,
      activeCardDrag.startY + screenDeltaY / viewport.z,
    );
  });

  card.addEventListener("pointerup", finishCardDrag);
  card.addEventListener("pointercancel", finishCardDrag);
}

function moveTableCard(tableName, card, x, y) {
  const node = layout.nodes.get(tableName);
  if (!node) return;

  userAdjustedViewport = true;
  node.x = Math.round(x);
  node.y = Math.round(y);
  manualNodePositions.set(tableName, { x: node.x, y: node.y });
  Object.assign(layout, layoutBounds(layout.nodes));
  card.style.left = `${node.x}px`;
  card.style.top = `${node.y}px`;
  renderEdges();
}

function finishCardDrag(event) {
  if (!activeCardDrag || activeCardDrag.pointerId !== event.pointerId) return;

  if (activeCardDrag.card.hasPointerCapture(event.pointerId)) {
    activeCardDrag.card.releasePointerCapture(event.pointerId);
  }
  activeCardDrag.card.classList.remove("is-dragging");
  if (activeCardDrag.moved) {
    event.preventDefault();
    activeCardDrag.card.dataset.dragged = "true";
    selectedTable = activeCardDrag.tableName;
    activeCardDrag = undefined;
    renderAll({ center: false });
    return;
  }

  activeCardDrag = undefined;
}

function edgeGeometry(source, target) {
  const sourceRight = source.x < target.x;
  const direction = sourceRight ? 1 : -1;
  const sourceNodeX = sourceRight ? source.x + source.width : source.x;
  const targetNodeX = sourceRight ? target.x : target.x + target.width;
  const sy = source.y + source.height / 2;
  const ty = target.y + target.height / 2;
  const sx = sourceNodeX + direction * CARDINALITY_MARKER_WIDTH;
  const tx = targetNodeX - direction * CARDINALITY_MARKER_WIDTH;
  const bend = Math.max(80, Math.abs(tx - sx) * 0.45);
  const c1x = sx + (sourceRight ? bend : -bend);
  const c2x = tx + (sourceRight ? -bend : bend);
  return {
    d: `M ${sx} ${sy} C ${c1x} ${sy}, ${c2x} ${ty}, ${tx} ${ty}`,
    sourceNodePoint: { x: sourceNodeX, y: sy },
    targetNodePoint: { x: targetNodeX, y: ty },
    sourceRight,
  };
}

function sourceColumnForRelation(relation) {
  const table = tableByName(relation.sourceTable);
  const sourceColumn = relation.sourceColumns[0];
  return table?.columns.find((column) => column.name === sourceColumn);
}

function relationCardinality(relation) {
  const sourceColumn = sourceColumnForRelation(relation);
  const relationKind = relationKindByType[relation.relationType] ?? "foreignKey";
  const sourceMultiple =
    relationKind === "n-1" ||
    relationKind === "keyOnly" ||
    (relationKind === "foreignKey" && sourceColumn?.unique !== true);
  const targetMultiple = relationKind === "keyOnly" && sourceColumn?.array === true;

  return {
    source: { min: 0, max: sourceMultiple ? "n" : 1 },
    target: { min: relation.required ? 1 : 0, max: targetMultiple ? "n" : 1 },
  };
}

function oneMarker(x, y) {
  return `
    <line x1="${x}" y1="${y - CARDINALITY_ONE_HALF}" x2="${x}" y2="${y + CARDINALITY_ONE_HALF}"></line>
  `;
}

function cardinalityMarker(cardinality, point, sideSign, selected, action) {
  const crowFootTip = CROW_FOOT_TIP_OFFSET;
  const crowFootJoin = CROW_FOOT_JOIN_OFFSET;
  const outer = CARDINALITY_OUTER_OFFSET;
  const markerEndX = point.x + sideSign * CARDINALITY_MARKER_WIDTH;
  const parts = [
    `<line class="edge-cardinality-line" x1="${point.x}" y1="${point.y}" x2="${markerEndX}" y2="${point.y}"></line>`,
  ];

  if (cardinality.max === "n") {
    const baseX = point.x + sideSign * crowFootJoin;
    const endX = point.x + sideSign * crowFootTip;
    parts.push(`
      <line x1="${baseX}" y1="${point.y}" x2="${endX}" y2="${point.y - CROW_FOOT_SPREAD}"></line>
      <line x1="${baseX}" y1="${point.y}" x2="${endX}" y2="${point.y + CROW_FOOT_SPREAD}"></line>
    `);
    if (cardinality.min === 0) {
      parts.push(
        `<circle cx="${point.x + sideSign * outer}" cy="${point.y}" r="${CARDINALITY_CIRCLE_RADIUS}"></circle>`,
      );
    } else {
      parts.push(oneMarker(point.x + sideSign * outer, point.y));
    }
  } else {
    parts.push(oneMarker(point.x + sideSign * crowFootJoin, point.y));
    if (cardinality.min === 0) {
      parts.push(
        `<circle cx="${point.x + sideSign * outer}" cy="${point.y}" r="${CARDINALITY_CIRCLE_RADIUS}"></circle>`,
      );
    } else {
      parts.push(oneMarker(point.x + sideSign * outer, point.y));
    }
  }

  return `
    <g class="edge-cardinality ${selected ? "is-selected" : ""} ${diffClass(action)}">
      ${parts.join("")}
    </g>
  `;
}

function renderEdges() {
  const bounds = visibleLayoutBounds();
  elements.edges.setAttribute("width", String(bounds.width + 400));
  elements.edges.setAttribute("height", String(bounds.height + 400));
  elements.edges.innerHTML = schema.relations
    .map((relation) => {
      if (isTableHidden(relation.sourceTable) || isTableHidden(relation.targetTable)) return "";
      const source = layout.nodes.get(relation.sourceTable);
      const target = layout.nodes.get(relation.targetTable);
      if (!source || !target) return "";
      const selected =
        relation.sourceTable === selectedTable || relation.targetTable === selectedTable;
      const geometry = edgeGeometry(source, target);
      const cardinality = relationCardinality(relation);
      const direction = geometry.sourceRight ? 1 : -1;
      const action = relationDiffAction(relation);
      return `
          <path class="edge ${selected ? "is-selected" : ""} ${diffClass(action)}" d="${geometry.d}"></path>
          ${cardinalityMarker(cardinality.source, geometry.sourceNodePoint, direction, selected, action)}
          ${cardinalityMarker(cardinality.target, geometry.targetNodePoint, -direction, selected, action)}
        `;
    })
    .join("");
}

function detailRow({ name, value = "", sub = [], action, change, selectTable }) {
  const subLines = [...sub, change?.detail].filter(Boolean);
  const tag = selectTable ? "button" : "div";
  const attrs = selectTable ? ` type="button" data-select-table="${escapeHtml(selectTable)}"` : "";
  return `<li class="${diffClass(action)}">
    <${tag} class="studio-row"${attrs}>
      <span class="studio-row-name">${escapeHtml(name)}</span>
      <span class="studio-row-value">${diffWord(action, change?.detail)}${value ? `<code class="studio-path">${escapeHtml(value)}</code>` : ""}</span>
      ${subLines.map((line) => `<span class="studio-row-sub">${escapeHtml(line)}</span>`).join("")}
    </${tag}>
  </li>`;
}

function detailSection(title, count, body) {
  return `<section class="studio-section">
    <h3>${escapeHtml(title)}${count === undefined ? "" : ` <span class="studio-count">${count}</span>`}</h3>
    ${body}
  </section>`;
}

function detailRows(rows, empty) {
  return rows.length
    ? `<ul class="studio-rows">${rows.join("")}</ul>`
    : `<p class="studio-empty">${escapeHtml(empty)}</p>`;
}

function relationSection(table, direction) {
  const relations = schema.relations.filter((relation) =>
    direction === "out" ? relation.sourceTable === table.name : relation.targetTable === table.name,
  );
  const rows = relations.map((relation) => {
    const other = direction === "out" ? relation.targetTable : relation.sourceTable;
    const change = relationDiffChange(relation);
    return detailRow({
      name: other,
      value: relation.sourceColumns.join(", "),
      action: change?.action,
      change,
      selectTable: tableByName(other) ? other : undefined,
    });
  });
  return detailSection(
    direction === "out" ? "References" : "Referenced by",
    relations.length,
    detailRows(
      rows,
      direction === "out"
        ? "This table references no other table."
        : "No table references this one.",
    ),
  );
}

function fieldAttributes(column) {
  const attributes = [];
  if (column.primaryKey) attributes.push("primary");
  if (column.required) attributes.push("required");
  if (column.unique) attributes.push("unique");
  if (column.index) attributes.push("indexed");
  if (column.relation)
    attributes.push(`→ ${column.relation.targetTable}.${column.relation.targetColumn}`);
  if (column.validations)
    attributes.push(
      `${column.validations} ${column.validations === 1 ? "validation" : "validations"}`,
    );
  if (column.hooks?.create) attributes.push("create hook");
  if (column.hooks?.update) attributes.push("update hook");
  const lines = [];
  if (column.description) lines.push(column.description);
  if (attributes.length) lines.push(attributes.join(" · "));
  if (column.enumValues?.length) lines.push(column.enumValues.join(" · "));
  return lines;
}

function renderOverview() {
  const pluginTables = schema.tables.filter((table) => table.source?.kind === "plugin").length;
  const facts = [
    ["Tables", `${schema.tables.length}${pluginTables ? ` · ${pluginTables} from plugins` : ""}`],
    ["Relations", String(schema.relations.length)],
  ];
  if (erdDiff) {
    facts.push(
      ["Added", String(erdDiff.summary.added)],
      ["Changed", String(erdDiff.summary.changed)],
      ["Removed", String(erdDiff.summary.removed)],
      ["Revisions", `${erdDiff.baseRevision} → ${erdDiff.headRevision}`],
    );
  } else {
    facts.push(["Revision", schema.revision]);
  }
  return `
    <div class="studio-ident erd-ident">
      <span class="erd-ident-icon">${dbIcon()}</span>
      <div class="erd-ident-text">
        <h2 class="studio-name">${escapeHtml(schema.namespace)}</h2>
        <p class="erd-ident-kind">TailorDB</p>
      </div>
    </div>
    <p class="studio-desc erd-hint">Select a table to see its fields and references.</p>
    <section class="studio-section">
      <dl class="studio-facts">
        ${facts.map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`).join("")}
      </dl>
    </section>
  `;
}

function renderDetails() {
  const table = selectedTable ? tableByName(selectedTable) : undefined;
  elements.details.hidden = false;
  if (!table) {
    elements.details.innerHTML = renderOverview();
    return;
  }

  const tableChange = tableDiffChange(table.name);
  const tableAction = tableDiffAction(table.name);
  const facts = [
    ["Plural", table.pluralForm],
    ["Fields", String(table.columns.length)],
  ];
  if (table.source?.kind === "plugin") {
    facts.push([
      "Source",
      `${table.source.pluginId}${table.source.generatedTypeKind ? ` · ${table.source.generatedTypeKind}` : ""}`,
    ]);
  }
  const fieldRows = table.columns.map((column) => {
    const change = columnDiffChange(table.name, column.name);
    return detailRow({
      name: column.name,
      value: `${column.type}${column.array ? "[]" : ""}`,
      sub: fieldAttributes(column),
      action: change?.action,
      change,
    });
  });
  const indexRows = table.indexes.map((index) => {
    const change = indexDiffChange(table.name, index.name);
    return detailRow({
      name: index.name,
      value: index.fields.join(", "),
      sub: index.unique ? ["unique"] : [],
      action: change?.action,
      change,
    });
  });
  const flowHref = dataFlowHref(table);
  const descriptions = [table.description, tableChange?.detail].filter(Boolean);
  elements.details.innerHTML = `
    <div class="studio-ident erd-ident">
      <span class="erd-ident-icon">${dbIcon()}</span>
      <div class="erd-ident-text">
        <h2 class="studio-name" title="${escapeHtml(table.name)}">${escapeHtml(table.name)}</h2>
        <p class="erd-ident-kind">Table ${diffWord(tableAction, tableChange?.detail)}</p>
      </div>
      ${flowHref ? `<a class="studio-button" href="${escapeHtml(flowHref)}" target="_top">Data flow${externalIcon()}</a>` : ""}
    </div>
    ${descriptions.length ? `<section class="studio-section erd-descriptions">${descriptions.map((text) => `<p class="studio-desc">${escapeHtml(text)}</p>`).join("")}</section>` : ""}
    <section class="studio-section">
      <dl class="studio-facts">
        ${facts.map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`).join("")}
      </dl>
    </section>
    ${relationSection(table, "out")}
    ${relationSection(table, "in")}
    ${detailSection("Fields", table.columns.length, detailRows(fieldRows, "This table has no fields."))}
    ${table.indexes.length ? detailSection("Indexes", table.indexes.length, detailRows(indexRows, "")) : ""}
  `;
  elements.details.querySelectorAll("[data-select-table]").forEach((button) => {
    button.addEventListener("click", () => {
      if (button.dataset.selectTable !== selectedTable) selectTable(button.dataset.selectTable);
    });
  });
}

function renderShowModeControls() {
  if (!elements.showMode.childElementCount) {
    elements.showMode.innerHTML = SHOW_MODE_OPTIONS.map(
      (option) =>
        `<button type="button" data-show-mode="${option.value}">${escapeHtml(option.label)}</button>`,
    ).join("");
    elements.showMode.querySelectorAll("button").forEach((button) => {
      button.addEventListener("click", () => setShowMode(button.dataset.showMode));
    });
  }
  elements.showMode.querySelectorAll("button").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.showMode === showMode));
  });
}

function canSwitchViewMode() {
  return Boolean(diffViewSchema && currentViewSchema && diffMetadata);
}

function renderViewModeControls() {
  const enabled = canSwitchViewMode();
  elements.viewModeControl.hidden = !enabled;
  if (!enabled) return;

  elements.viewModeCurrent.setAttribute("aria-pressed", String(viewMode === "current"));
  elements.viewModeDiff.setAttribute("aria-pressed", String(viewMode === "diff"));
}

function activateViewMode(nextViewMode) {
  if (nextViewMode === "current" && canSwitchViewMode()) {
    viewMode = "current";
    schema = currentViewSchema;
    setDiff(undefined);
    return;
  }

  viewMode = DEFAULT_VIEW_MODE;
  schema = diffViewSchema;
  setDiff(diffMetadata);
}

function setViewMode(nextViewMode) {
  if (!canSwitchViewMode() || nextViewMode === viewMode) return;

  activateViewMode(nextViewMode);
  if (selectedTable && !tableByName(selectedTable)) {
    selectedTable = undefined;
  }
  clearSelectionIfHidden();
  renderAll({ center: false });
}

function setTablesMenuOpen(open, options = {}) {
  const wasOpen = !elements.tablesMenu.hidden;
  elements.tablesButton.setAttribute("aria-expanded", String(open));
  elements.tablesMenu.hidden = !open;
  if (open) {
    (
      elements.tableList.querySelector('.table-select[aria-current="true"]') ??
      elements.tableList.querySelector(".table-select") ??
      elements.toggleAllTables
    ).focus();
  } else if (wasOpen && options.restoreFocus) {
    elements.tablesButton.focus();
  }
}

function setShowMode(nextShowMode) {
  if (!showModeOption(nextShowMode) || showMode === nextShowMode) return;

  showMode = nextShowMode;
  renderAll({ center: false });
}

function toggleTableVisibility(tableName) {
  if (!tableName) return;
  if (hiddenTableNames.has(tableName)) {
    hiddenTableNames.delete(tableName);
  } else {
    hiddenTableNames.add(tableName);
  }
  clearSelectionIfHidden();
  renderAll({ center: false });
}

function setAllTableVisibility(hidden) {
  if (!schema) return;
  hiddenTableNames.clear();
  if (hidden) {
    for (const table of schema.tables) {
      hiddenTableNames.add(table.name);
    }
  }
  clearSelectionIfHidden();
  renderAll({ center: false });
}

function clearSelectionIfHidden() {
  if (selectedTable && isTableHidden(selectedTable)) {
    selectedTable = undefined;
  }
}

function toggleAllTableVisibility() {
  if (!schema) return;
  setAllTableVisibility(visibleTables().length > 0);
}

function cancelViewportAnimation() {
  if (!activeViewportAnimation) return;
  cancelAnimationFrame(activeViewportAnimation.frame);
  activeViewportAnimation = undefined;
}

function easeOutCubic(value) {
  return 1 - (1 - value) ** 3;
}

function animateViewportTo(targetViewport) {
  cancelViewportAnimation();
  const startViewport = { ...viewport };
  const duration = 360;
  let startedAt;

  activeViewportAnimation = { frame: undefined };
  const step = () => {
    const now = Date.now();
    startedAt ??= now;
    const progress = clamp((now - startedAt) / duration, 0, 1);
    const eased = easeOutCubic(progress);
    viewport = {
      x: startViewport.x + (targetViewport.x - startViewport.x) * eased,
      y: startViewport.y + (targetViewport.y - startViewport.y) * eased,
      z: startViewport.z + (targetViewport.z - startViewport.z) * eased,
    };
    applyTransform();

    if (progress < 1) {
      activeViewportAnimation.frame = requestAnimationFrame(step);
      return;
    }

    viewport = targetViewport;
    activeViewportAnimation = undefined;
    applyTransform();
  };

  activeViewportAnimation.frame = requestAnimationFrame(step);
}

function applyTransform() {
  elements.world.style.transform = `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.z})`;
  elements.canvas.style.backgroundPosition = `${viewport.x}px ${viewport.y}px`;
  elements.canvas.style.backgroundSize = `${Math.max(4, 22 * viewport.z)}px ${Math.max(4, 22 * viewport.z)}px`;
  elements.zoomLabel.textContent = `${Math.round(viewport.z * 100)}%`;
  writeHashState();
}

function centeredViewportForTable(tableName) {
  const node = layout?.nodes.get(tableName);
  if (!node || isTableHidden(tableName)) return;

  const rect = elements.canvas.getBoundingClientRect();
  return {
    ...viewport,
    x: Math.round(rect.width / 2 - (node.x + node.width / 2) * viewport.z),
    y: Math.round(rect.height / 2 - (node.y + node.height / 2) * viewport.z),
  };
}

function fitView() {
  cancelViewportAnimation();
  if (!layout || visibleTables().length === 0) return;
  const bounds = visibleLayoutBounds();
  const rect = elements.canvas.getBoundingClientRect();
  const scale = clamp(
    Math.min(
      (rect.width - FIT_PADDING) / Math.max(bounds.width, 1),
      (rect.height - FIT_PADDING) / Math.max(bounds.height, 1),
    ),
    MIN_ZOOM,
    1.2,
  );
  viewport = {
    z: scale,
    x: Math.round((rect.width - bounds.width * scale) / 2 - bounds.x * scale),
    y: Math.round((rect.height - bounds.height * scale) / 2 - bounds.y * scale),
  };
  applyTransform();
}

function openingView() {
  cancelViewportAnimation();
  if (!layout || visibleTables().length === 0) return;
  const bounds = visibleLayoutBounds();
  const rect = elements.canvas.getBoundingClientRect();
  const fitScale = Math.min(
    (rect.width - FIT_PADDING) / Math.max(bounds.width, 1),
    (rect.height - FIT_PADDING) / Math.max(bounds.height, 1),
  );
  if (fitScale >= READABLE_ZOOM) {
    fitView();
    return;
  }
  const z = READABLE_ZOOM;
  const pad = FIT_PADDING / 2;
  const width = bounds.width * z;
  viewport = {
    z,
    x: Math.round(
      width <= rect.width - FIT_PADDING
        ? (rect.width - width) / 2 - bounds.x * z
        : pad - bounds.x * z,
    ),
    y: Math.round(pad - bounds.y * z),
  };
  applyTransform();
}

function centerVisibleBounds() {
  if (!layout || visibleTables().length === 0) return;
  const bounds = visibleLayoutBounds();
  const rect = elements.canvas.getBoundingClientRect();
  viewport = {
    z: viewport.z,
    x: Math.round((rect.width - bounds.width * viewport.z) / 2 - bounds.x * viewport.z),
    y: Math.round((rect.height - bounds.height * viewport.z) / 2 - bounds.y * viewport.z),
  };
  applyTransform();
}

// Determine the on-load viewport from URL state: focus the selected table, fall
// back to the persisted zoom, and otherwise fit the whole diagram. Pan offsets
// are intentionally not persisted in the URL.
function applyInitialView() {
  if (selectedTable && !isTableHidden(selectedTable)) {
    const nextViewport = centeredViewportForTable(selectedTable);
    if (nextViewport) {
      cancelViewportAnimation();
      viewport = nextViewport;
      applyTransform();
      return;
    }
  }
  if (hasZoomFromHash) {
    centerVisibleBounds();
    return;
  }
  openingView();
}

function renderAll(options = {}) {
  layout = computeLayout(schema);
  applyManualNodePositions();
  elements.emptyState.textContent =
    schema.tables.length === 0 ? "No TailorDB tables found." : "No visible tables.";
  elements.emptyState.hidden = visibleTables().length > 0;
  renderHeader();
  renderTableList();
  renderShowModeControls();
  renderViewModeControls();
  renderEdges();
  renderNodes();
  renderDetails();
  if (options.fit) {
    fitView();
    return;
  }
  if (options.center && selectedTable) {
    const nextViewport = centeredViewportForTable(selectedTable);
    if (nextViewport) {
      if (options.smooth) {
        animateViewportTo(nextViewport);
      } else {
        cancelViewportAnimation();
        viewport = nextViewport;
        applyTransform();
      }
      return;
    }
  }
  applyTransform();
}

function selectTable(tableName, options = {}) {
  if (!tableName) return;
  if (selectedTable === tableName) {
    selectedTable = undefined;
    renderAll({ center: false });
    return;
  }

  selectedTable = tableName;
  userAdjustedViewport = true;
  renderAll({ center: options.center !== false, smooth: options.smooth !== false });
}

function clearTableSelection() {
  if (!selectedTable) return;
  selectedTable = undefined;
  renderAll({ center: false });
}

function zoomAt(nextZoom, clientX, clientY) {
  cancelViewportAnimation();
  userAdjustedViewport = true;
  const rect = elements.canvas.getBoundingClientRect();
  const worldX = (clientX - rect.left - viewport.x) / viewport.z;
  const worldY = (clientY - rect.top - viewport.y) / viewport.z;
  const z = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
  viewport = {
    z,
    x: clientX - rect.left - worldX * z,
    y: clientY - rect.top - worldY * z,
  };
  applyTransform();
}

function panBy(deltaX, deltaY) {
  cancelViewportAnimation();
  userAdjustedViewport = true;
  viewport = {
    ...viewport,
    x: viewport.x - deltaX,
    y: viewport.y - deltaY,
  };
  applyTransform();
}

function startCanvasPan(event) {
  if (event.button !== 0 || event.target.closest("button, input")) return;
  cancelViewportAnimation();

  activeCanvasPan = {
    moved: false,
    pointerId: event.pointerId,
    startClientX: event.clientX,
    startClientY: event.clientY,
    startX: viewport.x,
    startY: viewport.y,
  };
  elements.canvas.setPointerCapture(event.pointerId);
}

function moveCanvasPan(event) {
  if (!activeCanvasPan || activeCanvasPan.pointerId !== event.pointerId) return;
  if ((event.buttons & 1) === 0) {
    finishCanvasPan(event);
    return;
  }

  const deltaX = event.clientX - activeCanvasPan.startClientX;
  const deltaY = event.clientY - activeCanvasPan.startClientY;
  if (!activeCanvasPan.moved && Math.hypot(deltaX, deltaY) < DRAG_THRESHOLD) return;

  event.preventDefault();
  activeCanvasPan.moved = true;
  userAdjustedViewport = true;
  elements.canvas.classList.add("is-panning");
  viewport = {
    ...viewport,
    x: activeCanvasPan.startX + deltaX,
    y: activeCanvasPan.startY + deltaY,
  };
  applyTransform();
}

function finishCanvasPan(event) {
  if (!activeCanvasPan || activeCanvasPan.pointerId !== event.pointerId) return;

  if (elements.canvas.hasPointerCapture(event.pointerId)) {
    elements.canvas.releasePointerCapture(event.pointerId);
  }
  if (activeCanvasPan.moved) {
    event.preventDefault();
    suppressNextCanvasClick = true;
  }
  activeCanvasPan = undefined;
  elements.canvas.classList.remove("is-panning");
}

function wireInteractions() {
  elements.search.addEventListener("input", () => {
    searchText = elements.search.value.trim();
    renderAll();
  });

  elements.zoomIn.addEventListener("click", () => {
    const rect = elements.canvas.getBoundingClientRect();
    zoomAt(viewport.z * 1.2, rect.left + rect.width / 2, rect.top + rect.height / 2);
  });
  elements.zoomOut.addEventListener("click", () => {
    const rect = elements.canvas.getBoundingClientRect();
    zoomAt(viewport.z / 1.2, rect.left + rect.width / 2, rect.top + rect.height / 2);
  });
  elements.fitView.addEventListener("click", fitView);
  elements.toggleAllTables.addEventListener("click", toggleAllTableVisibility);
  elements.tablesButton.addEventListener("click", () => {
    setTablesMenuOpen(elements.tablesMenu.hidden);
  });
  elements.tablesMenu.addEventListener("focusout", (event) => {
    const next = event.relatedTarget;
    if (next && !elements.tablesMenu.contains(next) && next !== elements.tablesButton) {
      setTablesMenuOpen(false);
    }
  });
  elements.viewModeCurrent.addEventListener("click", () => setViewMode("current"));
  elements.viewModeDiff.addEventListener("click", () => setViewMode("diff"));
  elements.reload.addEventListener("click", () => void reloadSchema());
  elements.copyLink.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      showStatus("Link copied");
    } catch {
      showStatus("Copy failed", true);
    }
  });

  elements.canvas.addEventListener("click", (event) => {
    if (suppressNextCanvasClick) {
      suppressNextCanvasClick = false;
      return;
    }
    if (event.target.closest("button, input")) return;
    clearTableSelection();
  });
  elements.canvas.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) {
        zoomAt(viewport.z * Math.exp(-event.deltaY * 0.001), event.clientX, event.clientY);
        return;
      }

      if (event.shiftKey) {
        const deltaX = event.deltaX || event.deltaY;
        panBy(deltaX, 0);
        return;
      }

      // Touchpads report horizontal swipes via deltaX without a modifier key.
      panBy(event.deltaX, event.deltaY);
    },
    { passive: false },
  );
  elements.canvas.addEventListener("pointerdown", startCanvasPan);
  elements.canvas.addEventListener("pointermove", moveCanvasPan);
  elements.canvas.addEventListener("pointerup", finishCanvasPan);
  elements.canvas.addEventListener("pointercancel", finishCanvasPan);
  elements.canvas.addEventListener("lostpointercapture", finishCanvasPan);

  document.addEventListener("pointerdown", (event) => {
    if (!event.target.closest("#tables-menu, #tables-button")) {
      setTablesMenuOpen(false);
    }
  });
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    setTablesMenuOpen(false, { restoreFocus: true });
  });
  window.addEventListener("resize", () => {
    if (!userAdjustedViewport) applyInitialView();
  });
}

function showStatus(message, danger = false, { keep = false } = {}) {
  elements.status.hidden = false;
  elements.status.textContent = message;
  elements.status.style.color = danger ? "var(--studio-error)" : "var(--primary)";
  clearTimeout(showStatus.timer);
  if (keep) return;
  showStatus.timer = setTimeout(() => {
    elements.status.hidden = true;
  }, 3000);
}

function showSchema(nextSchema) {
  schema = nextSchema;
  diffViewSchema = nextSchema;
  currentViewSchema = undefined;
  diffMetadata = undefined;
  setDiff(undefined);
  if (selectedTable && !tableByName(selectedTable)) {
    selectedTable = undefined;
  }
  clearSelectionIfHidden();
  renderAll();
}

function showLoadError(message) {
  elements.title.textContent = "ERD";
  elements.revision.textContent = "Schema load failed";
  elements.emptyState.classList.add("load-error");
  elements.emptyState.textContent = message;
  elements.emptyState.hidden = false;
}

async function reloadSchema() {
  elements.reload.disabled = true;
  elements.reload.setAttribute("aria-busy", "true");
  try {
    const nextSchema = await fetchServedSchema(studioLinks.reload);
    if (!schema) {
      elements.emptyState.classList.remove("load-error");
      showSchema(nextSchema);
      applyInitialView();
      showStatus("Schema loaded");
    } else if (nextSchema.revision !== schema.revision) {
      showSchema(nextSchema);
      showStatus("Schema updated");
    } else {
      showStatus("No changes");
    }
  } catch (error) {
    showStatus(error instanceof Error ? error.message : String(error), true, { keep: true });
  } finally {
    elements.reload.disabled = false;
    elements.reload.removeAttribute("aria-busy");
  }
}

function startPolling() {
  const params = new URLSearchParams(location.search);
  if (params.get("watch") !== "1") return;

  setInterval(async () => {
    try {
      const nextSchema = await fetchServedSchema();
      if (nextSchema.revision !== schema.revision) {
        showSchema(nextSchema);
        showStatus("Schema updated");
      }
    } catch (error) {
      showStatus(String(error), true);
    }
  }, 1500);
}

async function main() {
  readHashState();
  wireInteractions();
  elements.reload.hidden = !studioLinks.reload;
  if (loadError !== undefined) {
    showLoadError(loadError);
    return;
  }
  try {
    diffViewSchema = embeddedSchema() ?? (await fetchServedSchema());
    currentViewSchema = embeddedCurrentSchema();
    diffMetadata = embeddedDiff();
    activateViewMode(viewMode);
    if (selectedTable && !tableByName(selectedTable)) {
      selectedTable = undefined;
    }
    clearSelectionIfHidden();
    renderAll();
    applyInitialView();
    startPolling();
  } catch (error) {
    elements.title.textContent = "ERD";
    elements.revision.textContent = "Schema load failed";
    showStatus(String(error), true);
  }
}

main();
