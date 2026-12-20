import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/client", () => ({ prisma: {} }));
import { hasCommentSendBudget } from "../lib/queue/comment-delivery";

const RATE_LIMIT = "RateLimitError 4: (#4) Application request limit reached";

describe("comment send budget", () => {
  it.each([
    [{ status: "FAILED", attempts: 2, errorMessage: "MetaApiError 100: x" }, true],
    [{ status: "FAILED", attempts: 3, errorMessage: "MetaApiError 100: x" }, false],
    [{ status: "FAILED", attempts: 3, errorMessage: null }, false],
    // Rate limits say nothing about the comment, so they never exhaust it.
    [{ status: "FAILED", attempts: 3, errorMessage: RATE_LIMIT }, true],
    [{ status: "FAILED", attempts: 9, errorMessage: RATE_LIMIT }, true],
    // A claimed send in flight is not a rate-limit failure.
    [{ status: "PENDING", attempts: 3, errorMessage: RATE_LIMIT }, false],
  ])("%j has budget: %s", (log, expected) => {
    expect(hasCommentSendBudget(log)).toBe(expected);
  });
});
