import { QueryClient, defaultShouldDehydrateQuery } from "@tanstack/react-query";
import superjson from "superjson";

/** HTTP status from a tRPC client error, if the error carries one. */
function httpStatusOf(error: unknown): number | undefined {
  const status = (error as { data?: { httpStatus?: unknown } } | null)?.data?.httpStatus;
  return typeof status === "number" ? status : undefined;
}

export function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30 * 1000,
        // Client errors (NOT_FOUND, UNAUTHORIZED, BAD_REQUEST...) won't fix
        // themselves; retrying them only prolongs the loading state.
        retry: (failureCount, error) => {
          const status = httpStatusOf(error);
          if (status !== undefined && status >= 400 && status < 500) return false;
          return failureCount < 3;
        },
        // Surface errors to the nearest ErrorBoundary when there's nothing to
        // show; otherwise pages would sit on a skeleton or a false empty state.
        // Background refetch failures keep showing the cached data.
        throwOnError: (_error, query) => query.state.data === undefined,
      },
      dehydrate: {
        serializeData: superjson.serialize,
        shouldDehydrateQuery: (query) =>
          defaultShouldDehydrateQuery(query) || query.state.status === "pending",
      },
      hydrate: {
        deserializeData: superjson.deserialize,
      },
    },
  });
}
