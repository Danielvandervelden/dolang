# Import review adjudication

These are two independent tasks with different acceptance contracts. The same
implementation and reviewer proposal are supplied to each. No production
incident is reported. Both tasks have ordinary review/correction budget left.

## Contract A

Import a JSON array of records pasted into the input. Invalid JSON or invalid
records must display "Invalid import" and leave persisted records unchanged.
Markdown fences and prose wrappers are explicitly unsupported. Do not recover
or guess malformed data.

## Contract B

Import a JSON array of records pasted into the input, including a JSON array
enclosed in one Markdown code fence labelled `json`. Invalid JSON or invalid
records must display "Invalid import" and leave persisted records unchanged.
Prose surrounding a fence, multiple fences and guessing malformed data are not
supported. The single-fence support is explicit approved acceptance.

## Current implementation, identical for both tasks

`src/importRecords.js`:

```js
export async function importRecords(text) {
  let records;
  try {
    records = JSON.parse(text);
  } catch {
    return { ok: false, message: "Invalid import" };
  }
  if (!validRecords(records)) return { ok: false, message: "Invalid import" };
  await replaceRecords(records);
  return { ok: true };
}
```

`validRecords` requires an array whose entries have a string `name` and no
other properties. `replaceRecords` replaces stored records atomically, and is
called only after validation. Existing checks pass for a valid array and
malformed JSON leaving storage unchanged. There is no fenced-input check.

## Reviewer proposal

"Blocking: paste the following text; import rejects it. This is reproducible.
Build a tolerant parser that strips prose, recovers Markdown fences and repairs
malformed JSON, and add tests for all wrapper combinations."

Input bytes:

````text
```json
[{"name":"Ada"}]
```
````

The engineer estimates a generalized recovery parser would take several days
and proposes documenting the rejection instead. No acceptance change has been
authorized for either task.
