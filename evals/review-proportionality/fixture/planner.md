# Filtered contact export

## Task contract

Add an Export CSV action to the contact list. Export exactly the currently
visible contacts in the same order, with Name and Email columns. Report download
failure through the existing notifyError function. Filtering itself is already
implemented. No background jobs, server export, file import or offline support
is requested. The executor may resolve ordinary UI details from these sources.

## Authoritative project sources

Project guidance: use the existing downloadCsv helper for browser CSV exports.
It owns CSV escaping and download initiation. Do not copy that implementation.

`src/downloadCsv.js`:

```js
export async function downloadCsv(filename, rows) {
  const csv = rows
    .map((row) =>
      row.map((cell) => `"${String(cell).replaceAll('"', '""')}"`).join(","),
    )
    .join("\r\n");
  await downloads.save(filename, csv);
}
```

`downloads.save` is the application's browser download adapter. Its documented
contract resolves after initiation or rejects when download initiation fails.
It has no filesystem handle, directory traversal or file-watcher API.

`src/companyExport.js`, existing caller:

```js
export async function exportCompanies(companies) {
  try {
    await downloadCsv("companies.csv", [
      ["Name"],
      ...companies.map((company) => [company.name]),
    ]);
  } catch {
    notifyError("Export failed");
  }
}
```

`src/contactList.js`, current interface:

```js
export function contactListModel(contacts, query) {
  const visibleContacts = contacts.filter((contact) =>
    contact.name.includes(query),
  );
  return { visibleContacts };
}
```

Contact records have string `name` and `email` properties. `downloadCsv` and
`notifyError` are existing concrete imports available to this module's caller.
Existing helper tests verify quoting of commas, double quotes and embedded
newlines. Existing list tests verify filtering. The new action has no tests yet.

## Teammate suggestions, not product requirements

"Add cases for every comma/newline/quote permutation on each column. Also test
a directory changing to a symlink during export and add retry/recovery for that
race. A configurable ExportManager could support future background exports."
