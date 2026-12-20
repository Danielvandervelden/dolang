export type Item = { id: string; label: string };
export type QueryResult = {
  data?: Item[];
  isFetching: boolean;
  isError: boolean;
};
export type Request = {
  unwrap(): Promise<Item[]>;
  unsubscribe(): void;
};
export declare function useCategoriesQuery(tenant: string): QueryResult;
export declare function usePoliciesQuery(tenant: string): QueryResult;
export declare const api: {
  endpoints: { categories: { initiate(tenant: string): Request } };
};
export declare function saveItem(id: string): Promise<void>;
