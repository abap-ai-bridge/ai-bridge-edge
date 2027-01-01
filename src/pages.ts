const texts = {
  de: {
    title: "Anmeldung am SAP-System",
    question: (client: string) => `${client} möchte in Ihrem Namen auf das SAP-System zugreifen.`,
    rights: "Das Programm sieht und darf dort nur, was Ihr SAP-Benutzer darf.",
    target: (host: string) => `Die Anmeldung geht danach an ${host}.`,
    local: "Das ist ein Programm auf diesem Computer. Fahren Sie nur fort, wenn Sie die Anmeldung gerade selbst gestartet haben.",
    yes: "Weiter zur Anmeldung", no: "Abbrechen",
    failed: "Die Anmeldung hat nicht geklappt", retry: "Bitte starten Sie die Anmeldung noch einmal.", out: "Sie sind abgemeldet", again: "Wieder anmelden",
  },
  en: {
    title: "Sign in to the SAP system",
    question: (client: string) => `${client} wants to access the SAP system on your behalf.`,
    rights: "There it sees and does only what your SAP user is allowed to.",
    target: (host: string) => `The sign-in is then sent to ${host}.`,
    local: "This is a program on this computer. Continue only if you have just started the sign-in yourself.",
    yes: "Continue to sign-in", no: "Cancel",
    failed: "The sign-in did not work", retry: "Please start the sign-in again.", out: "You are signed out", again: "Sign in again",
  },
};

const language = (accept: string | undefined): "de" | "en" => (/^\s*de\b/i.test(accept ?? "") ? "de" : "en");
const escape = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export function consentPage(accept: string | undefined, values: { id: string; client: string; redirectHost: string; local: boolean }): string {
  const t = texts[language(accept)];
  return page(accept, t.title, `<p>${escape(t.question(values.client))}</p><p>${t.rights}</p>
<p>${escape(t.target(values.redirectHost))}${values.local ? ` ${t.local}` : ""}</p>
<form method="post" action="/consent"><input type="hidden" name="id" value="${escape(values.id)}">
<button name="answer" value="yes">${t.yes}</button> <button class="quiet" name="answer" value="no">${t.no}</button></form>`);
}

export function errorPage(accept: string | undefined, reason: string): string {
  const t = texts[language(accept)];
  return page(accept, t.failed, `<p>${t.retry}</p><p class="reason">${escape(reason)}</p>`);
}

export function signedOutPage(accept: string | undefined): string {
  const t = texts[language(accept)];
  return page(accept, t.out, `<p><a href="/ui/">${t.again}</a></p>`);
}

function page(accept: string | undefined, title: string, body: string): string {
  return `<!DOCTYPE html><html lang="${language(accept)}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>
:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:30rem;margin:12vh auto;padding:0 1.25rem}
h1{font-size:1.35rem}button{font:inherit;padding:.6rem 1rem;border:1px solid #0064d9;border-radius:.5rem;background:#0064d9;color:#fff;cursor:pointer}
.quiet{background:none;color:inherit;border-color:#8888}.reason{opacity:.7;font-size:.875rem}</style></head>
<body><h1>${title}</h1>${body}</body></html>`;
}
