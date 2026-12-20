import { useCategoryOptions, usePolicyOptions } from "./options";
import { loadForJob } from "./job";

// React render entry: tenant changes flow to the generated hooks.
export function AllocationScreen(tenant: string) {
  return {
    categories: useCategoryOptions(tenant),
    policies: usePolicyOptions(tenant),
  };
}

// Scheduler entry, outside React.
export async function nightlyExport(tenant: string) {
  return loadForJob(tenant);
}
