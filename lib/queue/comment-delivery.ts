import { prisma } from "@/lib/db/client";

export const MAX_COMMENT_SEND_ATTEMPTS = 3;

// A send Meta refused only because the app hit its request limit proves nothing
// about the comment, so it must not use up the attempt budget: during a viral
// burst the limit lasts hours and three quick retries dropped people for good.
// The sweep pauses while the limit lasts and its lookback bounds the retries.
const RATE_LIMIT_ERROR_PREFIX = "RateLimitError";

export function hasCommentSendBudget(log: {
  status: string;
  attempts: number;
  errorMessage: string | null;
}): boolean {
  return (
    log.attempts < MAX_COMMENT_SEND_ATTEMPTS ||
    (log.status === "FAILED" &&
      Boolean(log.errorMessage?.startsWith(RATE_LIMIT_ERROR_PREFIX)))
  );
}

// Campaigns listed in COMMENT_RETRY_ONLY_CAMPAIGN_IDS (comma-separated ids) only
// finish comments they already logged and ignore new ones, so a campaign whose
// post another tool now answers can drain its owed DMs without double-sending.
// shortcut: env list read per call, set on the worker; upgrade to a campaign
// toggle if this is needed again.
export function isRetryOnlyCampaign(automationId: string): boolean {
  return (process.env.COMMENT_RETRY_ONLY_CAMPAIGN_IDS ?? "")
    .split(",")
    .some((id) => id.trim() === automationId);
}

// A durable, atomic claim precedes the external side effect. If the process
// crashes or the final log write fails, an uncertain send must not be repeated.
export async function claimCommentDelivery(
  automationId: string,
  commentId: string,
  leg: "dm" | "public",
): Promise<boolean> {
  const result = await prisma.dmLog.updateMany({
    where: {
      automationId,
      commentId,
      ...(leg === "dm"
        ? {
            status: { not: "SENT" as const },
            dmDeliveryUnconfirmed: false,
            OR: [
              { attempts: { lt: MAX_COMMENT_SEND_ATTEMPTS } },
              {
                status: "FAILED" as const,
                errorMessage: { startsWith: RATE_LIMIT_ERROR_PREFIX },
              },
            ],
          }
        : { publicReplySentAt: null, publicReplyDeliveryUnconfirmed: false }),
    },
    data:
      leg === "dm"
        ? {
            dmDeliveryUnconfirmed: true,
            attempts: { increment: 1 },
            status: "PENDING",
            errorMessage: null,
          }
        : { publicReplyDeliveryUnconfirmed: true },
  });
  return result.count === 1;
}
