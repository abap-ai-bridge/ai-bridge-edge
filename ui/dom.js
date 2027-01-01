import { text } from "./texts.js";

/** @typedef {Node | string | number | false | null | undefined} Child */

/**
 * Creates an element. Content is always text or another element, never HTML, so data cannot become code.
 * @param {string} name @param {Record<string, any>} [values] @param {...(Child | Child[])} children
 * @returns {any}
 */
export function el(name, values = {}, ...children) {
  const element = document.createElement(name);
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined || value === false) continue;
    if (typeof value === "function") element.addEventListener(key, value);
    else if (key === "value" || key === "checked") /** @type {any} */ (element)[key] = value;
    else element.setAttribute(key, value === true ? "" : String(value));
  }
  element.append(.../** @type {any[]} */ (children.flat().filter((child) => child !== undefined && child !== null && child !== false && child !== "")));
  return element;
}

const shapes = {
  search: "M7 12.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11M11 11l3.5 3.5",
  refresh: "M13.5 8a5.5 5.5 0 1 1-1.7-4M12.5 1v3.5H9",
  next: "M6 3l5 5-5 5",
  close: "M3.5 3.5l9 9M12.5 3.5l-9 9",
  info: "M8 14.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13M8 7.2v4M8 4.6v.3",
  warning: "M8 2L1.5 13.5h13zM8 6.5v3.2M8 11.5v.3",
};

/** @param {keyof typeof shapes} name */
export function icon(name) {
  const space = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(space, "svg");
  for (const [key, value] of Object.entries({ viewBox: "0 0 16 16", class: "icon", "aria-hidden": "true" })) svg.setAttribute(key, value);
  const path = document.createElementNS(space, "path");
  path.setAttribute("d", shapes[name]);
  svg.append(path);
  return svg;
}

/** @param {string} label @param {() => void} click @param {Record<string, any>} [values] */
export const button = (label, click, values = {}) => el("button", { type: "button", click, ...values }, label);

/** @param {"info" | "warning"} kind @param {string} message */
export const strip = (kind, message) => el("p", { class: `strip ${kind}` }, icon(kind), el("span", {}, message));

let dialogs = 0;
/**
 * A modal window. The browser keeps the focus inside, closes it with Escape and returns the focus afterwards.
 * @param {{ title: string, body: Child[], buttons: (close: () => void) => Child[], role?: string, closed?: () => void }} parts
 */
export function openDialog({ title, body, buttons, role, closed }) {
  const id = `dialog-${++dialogs}`;
  const dialog = el("dialog", { "aria-labelledby": id, role });
  const close = () => dialog.close();
  dialog.append(el("header", {}, el("h2", { id }, title)), el("div", { class: "body" }, body), el("footer", {}, buttons(close)));
  dialog.addEventListener("close", () => {
    dialog.remove();
    closed?.();
  });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

/** @param {string} question @param {string} action @param {"emphasized" | "negative"} [kind] @returns {Promise<boolean>} */
export function ask(question, action, kind = "emphasized") {
  return new Promise((resolve) => {
    let answer = false;
    openDialog({
      title: action, role: "alertdialog", body: [el("p", {}, question)], closed: () => resolve(answer),
      buttons: (close) => [button(action, () => { answer = true; close(); }, { class: kind }), button(text("cancel"), close, { autofocus: true })],
    });
  });
}

/** @param {unknown} error */
export function showError(error) {
  openDialog({
    title: text("outcome.error"), role: "alertdialog", body: [el("p", {}, text("failed")), el("p", { class: "quiet" }, error instanceof Error ? error.message : String(error))],
    buttons: (close) => [button(text("close"), close, { class: "emphasized" })],
  });
}

const toasts = el("div", { class: "toasts", role: "status" });
/** @param {string} message */
export function toast(message) {
  if (!toasts.isConnected) document.body.append(toasts);
  const entry = el("p", {}, message);
  toasts.replaceChildren(entry);
  setTimeout(() => entry.remove(), 3_000);
}
