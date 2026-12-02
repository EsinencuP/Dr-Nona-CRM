import { afterAll, describe, expect, test, vi } from "vitest";

import { createApplicationsHandler } from "../../server/api/applications-handler";
import {
  completeApplicationDelivery,
  deleteOrderFromDb,
  getDbClient,
  markApplicationDeliveryFailed,
  type OrderStatus,
  saveApplicationToDb,
  saveMessageIdToDb,
  updateOrderStatusByTelegramMessageId,
} from "../../server/applications/application-db.js";
import { processApplication } from "../../server/applications/application-service";
import {
  cancelTelegramOutbox,
  deliverTelegramOutbox,
  rearmTelegramOutbox,
} from "../../server/applications/telegram-outbox.js";
import { updateCanonicalClientProfile } from "../../server/clients/client-profile.js";
import { chisinauLocalMinute, createConsultationSlot } from "../../server/consultations/consultation-slots.js";
import { proxySignaturePayload, signProxyPayload } from "../../server/http/application-proxy-signature";
import {
  createApplicationRateLimitGuard,
  createPrismaRateLimitIncrement,
} from "../../server/http/application-rate-limit.js";
import { createHash } from "node:crypto";

describe("database and status integration", () => {
  const db = getDbClient();
  const runSuffix = `${process.pid}${Date.now()}`.slice(-7);
  const testPhone = `+373 6${runSuffix}`;
  const testPhoneNormalized = `+3736${runSuffix}`;
  const priceTestSlug = `test-price-snapshot-${process.pid}-${Date.now()}`;
  const idempotencyOrderIds: string[] = [];
  const rateLimitClientKeys: string[] = [];

  afterAll(async () => {
    const client = await db.client.findUnique({
      where: { phoneNormalized: testPhoneNormalized },
    });
    if (client) {
      const orders = await db.order.findMany({
        where: { clientId: client.id },
        select: { id: true },
      });
      const orderIds = orders.map((order) => order.id);
      await db.$transaction([
        db.orderItem.deleteMany({ where: { orderId: { in: orderIds } } }),
        db.order.deleteMany({ where: { clientId: client.id } }),
        db.client.delete({ where: { id: client.id } }),
      ]);
    }
    await db.productCatalog.deleteMany({ where: { slug: priceTestSlug } });
    for (const orderId of idempotencyOrderIds) {
      await deleteOrderFromDb(orderId, db);
    }
    await db.applicationRateLimitBucket.deleteMany({
      where: { clientKey: { in: rateLimitClientKeys } },
    });
    await db.$disconnect();
  });

  test.each(["ru-MD", "ro-MD"] as const)(
    "confirms committed %s orders, preserves one order after parallel/lost receipts and never accepts a failed write",
    async (locale) => {
      const origin = "https://catalogue.example.test";
      const secret = "disposable-local-database-test-secret";
      const key = `receipt-${locale}-${process.pid}-${Date.now()}`;
      const clientKey = createHash("sha256").update(key).digest("base64url");
      rateLimitClientKeys.push(clientKey);
      const persist = vi.fn<typeof saveApplicationToDb>().mockResolvedValue({
        success: false,
        disposition: "failure",
        error: "test outage",
      });
      const handler = createApplicationsHandler({
        environment: () => ({
          success: true,
          value: {
            allowedOrigins: new Set([origin]),
            proxySharedSecret: secret,
            telegramBotToken: "test",
            telegramChatId: "test",
            telegramManagerUserIds: new Set(),
          },
        }),
        process: (input, deps, context) =>
          processApplication(
            input,
            {
              ...deps,
              saveApplication: async (write, _db, idempotency) => {
                const saved = await persist(write, db, idempotency);
                if (saved.success && !idempotencyOrderIds.includes(saved.orderId))
                  idempotencyOrderIds.push(saved.orderId);
                return saved;
              },
              deliverOutbox: (orderId) =>
                deliverTelegramOutbox(
                  orderId,
                  async () => ({
                    provider: "telegram",
                    status: "failed",
                    errorCode: "TEST_PROVIDER_DOWN",
                    durationMs: 1,
                  }),
                  { db },
                ),
            },
            context,
          ),
        logger: vi.fn(),
      });
      const body = JSON.stringify({
        locale,
        type: "order",
        firstName: "Receipt",
        lastName: "Test",
        phone: `+373 7${runSuffix}`,
        city: "Кишинёв",
        email: "receipt@example.test",
        comment: "Receipt test",
        consentAccepted: true,
        productSlugs: ["solaris-body-lotion"],
        items: [{ slug: "solaris-body-lotion", quantity: 3 }],
      });
      const request = () => {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const hash = createHash("sha256").update(body).digest("base64url");
        return new Request(`${origin}/api/applications`, {
          method: "POST",
          body,
          headers: {
            Origin: origin,
            "Content-Type": "application/json",
            "Idempotency-Key": key,
            "x-dr-nona-proxy-version": "1",
            "x-dr-nona-proxy-timestamp": timestamp,
            "x-dr-nona-client-key": clientKey,
            "x-dr-nona-proxy-signature": signProxyPayload(secret, proxySignaturePayload(timestamp, clientKey, hash)),
          },
        });
      };
      const failed = await handler(request());
      expect(failed.status).toBe(502);
      expect(await failed.json()).not.toHaveProperty("accepted", true);
      persist.mockImplementation((write, _db, idempotency) => saveApplicationToDb(write, db, idempotency));
      const responses = await Promise.all([handler(request()), handler(request()), handler(request())]);
      const receipts = await Promise.all(responses.map((response) => response.json()));
      expect(receipts.every((receipt) => receipt.accepted === true && receipt.ok === true)).toBe(true);
      const ids = [...new Set<string>(receipts.map((receipt) => receipt.requestId))];
      expect(ids).toHaveLength(1);
      expect(await db.order.count({ where: { id: { in: ids } } })).toBe(1);
      const order = await db.order.findUniqueOrThrow({
        where: { id: ids[0] },
        include: { items: true, telegramOutbox: true },
      });
      expect(order).toMatchObject({
        type: "order",
        locale,
        submittedFirstName: "Receipt",
        submittedEmail: "receipt@example.test",
        submittedRegion: "Кишинёв",
        comment: "Receipt test",
        items: [
          expect.objectContaining({
            productSlug: "solaris-body-lotion",
            quantity: 3,
          }),
        ],
      });
      expect(order.telegramOutbox?.payload).toContain("Solaris Body Lotion × 3");
      expect(order.telegramOutbox?.payload).toContain("413001");
      expect(order.telegramOutbox?.payload).toContain(
        `${origin}/${locale === "ro-MD" ? "ro" : "ru"}/product/solaris-body-lotion`,
      );
      const replay = await handler(request());
      expect(await replay.json()).toMatchObject({
        ok: true,
        accepted: true,
        requestId: ids[0],
      });
      expect(await db.order.count({ where: { id: { in: ids } } })).toBe(1);
      for (const id of ids) await deleteOrderFromDb(id, db);
    },
    20_000,
  );

  test("persists an order and every lifecycle status transition", async () => {
    const orderId = `test-order-lifecycle-${process.pid}-${Date.now()}`;
    const telegramMessageId = `tg-${process.pid}-${Date.now()}`;
    const saveResult = await saveApplicationToDb(
      {
        requestId: orderId,
        firstName: "Алексей",
        lastName: "Морарь",
        phone: testPhone,
        phoneNormalized: testPhoneNormalized,
        region: "Кишинёв",
        type: "order",
        telegramPayload: () => `test lifecycle ${orderId}`,
        products: [{ slug: "solaris-body-lotion", quantity: 3 }],
      },
      db,
    );
    expect(saveResult).toEqual({
      success: true,
      orderId,
      orderNumber: expect.any(Number),
      disposition: "created",
    });

    await saveMessageIdToDb(orderId, telegramMessageId, db);

    const persisted = await db.order.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    expect(persisted).toMatchObject({
      id: orderId,
      type: "order",
      status: "NEW",
      telegramMessageId,
      items: [
        {
          productSlug: "solaris-body-lotion",
          quantity: 3,
        },
      ],
    });

    const transitions: OrderStatus[] = ["PROCESSING", "DELIVERY", "DONE"];
    for (const status of transitions) {
      await expect(updateOrderStatusByTelegramMessageId(telegramMessageId, status, db)).resolves.toBe(true);
      await expect(
        db.order.findUnique({
          where: { id: orderId },
          select: { status: true },
        }),
      ).resolves.toEqual({ status });
    }

    await expect(updateOrderStatusByTelegramMessageId(telegramMessageId, "CANCELLED", db)).resolves.toBe(false);
    await expect(db.orderStatusAudit.count({ where: { orderId } })).resolves.toBe(3);
    await expect(
      db.order.findUnique({
        where: { id: orderId },
        select: { firstActionAt: true },
      }),
    ).resolves.toEqual({
      firstActionAt: expect.any(Date),
    });

    await expect(updateOrderStatusByTelegramMessageId("unknown-message", "DONE", db)).resolves.toBe(false);
    await expect(
      db.order.findUnique({
        where: { id: orderId },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: "DONE" });

    await expect(deleteOrderFromDb(orderId, db)).resolves.toBe(true);
    await expect(deleteOrderFromDb(orderId, db)).resolves.toBe(false);
    await expect(db.order.findUnique({ where: { id: orderId } })).resolves.toBeNull();
    await expect(db.client.findUnique({ where: { phoneNormalized: testPhoneNormalized } })).resolves.toBeNull();
  }, 20_000);

  test("reserves one consultation slot once under concurrent submissions and releases it on deletion", async () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const startsAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    startsAt.setUTCSeconds(0, 0);
    const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000);
    const slot = await createConsultationSlot({ startsAt, endsAt, mode: "online", actor: "integration-test" }, db);
    const [eventDate, eventTime] = chisinauLocalMinute(startsAt).split("T");
    const orderIds = [`test-slot-a-${suffix}`, `test-slot-b-${suffix}`];
    try {
      const submissions = await Promise.all(
        orderIds.map((requestId, index) =>
          saveApplicationToDb(
            {
              requestId,
              firstName: "Slot",
              lastName: "Test",
              phone: `+373 ${index + 6}${runSuffix}`,
              phoneNormalized: `+373${index + 6}${runSuffix}`,
              region: "Кишинёв",
              type: "consultation",
              consultationMode: "online",
              consultationSlotId: slot.id,
              eventDate,
              eventTime,
              telegramPayload: () => `test slot ${requestId}`,
            },
            db,
          ),
        ),
      );
      expect(submissions.filter((submission) => submission.success)).toHaveLength(1);
      expect(submissions.filter((submission) => !submission.success)).toMatchObject([
        { disposition: "slot_unavailable" },
      ]);
      const created = submissions.find((submission) => submission.success);
      if (!created?.success) throw new Error("Expected one successful reservation");
      expect(await db.order.count({ where: { id: { in: orderIds } } })).toBe(1);
      expect(await db.consultationSlot.findUniqueOrThrow({ where: { id: slot.id } })).toMatchObject({
        state: "RESERVED",
        reservedOrderId: created.orderId,
      });
      await expect(deleteOrderFromDb(created.orderId, db)).resolves.toBe(true);
      expect(await db.consultationSlot.findUniqueOrThrow({ where: { id: slot.id } })).toMatchObject({
        state: "OPEN",
        reservedOrderId: null,
      });
    } finally {
      for (const orderId of orderIds) await deleteOrderFromDb(orderId, db);
      await db.consultationSlot.delete({ where: { id: slot.id } });
    }
  }, 30_000);

  test("preserves submitted contact snapshots and audits explicit profile edits", async () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const firstId = `test-client-profile-a-${suffix}`;
    const secondId = `test-client-profile-b-${suffix}`;
    const original = {
      firstName: "Ana",
      lastName: "Popescu",
      phone: testPhone,
      phoneNormalized: testPhoneNormalized,
      email: "ana@example.test",
      region: "Кишинёв",
      type: "order" as const,
      telegramPayload: () => "test profile payload",
      products: [{ slug: "solaris-body-lotion", quantity: 1 }],
    };
    await expect(saveApplicationToDb({ ...original, requestId: firstId }, db)).resolves.toMatchObject({
      success: true,
    });
    await expect(
      saveApplicationToDb(
        {
          ...original,
          requestId: secondId,
          firstName: "Anna typo",
          lastName: "Popesku typo",
          email: undefined,
          region: "Бельцы",
        },
        db,
      ),
    ).resolves.toMatchObject({ success: true });

    const client = await db.client.findUniqueOrThrow({
      where: { phoneNormalized: testPhoneNormalized },
    });
    expect(client).toMatchObject({
      firstName: "Ana",
      lastName: "Popescu",
      email: "ana@example.test",
      region: "Кишинёв",
    });
    const repeated = await db.order.findUniqueOrThrow({
      where: { id: secondId },
    });
    expect(repeated).toMatchObject({
      submittedFirstName: "Anna typo",
      submittedLastName: "Popesku typo",
      submittedEmail: null,
      submittedRegion: "Бельцы",
    });

    await expect(
      updateCanonicalClientProfile(
        client.id,
        {
          firstName: "Ana-Maria",
          lastName: "Popescu",
          phone: testPhone,
          phoneNormalized: testPhoneNormalized,
          email: "ana@example.test",
          region: "Кишинёв",
        },
        "integration-manager",
        db,
      ),
    ).resolves.toEqual({ outcome: "updated" });
    const audit = await db.clientProfileAudit.findFirstOrThrow({
      where: { clientId: client.id },
    });
    expect(audit).toMatchObject({ actor: "integration-manager" });
    expect(audit.before).toMatchObject({ firstName: "Ana" });
    expect(audit.after).toMatchObject({ firstName: "Ana-Maria" });
    expect(await db.order.findUniqueOrThrow({ where: { id: firstId } })).toMatchObject({
      submittedFirstName: "Ana",
    });

    const conflictPhone = `+373 7${runSuffix}`;
    const conflictNormalized = `+3737${runSuffix}`;
    const conflict = await db.client.create({
      data: {
        firstName: "Conflict",
        lastName: "Profile",
        phone: conflictPhone,
        phoneNormalized: conflictNormalized,
        region: "Кишинёв",
      },
    });
    await expect(
      updateCanonicalClientProfile(
        client.id,
        {
          firstName: "Ana-Maria",
          lastName: "Popescu",
          phone: conflictPhone,
          phoneNormalized: conflictNormalized,
          email: null,
          region: "Кишинёв",
        },
        "integration-manager",
        db,
      ),
    ).resolves.toEqual({ outcome: "phone_conflict" });
    await db.client.delete({ where: { id: conflict.id } });
  }, 20_000);

  test("snapshots both fixed prices and never rewrites old items after catalogue changes", async () => {
    await db.productCatalog.create({
      data: {
        slug: priceTestSlug,
        sku: "TEST",
        retailPrice: 125.5,
        distributorPrice: 80.25,
      },
    });
    const firstId = `test-prices-first-${process.pid}-${Date.now()}`;
    const input = {
      requestId: firstId,
      firstName: "Test",
      lastName: "Snapshot",
      phone: testPhone,
      phoneNormalized: testPhoneNormalized,
      region: "Кишинёв",
      type: "order" as const,
      telegramPayload: () => "test price payload",
      products: [{ slug: priceTestSlug, quantity: 2 }],
    };
    await expect(saveApplicationToDb(input, db)).resolves.toEqual({
      success: true,
      orderId: firstId,
      orderNumber: expect.any(Number),
      disposition: "created",
    });
    await db.productCatalog.update({
      where: { slug: priceTestSlug },
      data: { retailPrice: 140, distributorPrice: 90 },
    });
    const secondId = `test-prices-second-${process.pid}-${Date.now()}`;
    await expect(saveApplicationToDb({ ...input, requestId: secondId }, db)).resolves.toEqual({
      success: true,
      orderId: secondId,
      orderNumber: expect.any(Number),
      disposition: "created",
    });
    const first = await db.orderItem.findFirstOrThrow({
      where: { orderId: firstId },
    });
    const second = await db.orderItem.findFirstOrThrow({
      where: { orderId: secondId },
    });
    expect(first).toMatchObject({
      retailPriceAtPurchase: 125.5,
      distributorPriceAtPurchase: 80.25,
      priceAtPurchase: 125.5,
    });
    expect(second).toMatchObject({
      retailPriceAtPurchase: 140,
      distributorPriceAtPurchase: 90,
    });
    await deleteOrderFromDb(firstId, db);
    await deleteOrderFromDb(secondId, db);
  }, 20_000);

  test("persists idempotency across concurrent requests, replays success and retries only definite failure", async () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const firstId = `test-idempotency-a-${suffix}`;
    const secondId = `test-idempotency-b-${suffix}`;
    const context = {
      keyHash: `test-key-hash-${suffix}`,
      payloadHash: `test-payload-hash-${suffix}`,
      now: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    };
    const base = {
      firstName: "Test",
      lastName: "Idempotency",
      phone: testPhone,
      phoneNormalized: testPhoneNormalized,
      region: "Кишинёв",
      type: "order" as const,
      telegramPayload: () => "test idempotency payload",
      products: [{ slug: "solaris-body-lotion", quantity: 1 }],
    };

    const concurrent = await Promise.all([
      saveApplicationToDb({ ...base, requestId: firstId }, db, context),
      saveApplicationToDb({ ...base, requestId: secondId }, db, context),
    ]);
    const created = concurrent.find((result) => result.success && result.disposition === "created");
    const waiting = concurrent.find((result) => result.success && result.disposition === "in_progress");
    expect(created?.success).toBe(true);
    expect(waiting?.success).toBe(true);
    if (!created?.success) throw new Error("Expected one created idempotent request");
    expect(created.orderNumber).toBeGreaterThanOrEqual(10000000);
    expect(created.orderNumber).toBeLessThanOrEqual(99999999);
    expect(waiting).toMatchObject({ orderId: created.orderId, orderNumber: created.orderNumber });
    idempotencyOrderIds.push(created.orderId);
    expect(await db.order.count({ where: { id: { in: [firstId, secondId] } } })).toBe(1);

    await expect(completeApplicationDelivery(created.orderId, `tg-${suffix}`, db)).resolves.toBe(true);
    await expect(
      saveApplicationToDb({ ...base, requestId: `test-idempotency-replay-${suffix}` }, db, context),
    ).resolves.toEqual({
      success: true,
      orderId: created.orderId,
      orderNumber: created.orderNumber,
      disposition: "replay",
    });
    await expect(
      saveApplicationToDb({ ...base, requestId: `test-idempotency-conflict-${suffix}` }, db, {
        ...context,
        payloadHash: `${context.payloadHash}-different`,
      }),
    ).resolves.toMatchObject({ success: false, disposition: "conflict" });

    const retryId = `test-idempotency-retry-${suffix}`;
    const retryContext = { ...context, keyHash: `${context.keyHash}-retry` };
    const initialRetry = await saveApplicationToDb({ ...base, requestId: retryId }, db, retryContext);
    expect(initialRetry).toMatchObject({
      success: true,
      orderId: retryId,
      disposition: "created",
    });
    if (!initialRetry.success) throw new Error("Expected the retry order to be persisted");
    expect(initialRetry.orderNumber).not.toBe(created.orderNumber);
    idempotencyOrderIds.push(retryId);
    await expect(markApplicationDeliveryFailed(retryId, "NETWORK_ERROR", db)).resolves.toBe(true);
    await expect(
      saveApplicationToDb({ ...base, requestId: `test-idempotency-unused-${suffix}` }, db, retryContext),
    ).resolves.toEqual({
      success: true,
      orderId: retryId,
      orderNumber: initialRetry.orderNumber,
      disposition: "retry",
    });

    const expiredFirstId = `test-idempotency-expired-a-${suffix}`;
    const expiredSecondId = `test-idempotency-expired-b-${suffix}`;
    const expiredContext = {
      ...context,
      keyHash: `${context.keyHash}-expired`,
      now: new Date("2030-01-01T00:00:00.000Z"),
      expiresAt: new Date("2030-01-01T00:00:01.000Z"),
    };
    await expect(
      saveApplicationToDb({ ...base, requestId: expiredFirstId }, db, expiredContext),
    ).resolves.toMatchObject({
      success: true,
      disposition: "created",
    });
    const reused = await saveApplicationToDb({ ...base, requestId: expiredSecondId }, db, {
      ...expiredContext,
      now: new Date("2030-01-01T00:00:02.000Z"),
      expiresAt: new Date("2030-01-02T00:00:02.000Z"),
    });
    expect(reused).toMatchObject({
      success: true,
      orderId: expiredSecondId,
      disposition: "created",
    });
    idempotencyOrderIds.push(expiredFirstId, expiredSecondId);
  }, 60_000);

  test("shares a rate-limit counter across independent serverless instances", async () => {
    const clientKey = Buffer.from(`rate-limit-${process.pid}-${Date.now()}`)
      .toString("base64url")
      .padEnd(43, "a")
      .slice(0, 43);
    rateLimitClientKeys.push(clientKey);
    const increment = createPrismaRateLimitIncrement(db);
    const firstInstance = createApplicationRateLimitGuard({
      limit: 2,
      now: () => 1_800_000_000_000,
      increment,
    });
    const secondInstance = createApplicationRateLimitGuard({
      limit: 2,
      now: () => 1_800_000_000_000,
      increment,
    });
    const signedRequest = new Request("https://crm.example/api/applications", {
      headers: { "x-dr-nona-client-key": clientKey },
    });

    await expect(firstInstance(signedRequest)).resolves.toMatchObject({
      allowed: true,
    });
    await expect(secondInstance(signedRequest)).resolves.toMatchObject({
      allowed: true,
    });
    await expect(firstInstance(signedRequest)).resolves.toMatchObject({
      allowed: false,
      reason: "limit",
    });
    await expect(db.applicationRateLimitBucket.count({ where: { clientKey } })).resolves.toBe(1);
  }, 20_000);

  test("retries explicit Telegram failures with backoff and never duplicates a delivered message", async () => {
    const orderId = `test-outbox-${process.pid}-${Date.now()}`;
    await expect(
      saveApplicationToDb(
        {
          requestId: orderId,
          firstName: "Outbox",
          lastName: "Test",
          phone: testPhone,
          phoneNormalized: testPhoneNormalized,
          region: "Кишинёв",
          type: "order",
          telegramPayload: () => "durable payload",
          products: [{ slug: "solaris-body-lotion", quantity: 1 }],
        },
        db,
      ),
    ).resolves.toMatchObject({ success: true, orderId });
    const failedSender = vi.fn(async () => ({
      provider: "telegram" as const,
      status: "failed" as const,
      statusCode: 500,
      errorCode: "HTTP_500",
      durationMs: 1,
    }));
    const start = new Date("2030-01-01T00:00:00.000Z");
    await expect(deliverTelegramOutbox(orderId, failedSender, { db, now: start })).resolves.toMatchObject({
      delivery: "pending",
      attempts: 1,
    });
    await deliverTelegramOutbox(orderId, failedSender, { db, now: start });
    expect(failedSender).toHaveBeenCalledOnce();

    const sentSender = vi.fn(async () => ({
      provider: "telegram" as const,
      status: "sent" as const,
      providerMessageId: `tg-outbox-${Date.now()}`,
      durationMs: 1,
    }));
    await expect(
      deliverTelegramOutbox(orderId, sentSender, {
        db,
        now: new Date(start.getTime() + 61_000),
      }),
    ).resolves.toMatchObject({
      delivery: "sent",
      state: "DELIVERED",
      attempts: 2,
    });
    await deliverTelegramOutbox(orderId, sentSender, {
      db,
      now: new Date(start.getTime() + 120_000),
    });
    expect(sentSender).toHaveBeenCalledOnce();
    await deleteOrderFromDb(orderId, db);
  }, 20_000);

  test("holds uncertain Telegram outcomes for review and supports explicit rearm or cancel", async () => {
    const orderId = `test-outbox-review-${process.pid}-${Date.now()}`;
    await saveApplicationToDb(
      {
        requestId: orderId,
        firstName: "Review",
        lastName: "Test",
        phone: testPhone,
        phoneNormalized: testPhoneNormalized,
        region: "Кишинёв",
        type: "order",
        telegramPayload: () => "review payload",
        products: [{ slug: "solaris-body-lotion", quantity: 1 }],
      },
      db,
    );
    await expect(
      deliverTelegramOutbox(
        orderId,
        async () => ({
          provider: "telegram",
          status: "failed",
          errorCode: "NETWORK_ERROR",
          durationMs: 1,
        }),
        { db, now: new Date("2030-01-01T00:00:00.000Z") },
      ),
    ).resolves.toMatchObject({ delivery: "failed", state: "NEEDS_REVIEW" });
    await expect(rearmTelegramOutbox(orderId, db)).resolves.toBe(true);
    await expect(cancelTelegramOutbox(orderId, db)).resolves.toBe(true);
    await expect(
      db.telegramOutbox.findUnique({
        where: { orderId },
        select: { state: true },
      }),
    ).resolves.toEqual({
      state: "CANCELLED",
    });
    await deleteOrderFromDb(orderId, db);
  }, 20_000);
});
