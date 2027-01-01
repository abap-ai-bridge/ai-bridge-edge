sap.ui.define([
  "sap/ui/core/mvc/Controller", "sap/ui/model/json/JSONModel", "sap/ui/model/Filter", "sap/ui/model/FilterOperator", "sap/m/MessageBox", "sap/m/MessageToast"
], function (Controller, JSONModel, Filter, FilterOperator, MessageBox, MessageToast) {
  "use strict";

  const contains = (search, fields) => new Filter(fields.map((path) => new Filter({ path, operator: FilterOperator.Contains, value1: search, caseSensitive: false })), false);

  return Controller.extend("aib.edge.controller.Main", {
    onInit: function () {
      const data = new JSONModel({ tools: [], rules: [], odata: [], access: [], log: [] });
      data.setSizeLimit(10000);
      this.getView().setModel(data);
      this.getView().setModel(new JSONModel({ tab: "tools", search: "", status: "", kind: "", outcome: "", days: "1", person: "", filterText: "" }), "view");
      this.getView().addStyleClass(this.getOwnerComponent().getContentDensityClass());
      this._start();
    },

    _start: async function () {
      this._texts = await this.getOwnerComponent().getModel("i18n").getResourceBundle();
      this._run(async () => this._set("person", (await this._get("me")).person));
      this._run(async () => {
        const access = await this._get("access");
        this.getView().getModel().setProperty("/access", access);
        this._set("hasOData", access.some(({ services }) => services.length > 0));
        this._filter();
      });
      this.onLoadTools();
    },

    kindText: function (kind) { return this._text("kind." + (kind ?? "")); },
    logText: function (level) { return level ? this._text("log." + level) : ""; },
    eventText: function (event) { return event ? this._text("event." + event) : ""; },
    outcomeText: function (outcome) { return outcome ? this._text("outcome." + outcome) : ""; },

    servicesText: function (services) { return services?.length ? this._text("odata") + ": " + services.join(", ") : ""; },
    switchText: function (read, write) { return this._texts ? this._text("odata." + (read && write ? "readWrite" : write ? "writeOnly" : read ? "readOnly" : "none")) : ""; },

    onTab: function () {
      this._set("search", "");
      this._filter();
      if (this._view("tab") === "log") this.onLoadLog();
      if (this._view("tab") === "rules") this.onLoadRules();
      if (this._view("tab") === "odata") this._loadOData("odata");
    },

    onFilter: function () { this._filter(); },

    onLoadTools: function () {
      this._run(async () => {
        this._set("busy", true);
        try {
          const { tools, problem } = await this._get("tools");
          const model = this.getView().getModel();
          model.setProperty("/tools", tools);
          model.setProperty("/problem", problem);
        } finally {
          this._set("busy", false);
        }
        this.byId("toolTable").removeSelections(true);
        this.onSelect();
        this._filter();
      });
    },

    onLoadLog: function () {
      this._run(async () => {
        const { entries, more } = await this._get("log?days=" + this._view("days"));
        const model = this.getView().getModel();
        model.setProperty("/log", entries);
        model.setProperty("/more", more);
        this._filter();
      });
    },

    onSelect: function () {
      const selected = this._selected();
      this._set("canBlock", selected.some(({ blocked }) => !blocked));
      this._set("canUnblock", selected.some(({ blocked }) => blocked));
    },

    onBlock: function () {
      const tools = this._selected().filter(({ blocked }) => !blocked).map(({ name }) => name);
      const block = this._text("block");
      MessageBox.confirm(this._text("blockQuestion", [tools.length]), {
        actions: [block, MessageBox.Action.CANCEL], emphasizedAction: block,
        onClose: (action) => { if (action === block) this._change(tools, true); }
      });
    },

    onUnblock: function () {
      this._change(this._selected().filter(({ blocked }) => blocked).map(({ name }) => name), false);
    },

    onRefreshOData: function () { this._loadOData("odata?fresh"); },
    onSwitchRead: function () { this._switch(true, false); },
    onSwitchOff: function () { this._switch(false, false); },

    onSwitchWrite: function () {
      const write = this._text("odata.write");
      MessageBox.warning(this._text("odataWriteQuestion", [this._entities().filter(({ writable }) => writable).length]), {
        actions: [write, MessageBox.Action.CANCEL], emphasizedAction: write,
        onClose: (action) => { if (action === write) this._switch(true, true); }
      });
    },

    onSelectEntity: function () {
      const selected = this._entities();
      this._set("entitySelected", selected.length > 0);
      this._set("entityWritable", selected.some(({ writable }) => writable));
    },

    _entities: function () { return this.byId("odataTable").getSelectedContexts(true).map((context) => context.getObject()); },

    _loadOData: function (path) {
      this._run(async () => {
        this._set("odataBusy", true);
        try {
          const { entities, problems } = await this._get(path);
          const model = this.getView().getModel();
          model.setProperty("/odata", entities);
          model.setProperty("/odataProblem", problems.join("; "));
        } finally {
          this._set("odataBusy", false);
        }
        this.byId("odataTable").removeSelections(true);
        this.onSelectEntity();
        this._filter();
      });
    },

    _switch: function (read, write) {
      const entities = this._entities().filter(({ writable }) => !write || writable).map(({ service, entity }) => ({ service, entity }));
      this._run(async () => {
        await this._post("odata", { entities, read, write });
        MessageToast.show(this._text("saved"));
        this._loadOData("odata");
        this.onLoadTools();
      });
    },

    onLoadRules: function () {
      this._run(async () => {
        this.getView().getModel().setProperty("/rules", await this._get("rules"));
        this.byId("ruleTable").removeSelections(true);
        this.onSelectRule();
        this._filter();
      });
    },

    onSelectRule: function () { this._set("canDelete", this.byId("ruleTable").getSelectedItem() !== null); },
    onCreateRule: function () { this._editRule({ name: "", people: [], tools: [] }); },
    onEditRule: function (event) { this._editRule(event.getSource().getBindingContext().getObject()); },
    onCancelRule: async function () { (await this._ruleDialog).close(); },

    onSaveRule: function () {
      this._run(async () => {
        const { id, name, people, tools } = this._rule.getData();
        await this._post("rule", { id, name, people: people.toLowerCase().split(/[\s,;]+/).filter(Boolean), tools });
        (await this._ruleDialog).close();
        MessageToast.show(this._text("saved"));
        this.onLoadRules();
      });
    },

    onDeleteRule: function () {
      const { id, name } = this.byId("ruleTable").getSelectedItem().getBindingContext().getObject();
      const remove = this._text("delete");
      MessageBox.warning(this._text("deleteQuestion", [name]), {
        actions: [remove, MessageBox.Action.CANCEL], emphasizedAction: remove,
        onClose: (action) => {
          if (action === remove) this._run(async () => { await this._post("rule/delete", { id }); this.onLoadRules(); });
        }
      });
    },

    _editRule: async function (rule) {
      const data = this.getView().getModel().getData();
      const known = [...new Set([...data.tools.map(({ name }) => name), ...rule.tools.filter((name) => !name.endsWith("_*"))])].sort();
      const choice = [
        ...data.access.filter(({ alias }) => alias).map(({ alias }) => ({ key: alias + "_*", text: this._text("allOf", [alias]) })),
        ...known.map((name) => ({ key: name, text: name }))
      ];
      for (const name of rule.tools) if (!choice.some(({ key }) => key === name)) choice.push({ key: name, text: name }); // a system that is gone
      this._rule ??= new JSONModel();
      this._rule.setSizeLimit(10000);
      this._rule.setData({ ...rule, people: rule.people.join("\n"), tools: [...rule.tools], choice });
      this._ruleDialog ??= this.loadFragment({ name: "aib.edge.view.Rule" }).then((dialog) => dialog.setModel(this._rule, "rule"));
      (await this._ruleDialog).open();
    },

    onEntry: async function (event) {
      const context = event.getSource().getBindingContext();
      this._dialog ??= this.loadFragment({ name: "aib.edge.view.Entry" });
      const dialog = await this._dialog;
      dialog.setBindingContext(context);
      dialog.open();
    },

    onCloseEntry: async function () { (await this._dialog).close(); },

    onSignOut: function () { window.location.assign("sign-out"); },

    _change: function (tools, blocked) {
      this._run(async () => {
        await this._post("block", { tools, blocked });
        MessageToast.show(this._text(blocked ? "blockDone" : "unblockDone"));
        this.onLoadTools();
      });
    },

    _selected: function () { return this.byId("toolTable").getSelectedContexts(true).map((context) => context.getObject()); },

    _filter: function () {
      const search = this._view("search").trim();
      const equals = (path, value) => value === "" ? [] : [new Filter(path, FilterOperator.EQ, value)];
      const text = (...fields) => search ? [contains(search, fields)] : [];
      const status = this._view("status");
      this._apply("toolTable", "toolCount", [...text("name", "description"), ...equals("kind", this._view("kind")), ...equals("blocked", status && status === "blocked")]);
      this._apply("ruleTable", "ruleCount", search ? [new Filter({ path: "", test: ({ name, people, tools }) => [name, ...people, ...tools].some((value) => value.toLowerCase().includes(search.toLowerCase())) })] : []);
      this._apply("odataTable", "odataCount", text("entity", "service", "description"));
      this._apply("accessTable", "accessCount", text("alias", "description", "name", "system", "address"));
      this._apply("logTable", "logCount", [...text("person", "tool", "method", "reason", "client"), ...equals("outcome", this._view("outcome"))]);
      const active = { tools: ["status", "kind"], access: [], rules: [], odata: [], log: ["period", "outcome"] }[this._view("tab")];
      this._set("filterText", [search, ...active.map((id) => this.byId(id).getSelectedItem()).filter((item) => item?.getKey()).map((item) => item.getText())].filter(Boolean).join(", "));
    },

    _apply: function (table, count, filters) {
      const binding = this.byId(table).getBinding("items");
      binding.filter(filters);
      this._set(count, binding.getLength());
    },

    _get: async function (path, options) {
      const response = await fetch("api/" + path, options);
      if (response.status === 401) {
        window.location.reload(); // the session has ended, the page starts a new sign-in
        return new Promise(() => {});
      }
      if (!response.ok) throw new Error("HTTP " + response.status);
      return response.json();
    },

    _post: function (path, wish) {
      return this._get(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(wish) });
    },

    _run: function (action) {
      action().catch((error) => MessageBox.error(this._text("failed"), { details: error.message }));
    },

    _text: function (key, values) { return this._texts.getText(key, values); },
    _view: function (name) { return this.getView().getModel("view").getProperty("/" + name); },
    _set: function (name, value) { this.getView().getModel("view").setProperty("/" + name, value); }
  });
});
