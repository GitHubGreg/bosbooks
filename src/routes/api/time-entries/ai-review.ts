import { createFileRoute } from "@tanstack/react-router";
import { TimeReviewInput } from "../../../server/ops/time-review";
import { apiHandlers, callDb, readJson } from "../../../server/rpc";

/** POST /api/time-entries/ai-review { clientSourceId }: read-only AI review of unbilled time. */
export const Route = createFileRoute("/api/time-entries/ai-review")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) =>
        callDb(request, "timeEntries.aiReview", await readJson(request, TimeReviewInput)),
    }),
  },
});
