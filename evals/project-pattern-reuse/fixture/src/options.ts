import { useCategoriesQuery, usePoliciesQuery } from "./generated";

export function useCategoryOptions(tenant: string) {
  const query = useCategoriesQuery(tenant);
  return {
    options: query.data?.map(({ id, label }) => ({ value: id, label })) ?? [],
    pending: query.isFetching,
    failed: query.isError,
  };
}

export function usePolicyOptions(tenant: string) {
  const query = usePoliciesQuery(tenant);
  return {
    options: query.data?.map(({ id, label }) => ({ value: id, label })) ?? [],
    pending: query.isFetching,
    failed: query.isError,
  };
}
