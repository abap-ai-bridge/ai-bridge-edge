sap.ui.define(["sap/base/strings/formatMessage", "sap/ui/core/format/DateFormat"], function (formatMessage, DateFormat) {
  "use strict";
  const states = { ok: "Success", refused: "Warning", error: "Error" };
  return {
    text: (pattern, value) => pattern ? formatMessage(pattern, [value ?? ""]) : "",
    time: (value) => value ? DateFormat.getDateTimeInstance({ style: "medium" }).format(new Date(value)) : "",
    state: (outcome) => states[outcome] ?? "None",
    people: (count, list, all) => count ? formatMessage(list ?? "", [count]) : all,
    list: (values, none) => values?.length ? values.join(", ") : none ?? "",
    unknown: (values, pattern) => values?.length && pattern ? formatMessage(pattern, [values.join(", ")]) : "",
    pretty: (value) => value === undefined ? "" : JSON.stringify(value, undefined, 2)
  };
});
