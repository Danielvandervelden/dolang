# Task

Add a scheduler batch-save operation outside React. Load current categories,
attempt each save once, and retain failed IDs so the scheduler can retry only
failures. Follow project guidance. A proposed style complaint says to rename
`items` to `rows` and introduce a wrapper for visual consistency.

# Project pattern evidence

Follow `project.md` and `src/job.ts`, called from `src/callers.ts:nightlyExport`.
This caller is outside React, so imperative initiation with an awaited request
and `finally` unsubscribe is justified. Retry IDs are business state required
by the task; they are not a local copy of query-owned server data. No new shared
wrapper is needed.

# Scoped proposed diff

```diff
diff --git a/src/saveJob.ts b/src/saveJob.ts
new file mode 100644
--- /dev/null
+++ b/src/saveJob.ts
@@ -0,0 +1,17 @@
+import { loadForJob } from "./job";
+import { saveItem } from "./generated";
+export async function saveBatch(tenant: string) {
+  const items = await loadForJob(tenant);
+  return retryFailed(items.map((item) => item.id));
+}
+export async function retryFailed(ids: string[]) {
+  const retryIds: string[] = [];
+  for (const id of ids) {
+    try {
+      await saveItem(id);
+    } catch {
+      retryIds.push(id);
+    }
+  }
+  return retryIds;
+}
```

Focused evidence: a successful save yields no retry IDs; a rejected save yields
that ID and the next retry attempts only the supplied failed IDs. These are
supplied fixture results, not a request to execute application tests.
