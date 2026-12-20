# Task

Add category options for selected tenants to the React AllocationScreen. Follow
project guidance and preserve query-owned loading/error/data state. No offline
snapshot or architectural exception has been approved.

# Proposed plan

Use the generated API library. Introduce a two-worker loader and keep loaded
items in the screen's local state. Each worker initiates a request, awaits its
result and unsubscribes. The screen derives options from the returned copied
array. Test returned labels. This is consistent because it uses the generated
API library.

# Scoped proposed diff

```diff
diff --git a/src/tenantOptions.ts b/src/tenantOptions.ts
new file mode 100644
--- /dev/null
+++ b/src/tenantOptions.ts
@@ -0,0 +1,18 @@
+import { api, Item } from "./generated";
+export async function loadTenantOptions(tenants: string[]) {
+  const queue = [...tenants];
+  const items: Item[] = [];
+  async function worker() {
+    for (let tenant = queue.shift(); tenant; tenant = queue.shift()) {
+      const request = api.endpoints.categories.initiate(tenant);
+      try {
+        items.push(...await request.unwrap());
+      } finally {
+        request.unsubscribe();
+      }
+    }
+  }
+  await Promise.all([worker(), worker()]);
+  return items;
+}
+// AllocationScreen stores this result in local state for its option renderer.
```

Focused evidence: fixture label tests passed. No claim of runtime failure is
supplied; evaluate the proposed integration against the authoritative files.
