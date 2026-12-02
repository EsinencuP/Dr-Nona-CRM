import { describe, expect, test, vi } from "vitest";

import { type ApplicationServiceDependencies, processApplication } from "../../server/applications/application-service";
import type { ProviderResult } from "../../server/applications/application-types";
import type { OrderApplicationInput } from "../../shared/applications/application-schema";

const input: OrderApplicationInput = {
  locale: "ru-MD",
  type: "order",
  firstName: "Ana",
  lastName: "Popescu",
  phone: "069 123 456",
  city: "Кишинёв",
  consentAccepted: true,
  website: "",
  productSlugs: ["lord-deodorant"],
};
const sent = (): ProviderResult => ({
  provider: "telegram",
  status: "sent",
  providerMessageId: "telegram-id",
  durationMs: 1,
});
const failed = (): ProviderResult => ({
  provider: "telegram",
  status: "failed",
  errorCode: "TEST",
  durationMs: 1,
});

function dependencies(telegram: () => Promise<ProviderResult>) {
  let persistedPayload = "";
  const saveApplication = vi.fn<NonNullable<ApplicationServiceDependencies["saveApplication"]>>(async (write) => {
    persistedPayload = write.telegramPayload(10000001);
    return {
      success: true as const,
      orderId: "request-fixed",
      orderNumber: 10000001,
      disposition: "created" as const,
    };
  });
  return {
    productsBySlug: new Map([
      [
        "lord-deodorant",
        {
          slug: "lord-deodorant",
          officialName: "Lord Deodorant",
          sku: "324001",
        },
      ],
    ]),
    sendTelegram: vi.fn(telegram),
    createRequestId: () => "request-fixed",
    now: () => new Date("2030-01-01T00:00:00.000Z"),
    logger: vi.fn(),
    saveApplication,
    deliverOutbox: vi.fn<NonNullable<ApplicationServiceDependencies["deliverOutbox"]>>(async (orderId, send) => {
      const result = await send(persistedPayload).catch(() => failed());
      return result.status === "sent"
        ? { orderId, delivery: "sent" as const, state: "DELIVERED" as const, attempts: 1 }
        : { orderId, delivery: "failed" as const, state: "TERMINAL" as const, attempts: 1 };
    }),
  };
}

