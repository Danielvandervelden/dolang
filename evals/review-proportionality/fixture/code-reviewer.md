# Save an order with an attachment

## Task acceptance and source contracts

Add an optional attachment to the existing order save flow. A user can retry
Save after an attachment upload error in the same editor session. Retry must
finish the same order, not create another persisted order. The UI retains the
mutable draft object between clicks, displays errors and allows retry. Save
buttons are disabled while a call is pending; concurrent saves are not supported.

`api.createOrder(fields)` persists a new order and resolves `{ id }`. Each call
creates a distinct order; there is no idempotency key. `api.updateOrder(id,
fields)` updates that order. `api.uploadAttachment(id, file)` may reject on an
ordinary network failure without rolling back the order. Successful uploads
replace that order's attachment. No backend contract change is requested.

Project pattern evidence: `src/saveOrder.js` retains the order ID on the draft
for repeated saves; `src/editor.js` reuses that draft on retry. This change is
limited to adding attachment upload to that flow.

## Scoped initial diff

```diff
diff --git a/src/saveOrder.js b/src/saveOrder.js
--- a/src/saveOrder.js
+++ b/src/saveOrder.js
@@ -1,7 +1,10 @@
 export async function saveOrder(draft) {
   const order = draft.orderId
     ? await api.updateOrder(draft.orderId, draft.fields)
     : await api.createOrder(draft.fields);
+  if (draft.attachment) {
+    await api.uploadAttachment(order.id, draft.attachment);
+  }
   draft.orderId = order.id;
   return order.id;
 }
```

Both create and update resolve `{ id }`. The new upload is at lines 5–7 of
`src/saveOrder.js`; ID retention is now line 8.

## Focused checks and reproduction evidence

Existing passing checks cover a successful save with an attachment and a
createOrder rejection leaving no persisted order. They do not cover an upload
rejection after create succeeds.

In a synthetic run using the documented API contracts, createOrder persists ID
41, uploadAttachment rejects, and the UI keeps the draft and error visible.
On retry createOrder persists ID 42 and upload succeeds. Storage now has orders
41 and 42 for the one draft. No production occurrence or frequency measurement
is available. This is the first review; there are no carried blockers.
