import { ask, button, el, icon, openDialog, showError, strip, toast } from "./dom.js";
import { language, text, time } from "./texts.js";

/** @typedef {Record<string, any>} Row */
/** @typedef {{ head: string, cell: (row: Row) => any, size?: string, class?: string }} Column */
/** @typedef {{ text: string, icon?: "refresh", isReady?: (rows: Row[]) => boolean, run: (rows: Row[]) => void }} Action */
/**
 * @typedef {object} Tab
 * @property {string} title @property {string} [hint] @property {string} [none] @property {string[]} [filters]
 * @property {(row: Row) => string} [key] the rows can be selected
 * @property {(row: Row) => unknown[]} words what the search looks at
 * @property {(row: Row) => boolean} [keeps]
 * @property {(row: Row) => void} [open] @property {(row: Row) => string} [label]
 * @property {Column[]} columns @property {Action[]} actions
 * @property {() => Promise<{ rows: Row[], warning?: string, note?: string }>} load
 */

const step = 50;
const people = /[\s,;]+/;
const filters = { search: "", status: "", kind: "", outcome: "", days: "1" };
/** @type {Record<string, { rows: Row[], warning?: string, note?: string, selected: Set<string>, shown: number, loads: number, busy: boolean }>} */
const data = {};
let current = "tools";