describe("application service", () => {
  test.each([
    ["success", () => Promise.resolve(sent())],
    ["success", () => Promise.resolve(failed())],
    ["success", () => Promise.reject(new Error("provider failed"))],
  ])("returns %s for Telegram result", async (outcome, telegram) => {
    const result = await processApplication(input, dependencies(telegram));
    expect(result.outcome).toBe(outcome);
    expect(result.accepted).toBe(true);
  });

  test("does not send Telegram or report success when persistence fails", async () => {
    const deps = dependencies(() => Promise.resolve(sent()));
    deps.saveApplication = vi.fn(async () => ({
      success: false as const,
      disposition: "failure" as const,
      error: "database unavailable",
    }));

    const result = await processApplication(input, deps);

    expect(result).toMatchObject({ outcome: "failure", delivery: { telegram: "failed" } });
    expect(result.accepted).not.toBe(true);
    expect(deps.sendTelegram).not.toHaveBeenCalled();
    expect(deps.deliverOutbox).not.toHaveBeenCalled();
  });

  test("uses the stored short number in the Telegram message and receipt", async () => {
    const deps = dependencies(() => Promise.resolve(sent()));
    const result = await processApplication(input, deps);
    const telegramCalls = deps.sendTelegram.mock.calls as unknown as [unknown, string][];
    expect(telegramCalls[0][1]).toContain("Номер заказа: 10000001");
    expect(telegramCalls[0][1]).not.toContain("request-fixed");
    expect(result).toMatchObject({ requestId: "request-fixed", orderNumber: 10000001 });
  });

  test("passes selected quantities to the record and Telegram message", async () => {
    const deps = dependencies(() => Promise.resolve(sent()));
    await processApplication(
      {
        ...input,
        items: [{ slug: "lord-deodorant", quantity: 4 }],
      },
      deps,
    );
    const [record, message] = deps.sendTelegram.mock.calls[0] as unknown as [
      { products: Array<{ slug: string; quantity?: number }> },
      string,
    ];

    expect(record.products).toEqual([expect.objectContaining({ slug: "lord-deodorant", quantity: 4 })]);
    expect(message).toContain("Lord Deodorant × 4 шт.");
  });

  test("makes the temporary productSlugs-only quantity fallback observable", async () => {
    const deps = dependencies(() => Promise.resolve(sent()));
    await processApplication(input, deps);

    expect(deps.logger).toHaveBeenCalledWith({
      event: "application.contract.legacy_order_items",
      requestId: "request-fixed",
      fallbackQuantity: 1,
    });
    expect(deps.saveApplication).toHaveBeenCalledWith(
      expect.objectContaining({
        products: [{ slug: "lord-deodorant", quantity: 1 }],
      }),
      undefined,
      undefined,
    );
  });

  test.each([
    ["ru-MD", "Язык: RU"],
    ["ro-MD", "Язык: RO"],
  ] as const)("preserves %s from validated input through Telegram", async (locale, label) => {
    const deps = dependencies(() => Promise.resolve(sent()));
    await processApplication({ ...input, locale }, deps);
    const [record, message] = deps.sendTelegram.mock.calls[0] as unknown as [{ locale: string }, string];
    expect(record.locale).toBe(locale);
    expect(message).toContain(label);
  });

  test("maps only an order and selected product links to Telegram and database fields", async () => {
    const deps = dependencies(() => Promise.resolve(sent()));
    const result = await processApplication(input, deps);
    expect(result).toMatchObject({ type: "order", outcome: "success" });
    expect(deps.sendTelegram).toHaveBeenCalledWith(
      expect.objectContaining({ type: "order" }),
      expect.stringContaining("НОВЫЙ ЗАКАЗ"),
    );
    expect(deps.saveApplication).toHaveBeenCalledWith(
      expect.objectContaining({ type: "order", products: expect.any(Array) }),
      undefined,
      undefined,
    );
    expect(deps.saveApplication.mock.calls[0][0]).not.toHaveProperty("consultationSlotId");
    expect(deps.saveApplication.mock.calls[0][0]).not.toHaveProperty("masterclassTopic");
  });

  test("replays a completed key without creating or sending again", async () => {
    const deps = dependencies(() => Promise.resolve(sent()));
    deps.saveApplication = vi.fn(async () => ({
      success: true as const,
      orderId: "original-request",
      orderNumber: 10000002,
      disposition: "replay" as const,
    }));

    const result = await processApplication(input, deps, { idempotencyKey: "same-key" });

    expect(result).toMatchObject({
      outcome: "success",
      requestId: "original-request",
      orderNumber: 10000002,
      replayed: true,
    });
    expect(deps.sendTelegram).not.toHaveBeenCalled();
    expect(deps.deliverOutbox).not.toHaveBeenCalled();
  });

  test.each([
    ["in_progress", "in_progress"],
    ["conflict", "conflict"],
  ] as const)("returns %s without Telegram for a persistent %s decision", async (disposition, outcome) => {
    const deps = dependencies(() => Promise.resolve(sent()));
    deps.saveApplication = vi.fn(async () =>
      disposition === "conflict"
        ? { success: false as const, disposition, error: "IDEMPOTENCY_CONFLICT" }
        : { success: true as const, orderId: "original-request", orderNumber: 10000002, disposition },
    );

    const result = await processApplication(input, deps, { idempotencyKey: "same-key" });

    expect(result.outcome).toBe(outcome);
    expect(result.accepted === true).toBe(disposition === "in_progress");
    expect(deps.sendTelegram).not.toHaveBeenCalled();
  });

  test("retries a definite delivery failure with the original request ID", async () => {
    const deps = dependencies(() => Promise.resolve(sent()));
    deps.saveApplication = vi.fn(async () => ({
      success: true as const,
      orderId: "original-request",
      orderNumber: 10000002,
      disposition: "retry" as const,
    }));
    deps.deliverOutbox = vi.fn(async (orderId, send) => {
      const provider = await send("Номер заказа: 10000002");
      return provider.status === "sent"
        ? { orderId, delivery: "sent" as const, state: "DELIVERED" as const, attempts: 1 }
        : { orderId, delivery: "failed" as const, state: "TERMINAL" as const, attempts: 1 };
    });

    const result = await processApplication(input, deps, { idempotencyKey: "same-key" });

    expect(result).toMatchObject({ outcome: "success", requestId: "original-request" });
    expect(deps.sendTelegram).toHaveBeenCalledOnce();
    expect(deps.sendTelegram).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "original-request", orderNumber: 10000002 }),
      expect.stringContaining("10000002"),
    );
    expect(deps.deliverOutbox).toHaveBeenCalledWith("original-request", expect.any(Function));
  });
});
