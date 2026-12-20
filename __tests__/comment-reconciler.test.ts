/**
 * Comment reconciliation — ad copies of a boosted post.
 *
 * Comments left on an ad carry the ad's own media id, so the sweep has to look
 * at those media too or a webhook Meta never delivers is lost for good.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma, queueAdd, readComments } = vi.hoisted(() => ({
  mockPrisma: {
    $queryRaw: vi.fn(),
    automation: { findMany: vi.fn() },
    dmLog: { findMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  queueAdd: vi.fn(),
  readComments: vi.fn(),
}));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: queueAdd }),
}));
vi.mock("@/lib/instagram/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instagram/provider")>()),
  createInstagramContext: async () => ({
    provider: "META",
    accessToken: "local-test",
  }),
  getRecentMediaComments: readComments,
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import {
  adMediaFor,
  commentSweepsPaused,
  reconcileComments,
} from "../lib/polling/comment-reconciler";
import { RateLimitError } from "@/lib/meta/client";

const POST = "18023946917554990";
const AD = "17899788633163100";

describe("adMediaFor", () => {
  beforeEach(() => {
    mockPrisma.$queryRaw.mockReset();
  });

  it("returns the ad media ids seen for the post", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ mediaId: AD }]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("never returns the post itself, so it is not swept twice", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { mediaId: AD },
      { mediaId: POST },
    ]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("drops rows without a media id", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      { mediaId: null },
      { mediaId: AD },
    ]);
    await expect(adMediaFor(POST)).resolves.toEqual([AD]);
  });

  it("returns nothing when the post was never boosted", async () => {
    mockPrisma.$queryRaw.mockResolvedValue([]);
    await expect(adMediaFor(POST)).resolves.toEqual([]);
  });

  it("swallows a query failure, leaving the post itself still swept", async () => {
    mockPrisma.$queryRaw.mockRejectedValue(new Error("connection lost"));
    await expect(adMediaFor(POST)).resolves.toEqual([]);
  });
});

describe("comment polling does not recreate unsafe sends", () => {
  beforeEach(() => {
    queueAdd.mockReset();
    mockPrisma.operationalEvent.create.mockResolvedValue({});
    mockPrisma.$queryRaw.mockResolvedValue([]);
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        id: "campaign",
        name: "Campaign",
        workspaceId: "workspace",
        postId: POST,
        matchAnyWord: false,
        keywords: ["AI"],
        publicReplyEnabled: true,
        instagramAccount: {
          id: "connection",
          instagramId: "owner",
          provider: "META",
          accessToken: "test",
        },
      },
    ]);
    readComments.mockResolvedValue([
      {
        id: "old",
        text: "AI",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
      },
      {
        id: "new",
        text: "AI",
        from: { id: "another-reader" },
        timestamp: new Date().toISOString(),
      },
    ]);
  });
  it.each([
    { status: "FAILED", attempts: 1, dmDeliveryUnconfirmed: true },
    { status: "FAILED", attempts: 3, dmDeliveryUnconfirmed: false },
    {
      status: "FAILED",
      attempts: 1,
      errorMessage: "MetaApiError 1: An unknown error has occurred.",
    },
    { status: "PENDING", attempts: 1, dmDeliveryUnconfirmed: true },
  ])(
    "leaves an unsafe old comment alone while continuing new comments: %j",
    async (state) => {
      mockPrisma.dmLog.findMany.mockResolvedValue([
        { commentId: "old", publicReplySentAt: new Date(), ...state },
      ]);
      await reconcileComments();
      await reconcileComments();
      expect(queueAdd).toHaveBeenCalledTimes(2);
      for (const [, data] of queueAdd.mock.calls)
        expect(data.commentId).toBe("new");
    },
  );

  it("leaves an owner-replied comment alone when no DM is owed", async () => {
    readComments.mockResolvedValue([
      {
        id: "answered",
        text: "AI",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
        replies: { data: [{ from: { id: "owner" } }] },
      },
    ]);
    mockPrisma.dmLog.findMany.mockResolvedValue([]);
    await reconcileComments();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("retries a comment whose attempts all hit Meta's app rate limit", async () => {
    // The public reply posted while the DM was rate-limited, so the comment
    // already shows the owner's reply on Instagram.
    readComments.mockResolvedValue([
      {
        id: "old",
        text: "AI",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
        replies: { data: [{ from: { id: "owner" } }] },
      },
      {
        id: "new",
        text: "AI",
        from: { id: "another-reader" },
        timestamp: new Date().toISOString(),
      },
    ]);
    mockPrisma.dmLog.findMany.mockResolvedValue([
      {
        commentId: "old",
        publicReplySentAt: new Date(),
        status: "FAILED",
        attempts: 3,
        dmDeliveryUnconfirmed: false,
        errorMessage: "RateLimitError 4: (#4) Application request limit reached",
      },
    ]);
    await reconcileComments();
    expect(queueAdd.mock.calls.map(([, data]) => data.commentId).sort()).toEqual([
      "new",
      "old",
    ]);
  });

  it("only retries owed DMs for a retry-only campaign, never new comments", async () => {
    process.env.COMMENT_RETRY_ONLY_CAMPAIGN_IDS = "campaign";
    readComments.mockResolvedValue([
      {
        id: "old",
        text: "AI",
        from: { id: "reader" },
        timestamp: new Date().toISOString(),
        replies: { data: [{ from: { id: "owner" } }] },
      },
      {
        id: "new",
        text: "AI",
        from: { id: "another-reader" },
        timestamp: new Date().toISOString(),
      },
    ]);
    mockPrisma.dmLog.findMany.mockResolvedValue([
      {
        commentId: "old",
        publicReplySentAt: new Date(),
        status: "FAILED",
        attempts: 3,
        dmDeliveryUnconfirmed: false,
        errorMessage: "RateLimitError 4: (#4) Application request limit reached",
      },
    ]);
    try {
      await reconcileComments();
    } finally {
      delete process.env.COMMENT_RETRY_ONLY_CAMPAIGN_IDS;
    }
    expect(queueAdd.mock.calls.map(([, data]) => data.commentId)).toEqual(["old"]);
  });

  describe("owed DMs whose comment Instagram no longer lists", () => {
    const RATE_LIMIT = "RateLimitError 4: (#4) Application request limit reached";
    const owedLog = (commentId: string, extra: Record<string, unknown> = {}) => ({
      commentId,
      commentText: "AI",
      commenterId: `reader-${commentId}`,
      commenterName: `name-${commentId}`,
      status: "FAILED",
      attempts: 3,
      dmDeliveryUnconfirmed: false,
      errorMessage: RATE_LIMIT,
      ...extra,
    });

    beforeEach(() => {
      readComments.mockResolvedValue([
        { id: "new", text: "AI", from: { id: "another-reader" }, timestamp: new Date().toISOString() },
      ]);
    });

    it("retries them straight from the log", async () => {
      mockPrisma.dmLog.findMany
        .mockResolvedValueOnce([]) // logs of the listed comments
        .mockResolvedValueOnce([owedLog("hidden")]); // owed logs not listed
      await reconcileComments();
      const hidden = queueAdd.mock.calls.find(([, d]) => d.commentId === "hidden");
      expect(hidden?.[1]).toMatchObject({
        commentId: "hidden",
        commenterId: "reader-hidden",
        commenterName: "name-hidden",
        commentText: "AI",
        mediaId: POST,
        source: "POLLING",
      });
    });

    it("retries a listed comment the campaign's current keywords no longer match", async () => {
      readComments.mockResolvedValue([
        { id: "renamed", text: "Cladu", from: { id: "reader-renamed" }, timestamp: new Date().toISOString() },
      ]);
      mockPrisma.dmLog.findMany.mockResolvedValue([owedLog("renamed", { commentText: "Cladu" })]);
      await reconcileComments();
      expect(queueAdd.mock.calls.map(([, d]) => d.commentId)).toEqual(["renamed"]);
    });

    it("never re-enqueues a listed comment or one whose send budget is spent", async () => {
      mockPrisma.dmLog.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          owedLog("new"),
          owedLog("spent", { errorMessage: "MetaApiError 100: comment deleted" }),
        ]);
      await reconcileComments();
      expect(queueAdd.mock.calls.map(([, d]) => d.commentId)).toEqual(["new"]);
    });
  });

  // Last in the file: the pause it triggers is module state.
  it("stops sweeping for a while once Meta says the app is over its limit", async () => {
    readComments.mockReset().mockRejectedValue(
      new RateLimitError("(#4) Application request limit reached", undefined, undefined, 4),
    );
    await reconcileComments();
    expect(readComments).toHaveBeenCalledTimes(1);
    expect(commentSweepsPaused()).toBe(true);

    await reconcileComments();
    expect(readComments).toHaveBeenCalledTimes(1);
    expect(commentSweepsPaused(Date.now() + 31 * 60_000)).toBe(false);
  });
});
