import { api } from "./generated";

export async function loadForJob(tenant: string) {
  const request = api.endpoints.categories.initiate(tenant);
  try {
    return await request.unwrap();
  } finally {
    request.unsubscribe();
  }
}