/** @param {string} path @param {object} [wish] @returns {Promise<any>} */
async function call(path, wish) {
  const response = await fetch(`api/${path}`, wish && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(wish) });
  if (response.status === 401) {
    // The session has ended, the start page begins a new sign-in
    if (location.pathname.endsWith("/")) location.reload();
    else location.replace("./");
    return new Promise(() => {});
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** @param {() => Promise<void>} action */
const run = (action) => void action().catch(showError);

const state = (/** @type {string} */ kind, /** @type {string} */ label) => el("span", { class: `state ${kind}` }, label);
const name = (/** @type {string} */ title, /** @type {string} */ more = "") => [el("strong", {}, title), more && el("span", { class: "quiet" }, more)];
const lines = (/** @type {any[]} */ ...values) => values.filter(Boolean).map((value) => el("div", {}, value));
const outcome = (/** @type {string} */ value) => state({ ok: "good", refused: "critical", error: "bad" }[value] ?? "neutral", value ? text(`outcome.${value}`) : "");
const switched = (/** @type {Row} */ { read, write }) => text(`odata.${read && write ? "readWrite" : write ? "writeOnly" : read ? "readOnly" : "none"}`);

/** @type {Record<string, Tab>} */
const tabs = {
  tools: {
    title: "toolsTitle", hint: "toolsHint", filters: ["status", "kind"],
    key: (row) => row.name, words: (row) => [row.name, row.description],
    keeps: (row) => (!filters.status || (filters.status === "blocked") === row.blocked) && (!filters.kind || filters.kind === row.kind),
    columns: [
      { head: "tool", cell: (row) => name(row.name), size: "wide" },
      { head: "description", cell: (row) => el("span", { class: "clamp" }, row.listed ? row.description : text("notListed")) },
      { head: "kind", cell: (row) => text(`kind.${row.kind}`), size: "medium" },
      { head: "logLevel", cell: (row) => row.log && text(`log.${row.log}`), size: "medium" },
      { head: "status", cell: (row) => (row.blocked ? state("bad", text("blocked")) : state("good", text("released"))), size: "narrow" },
      { head: "blockedBy", cell: (row) => lines(row.blockedBy, time(row.blockedAt)), size: "medium" },
    ],
    actions: [
      { text: "block", isReady: (rows) => rows.some(({ blocked }) => !blocked), run: block },
      { text: "unblock", isReady: (rows) => rows.some(({ blocked }) => blocked), run: (rows) => changeTools(rows.filter(({ blocked }) => blocked), false) },
      { text: "refresh", icon: "refresh", run: () => load("tools") },
    ],
    load: async () => {
      const { tools, problem } = await call("tools");
      return { rows: tools, ...(problem ? { warning: text("toolsProblem", problem) } : {}) };
    },
  },
  rules: {
    title: "rulesTitle", hint: "rulesHint", none: "rulesNone",
    words: (row) => [row.name, ...row.people, ...row.tools], open: editRule, label: (row) => row.name,
    columns: [
      { head: "rule", cell: (row) => name(row.name), size: "wide" },
      { head: "people", cell: (row) => [...lines(row.people.join(", ")), row.unknown.length > 0 && state("critical", text("neverSignedIn", row.unknown.join(", ")))] },
      { head: "allowedTools", cell: (row) => row.tools.join(", ") || text("noTools") },
    ],
    actions: [{ text: "create", run: () => editRule({ name: "", people: [], tools: [] }) }, { text: "refresh", icon: "refresh", run: () => load("rules") }],
    load: async () => ({ rows: await call("rules") }),
  },
  odata: {
    title: "odataTitle", hint: "odataHint",
    key: (row) => `${row.service}/${row.entity}`, words: (row) => [row.entity, row.service, row.description],
    columns: [
      { head: "entity", cell: (row) => name(row.entity) },
      { head: "service", cell: (row) => name(row.service, row.description) },
      { head: "odataVersion", cell: (row) => row.version, size: "narrow" },
      { head: "status", cell: (row) => state(row.write ? "critical" : row.read ? "good" : "neutral", switched(row)), size: "medium" },
    ],
    actions: [
      { text: "odata.read", isReady: (rows) => rows.length > 0, run: (rows) => switchEntities(rows, true, false) },
      { text: "odata.write", isReady: (rows) => rows.some(({ writable }) => writable), run: allowWriting },
      { text: "odata.off", isReady: (rows) => rows.length > 0, run: (rows) => switchEntities(rows, false, false) },
      { text: "refresh", icon: "refresh", run: () => load("odata", "odata?fresh") },
    ],
    load: loadEntities,
  },
  access: {
    title: "accessTitle", words: (row) => [row.alias, row.description, row.name, row.system, row.address],
    columns: [
      { head: "alias", cell: (row) => name(row.alias || "–", row.description) },
      { head: "name", cell: (row) => row.name },
      { head: "address", cell: (row) => row.address, size: "wide" },
      { head: "system", cell: (row) => lines(row.system, row.client && `${text("client")} ${row.client}`, row.services.length > 0 && `${text("odata")}: ${row.services.join(", ")}`) },
      { head: "people", cell: (row) => (row.people ? text("peopleList", row.people) : text("peopleAll")) },
      { head: "limit", cell: (row) => row.callsPerMinute },
      { head: "logLevel", cell: (row) => text(`log.${row.log}`) },
    ],
    actions: [], load: async () => ({ rows: await call("access") }),
  },
  log: {
    title: "logTitle", filters: ["days", "outcome"],
    words: (row) => [row.person, row.tool, row.target, row.method, row.reason, row.client, row.trace], keeps: (row) => !filters.outcome || filters.outcome === row.outcome,
    open: showEntry, label: (row) => time(row.time),
    columns: [
      { head: "time", cell: (row) => time(row.time), size: "medium" },
      { head: "person", cell: (row) => row.person },
      { head: "event", cell: (row) => text(`event.${row.event}`), size: "medium" },
      { head: "tool", cell: (row) => row.tool || row.target || row.method },
      { head: "outcome", cell: (row) => outcome(row.outcome), size: "narrow" },
      { head: "duration", cell: (row) => row.ms !== undefined && text("milliseconds", row.ms), size: "narrow", class: "number" },
    ],
    actions: [{ text: "refresh", icon: "refresh", run: () => load("log") }],
    load: async () => {
      const { entries, more } = await call(`log?days=${filters.days}`);
      return { rows: entries, ...(more ? { note: text("logMore") } : {}) };
    },
  },
};
for (const id of Object.keys(tabs)) data[id] = { rows: [], selected: new Set(), shown: step, loads: 0, busy: false };

/** @param {string} [path] */
async function loadEntities(path = "odata") {
  const { entities, problems } = await call(path);
  return { rows: entities, ...(problems.length ? { warning: text("odataProblem", problems.join("; ")) } : {}) };
}

// --- Changes -------------------------------------------------------------------------------------------------------

/** @param {Row[]} rows */
function block(rows) {
  const open = rows.filter(({ blocked }) => !blocked);
  run(async () => {
    if (await ask(text("blockQuestion", open.length), text("block"), "negative")) changeTools(open, true);
  });
}

/** @param {Row[]} rows @param {boolean} blocked */
function changeTools(rows, blocked) {
  run(async () => {
    await call("block", { tools: rows.map((row) => row.name), blocked });
    toast(text(blocked ? "blockDone" : "unblockDone"));
    load("tools");
  });
}

/** @param {Row[]} rows */
function allowWriting(rows) {
  const writable = rows.filter((row) => row.writable);
  run(async () => {
    if (await ask(text("odataWriteQuestion", writable.length), text("odata.write"))) switchEntities(writable, true, true);
  });
}

/** @param {Row[]} rows @param {boolean} read @param {boolean} write */
function switchEntities(rows, read, write) {
  run(async () => {
    await call("odata", { entities: rows.map(({ service, entity }) => ({ service, entity })), read, write });
    toast(text("saved"));
    load("odata");
    load("tools");
  });
}

/** @param {Row} rule */
function editRule(rule) {
  const chosen = new Set(rule.tools);
  const known = new Set([...data.tools.rows.map((row) => row.name), ...rule.tools].filter((tool) => !tool.endsWith("_*")));
  const groups = new Set([...data.access.rows.filter(({ alias }) => alias).map(({ alias }) => `${alias}_*`), ...rule.tools.filter((/** @type {string} */ tool) => tool.endsWith("_*"))]);
  const isFirst = (/** @type {string} */ tool) => (chosen.has(tool) ? 0 : 1);
  const choices = [...groups, ...[...known].sort()].sort((one, other) => isFirst(one) - isFirst(other))
    .map((tool) => ({ tool, label: tool.endsWith("_*") ? text("allOf", tool.slice(0, -2)) : tool }));

  const ruleName = el("input", { id: "rule-name", maxlength: 100, required: true, autocomplete: "off", value: rule.name, input: check });
  const rulePeople = el("textarea", { id: "rule-people", rows: 4, required: true, spellcheck: "false", placeholder: text("peoplePlaceholder"), value: rule.people.join("\n"), input: check });
  const search = el("input", { type: "search", "aria-label": text("searchTools"), placeholder: text("searchTools"), input: showChoices });
  const list = el("div", { class: "choices", role: "group", "aria-labelledby": "rule-tools" });
  const count = el("span", { class: "quiet", "aria-live": "polite" });
  const save = button(text("save"), () => run(async () => {
    save.disabled = true;
    try {
      const names = rulePeople.value.toLowerCase().split(people).filter(Boolean);
      await call("rule", { ...(rule.id ? { id: rule.id } : {}), name: ruleName.value, people: names, tools: [...chosen] });
    } finally {
      check();
    }
    dialog.close();
    toast(text("saved"));
    load("rules");
  }), { class: "emphasized" });
  const remove = button(text("delete"), () => run(async () => {
    if (!(await ask(text("deleteQuestion", rule.name), text("delete"), "negative"))) return;
    await call("rule/delete", { id: rule.id });
    dialog.close();
    load("rules");
  }), { class: "negative start" });

  function check() {
    save.disabled = !ruleName.value.trim() || !rulePeople.value.trim();
    count.textContent = chosen.size ? text("chosen", chosen.size) : text("noTools");
  }
  function showChoices() {
    const words = search.value.trim().toLowerCase();
    list.replaceChildren(...choices.filter(({ label }) => label.toLowerCase().includes(words)).map(({ tool, label }) => el("label", {}, el("input", {
      type: "checkbox", checked: chosen.has(tool),
      change: (/** @type {any} */ { target }) => {
        if (target.checked) chosen.add(tool);
        else chosen.delete(tool);
        check();
      },
    }), label)));
  }

  showChoices();
  check();
  const dialog = openDialog({
    title: text("rule"),
    body: [
      el("label", { for: "rule-name", class: "required" }, text("ruleName")), ruleName,
      el("label", { for: "rule-people", class: "required" }, text("people")), rulePeople,
      el("div", { class: "row" }, el("span", { id: "rule-tools", class: "label" }, text("allowedTools")), count), search, list,
      el("p", { class: "quiet" }, text("toolsOnlySap")),
    ],
    buttons: (close) => [rule.id && remove, save, button(text("cancel"), close)],
  });
}

/** @param {Row} entry */
function showEntry(entry) {
  const pretty = (/** @type {unknown} */ value) => value !== undefined && el("pre", {}, JSON.stringify(value, undefined, 2));
  /** @type {[string, any][]} */
  const fields = [
    ["time", time(entry.time)], ["event", text(`event.${entry.event}`)], ["outcome", outcome(entry.outcome)], ["reason", entry.reason], ["person", entry.person],
    ["program", entry.client], ["method", entry.method], ["tool", entry.tool], ["target", entry.target], ["rule", pretty(entry.rule)], ["entity", entry.entities?.join(", ")],
    ["status", entry.entities && switched(entry)], ["httpStatus", entry.status], ["trace", entry.trace], ["arguments", pretty(entry.arguments)],
  ];
  openDialog({
    title: text("details"), body: [el("dl", {}, fields.filter(([, value]) => value).map(([label, value]) => [el("dt", {}, text(label)), el("dd", {}, value)]).flat())],
    buttons: (close) => [button(text("close"), close, { class: "emphasized" })],
  });
}

// --- Page ----------------------------------------------------------------------------------------------------------

/** @type {Record<string, [string, string][]>} */
const choicesOf = {
  status: [["", "all"], ["blocked", "blocked"], ["released", "released"]],
  kind: [["", "all"], ["read", "kind.read"], ["write", "kind.write"], ["destructive", "kind.destructive"]],
  outcome: [["", "all"], ["ok", "outcome.ok"], ["refused", "outcome.refused"], ["question", "outcome.question"], ["error", "outcome.error"]],
  days: [["1", "days1"], ["7", "days7"], ["31", "days31"]],
};
const person = el("span", { class: "person" });
const tabList = el("div", { class: "tabs", role: "tablist", keydown: moveTab });
const filterBar = el("form", { class: "filters", role: "search", submit: (/** @type {Event} */ event) => event.preventDefault() });
const notes = el("div");
const heading = el("h2", { id: "title", tabindex: -1 });
const toolbar = el("div", { class: "toolbar", role: "toolbar", "aria-labelledby": "title" });
const table = el("table", { "aria-labelledby": "title" });
const more = el("div", { class: "more" });
const panel = el("main", { id: "panel", role: "tabpanel" }, filterBar, notes, el("section", { class: "card" }, el("div", { class: "row" }, heading, toolbar), table, more));

const visible = () => {
  const { words, keeps } = tabs[current];
  const search = filters.search.trim().toLowerCase();
  return data[current].rows.filter((row) => (!keeps || keeps(row)) && (!search || words(row).some((word) => String(word ?? "").toLowerCase().includes(search))));
};

/** Only rows on the screen can be selected: nobody should change something that a filter hides */
const selectedRows = () => {
  const { key } = tabs[current];
  return key ? visible().slice(0, data[current].shown).filter((row) => data[current].selected.has(key(row))) : [];
};

function showToolbar() {
  const rows = selectedRows();
  const had = [...toolbar.children].indexOf(document.activeElement);
  toolbar.replaceChildren(...tabs[current].actions.map((action) => action.icon
    ? el("button", { type: "button", class: "plain", "aria-label": text(action.text), title: text(action.text), click: () => action.run(rows) }, icon(action.icon))
    : button(text(action.text), () => action.run(rows), { class: "plain", disabled: action.isReady !== undefined && !action.isReady(rows) })));
  if (had >= 0) toolbar.children[had]?.focus();
}

function showTable() {
  const { title, none, key, columns, open, label } = tabs[current];
  const own = data[current];
  const all = visible();
  const rows = all.slice(0, own.shown);
  const keys = new Set(key ? rows.map(key) : []);
  for (const old of own.selected) if (!keys.has(old)) own.selected.delete(old);
  heading.textContent = text(title, all.length);
  table.setAttribute("aria-busy", String(own.busy));

  const every = key && el("input", {
    type: "checkbox", "aria-label": text("selectAll"),
    change: () => {
      for (const one of keys) if (every.checked) own.selected.add(one); else own.selected.delete(one);
      for (const box of table.querySelectorAll("tbody input")) box.checked = every.checked;
      showToolbar();
    },
  });
  const mark = () => {
    if (!every) return;
    every.checked = keys.size > 0 && own.selected.size === keys.size;
    every.indeterminate = own.selected.size > 0 && own.selected.size < keys.size;
  };
  const box = (/** @type {Row} */ row) => el("input", {
    type: "checkbox", checked: own.selected.has(key?.(row) ?? ""), "aria-label": text("selectRow", key?.(row)),
    change: (/** @type {any} */ { target }) => {
      if (target.checked) own.selected.add(key?.(row) ?? "");
      else own.selected.delete(key?.(row) ?? "");
      mark();
      showToolbar();
    },
  });

  table.replaceChildren(
    el("thead", {}, el("tr", {}, every && el("th", { class: "pick", "data-label": text("selectAll") }, every), columns.map((column) => el("th", { scope: "col", class: `${column.size ?? ""} ${column.class ?? ""}` }, text(column.head))),
      open && el("th", { class: "go" }))),
    el("tbody", {}, rows.map((row) => el("tr", open ? { class: "link", click: () => open(row) } : {},
      key && el("td", { class: "pick" }, box(row)),
      columns.map((column) => el("td", { "data-label": text(column.head), class: column.class }, column.cell(row))),
      open && el("td", { class: "go" }, el("button", { type: "button", class: "plain", "aria-label": text("open", label?.(row)) }, icon("next")))))),
  );
  mark();
  if (!rows.length) table.tBodies[0].append(el("tr", { class: "none" }, el("td", { colspan: columns.length + 1 }, text(own.busy ? "loading" : !own.rows.length && none ? none : "noData"))));
  more.replaceChildren(...(all.length > rows.length ? [button(text("showMore", all.length - rows.length), () => {
    own.shown += step;
    showTable();
  }, { class: "plain" })] : []));
  showToolbar();
}

function showNotes() {
  const { warning, note } = data[current];
  const { hint } = tabs[current];
  notes.replaceChildren(...[warning ? strip("warning", warning) : hint && strip("info", text(hint)), note && strip("info", note)].filter(Boolean));
}

function showFilters() {
  const change = () => {
    data[current].shown = step;
    showTable();
  };
  filterBar.replaceChildren(
    el("div", {}, el("label", { for: "search" }, text("search")), el("span", { class: "search" }, icon("search"), el("input", {
      id: "search", type: "search", autocomplete: "off", value: filters.search, input: (/** @type {any} */ { target }) => { filters.search = target.value; change(); } }))),
    ...(tabs[current].filters ?? []).map((id) => el("div", {}, el("label", { for: id }, text(id === "days" ? "period" : id)), el("select", {
      id, title: id === "days" && text("logUtc"),
      change: (/** @type {any} */ { target }) => {
        /** @type {Record<string, string>} */ (filters)[id] = target.value;
        if (id === "days") load("log");
        change();
      },
    }, choicesOf[id].map(([value, label]) => el("option", { value, selected: value === /** @type {Record<string, string>} */ (filters)[id] }, text(label)))))),
  );
}

/** @param {string} id @param {string} [path] */
function load(id, path) {
  const own = data[id];
  const number = ++own.loads;
  own.busy = true;
  if (id === current) table.setAttribute("aria-busy", "true");
  run(async () => {
    try {
      const fresh = await (path ? loadEntities(path) : tabs[id].load());
      if (number !== own.loads) return; // a newer request is on its way
      own.warning = own.note = undefined;
      Object.assign(own, fresh);
      own.selected.clear();
      if (id === "access") showTabs();
    } finally {
      if (number === own.loads) own.busy = false;
      if (id === current) {
        const hadFocus = panel.contains(document.activeElement) && !filterBar.contains(document.activeElement);
        showNotes();
        showTable();
        // What had the focus is often gone now, do not send people back to the top of the page
        if (hadFocus && !panel.contains(document.activeElement)) heading.focus({ preventScroll: true });
      }
    }
  });
}

function showTabs() {
  const ids = Object.keys(tabs).filter((id) => id !== "odata" || data.access.rows.some(({ services }) => services.length > 0));
  const hadFocus = tabList.contains(document.activeElement);
  tabList.replaceChildren(...ids.map((id) => el("button", {
    type: "button", role: "tab", id: `tab-${id}`, "aria-controls": "panel", "aria-selected": String(id === current), tabindex: id === current ? 0 : -1, click: () => openTab(id),
  }, text(id))));
  panel.setAttribute("aria-labelledby", `tab-${current}`);
  const selected = tabList.querySelector("[aria-selected=true]");
  if (hadFocus) selected?.focus();
  selected?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/** @param {KeyboardEvent} event */
function moveTab(event) {
  const all = [...tabList.children];
  const now = all.findIndex((tab) => tab.id === `tab-${current}`);
  const next = { ArrowRight: now + 1, ArrowLeft: now - 1, Home: 0, End: all.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  all.at(next % all.length).click();
}

/** @param {string} id */
function openTab(id) {
  current = id;
  filters.search = "";
  history.replaceState(null, "", `#${id}`);
  showTabs();
  showFilters();
  showNotes();
  showTable();
  // The tools take longest, because SAP is asked. They have their own button.
  if (id !== "tools" || !data.tools.loads) load(id);
}

document.documentElement.lang = language;
document.body.append(
  el("header", { class: "shell" }, el("h1", {}, text("appTitle")), person, el("a", { href: "sign-out" }, text("signOut"))),
  tabList, panel,
);
const wanted = location.hash.slice(1);
openTab(Object.hasOwn(tabs, wanted) ? wanted : "tools");
if (current !== "tools") load("tools");
if (current !== "access") load("access");
run(async () => { person.textContent = (await call("me")).person; });
