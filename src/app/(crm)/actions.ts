"use server";

import { revalidatePath } from "next/cache";

import { Prisma } from "@prisma/client";
import { z } from "zod";

import type {
  CatalogProductView,
  ClientView,
  ConsultationSlotView,
  DashboardRange,
  DashboardStats,
  OrderStatus,
  OrdersResult,
  OrderType,
} from "@/lib/crm-types";
import { ORDER_STATUSES, ORDER_TYPES } from "@/lib/crm-types";
import { prisma } from "@/lib/prisma";
import { getProductName, products } from "@/lib/products";
import { requireCrmAccess } from "@/server/crm-auth";

import { deleteOrderFromDb } from "../../../server/applications/application-db";
import { sendTelegramApplication } from "../../../server/applications/providers/telegram-provider";
import {
  cancelTelegramOutbox,
  deliverTelegramOutbox,
  rearmTelegramOutbox,
} from "../../../server/applications/telegram-outbox";
import { fixedPriceSchema } from "../../../server/catalog/fixed-prices";
import { calculateClientInsights } from "../../../server/clients/client-insights";
import { updateCanonicalClientProfile } from "../../../server/clients/client-profile";
import {
  CONSULTATION_SLOT_MODES,
  changeConsultationSlotState,
  chisinauMinuteToDate,
  createConsultationSlot,
} from "../../../server/consultations/consultation-slots";
import { CRM_SLA_MINUTES, CRM_TIMEZONE, getSlaWindows, slaAgeMinutes } from "../../../server/operations/sla-policy";
import { parseOrderNumber } from "../../../server/orders/order-number";
import { transitionOrderStatus } from "../../../server/orders/order-status-service";
import { normalizePhone } from "../../../shared/applications/application-schema";
import { MOLDOVA_REGIONS } from "../../../shared/constants/moldova-regions";
import { aggregateDashboard, normalizeRange, startDateForRange } from "./dashboard/_components/dashboard-data";

const statusSchema = z.enum(ORDER_STATUSES);
const typeSchema = z.enum(ORDER_TYPES);

type OrderFilters = {
  status?: string;
  type?: string;
  region?: string;
  search?: string;
  from?: string;
  to?: string;
  page?: number;
};

function toStatus(value: string): OrderStatus {
  const parsed = statusSchema.safeParse(value);
  return parsed.success ? parsed.data : "NEW";
}

function toType(value: string): OrderType {
  const parsed = typeSchema.safeParse(value);
  return parsed.success ? parsed.data : "order";
}

function parseHistory(value: string | null) {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch (error) {
    console.warn("Cannot parse order session history", error);
    return [];
  }
}

export async function getDashboardStats(requestedRange: DashboardRange): Promise<DashboardStats> {
  await requireCrmAccess();
  const range = normalizeRange(requestedRange);
  const now = new Date();
  const start = startDateForRange(range, now);
  const previousStart = start ? new Date(2 * start.getTime() - now.getTime()) : undefined;
  const { todayStart, weekStart, overdueBefore } = getSlaWindows(now);
  const statusQuery = prisma.order.groupBy({
    by: ["status"],
    orderBy: { status: "asc" },
    where: { createdAt: { lt: now } },
    _count: { _all: true },
  });
  const [orders, statuses, newClients, previousNewClients, recent, todayCount, weekCount, overdueCount, oldestOverdue] =
    await prisma.$transaction(
      [
        prisma.order.findMany({
          where: { createdAt: { gte: previousStart, lt: now } },
          select: {
            createdAt: true,
            status: true,
            type: true,
            utmSource: true,
            client: { select: { region: true } },
            items: {
              select: {
                productSlug: true,
                quantity: true,
                retailPriceAtPurchase: true,
                distributorPriceAtPurchase: true,
              },
            },
          },
        }),
        statusQuery,
        prisma.client.count({ where: { createdAt: { gte: start, lt: now } } }),
        prisma.client.count({ where: { createdAt: { gte: previousStart, lt: start ?? new Date(0) } } }),
        prisma.order.findMany({
          where: { createdAt: { gte: start, lt: now } },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 8,
          select: {
            id: true,
            orderNumber: true,
            type: true,
            status: true,
            createdAt: true,
            client: { select: { firstName: true, lastName: true } },
            items: { select: { productSlug: true } },
          },
        }),
        prisma.order.count({ where: { createdAt: { gte: todayStart, lt: now } } }),
        prisma.order.count({ where: { createdAt: { gte: weekStart, lt: now } } }),
        prisma.order.count({ where: { status: "NEW", createdAt: { lte: overdueBefore } } }),
        prisma.order.findMany({
          where: { status: "NEW", createdAt: { lte: overdueBefore } },
          select: { id: true, orderNumber: true, createdAt: true },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: 5,
        }),
      ],
      { isolationLevel: "RepeatableRead" },
    );
  return aggregateDashboard({
    orders,
    range,
    now,
    newClients,
    previousNewClients,
    statuses: statuses.map((row) => ({ status: row.status, count: row._count._all })),
    productNames: new Map(products.map((product) => [product.slug, product.name])),
    recentOrders: recent.map((order) => ({
      id: order.id,
      orderNumber: order.orderNumber,
      clientName: `${order.client.firstName} ${order.client.lastName}`.trim(),
      type: order.type,
      status: toStatus(order.status),
      createdAt: order.createdAt.toISOString(),
      productNames: order.items.map((item) => getProductName(item.productSlug)),
    })),
    operations: {
      slaMinutes: CRM_SLA_MINUTES,
      timezone: CRM_TIMEZONE,
      checkedAt: now.toISOString(),
      todayCount,
      weekCount,
      overdueCount,
      oldestOverdue: oldestOverdue.map((order) => ({
        id: order.id,
        orderNumber: order.orderNumber,
        createdAt: order.createdAt.toISOString(),
        ageMinutes: slaAgeMinutes(order.createdAt, now),
      })),
    },
  });
}

export async function getOrders(filters: OrderFilters = {}): Promise<OrdersResult> {
  await requireCrmAccess();
  const page = Math.max(1, Math.trunc(filters.page ?? 1));
  const pageSize = 20;
  const where: Prisma.OrderWhereInput = {};
  const parsedStatus = statusSchema.safeParse(filters.status);
  const parsedType = typeSchema.safeParse(filters.type);

  if (parsedStatus.success) where.status = parsedStatus.data;
  if (parsedType.success) where.type = parsedType.data;
  if (filters.region) where.client = { region: filters.region };
  if (filters.search?.trim()) {
    const search = filters.search.trim();
    const orderNumber = parseOrderNumber(search);
    where.OR = [
      ...(orderNumber === undefined ? [] : [{ orderNumber }]),
      { id: { contains: search } },
      { client: { firstName: { contains: search } } },
      { client: { lastName: { contains: search } } },
      { client: { phone: { contains: search } } },
      { client: { phoneNormalized: { contains: search } } },
    ];
  }

  if (filters.from || filters.to) {
    where.createdAt = {};
    if (filters.from) where.createdAt.gte = new Date(`${filters.from}T00:00:00`);
    if (filters.to) where.createdAt.lte = new Date(`${filters.to}T23:59:59.999`);
  }

  const [total, orders] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({
      where,
      include: {
        items: true,
        telegramOutbox: true,
        customerNotifications: { orderBy: { createdAt: "desc" } },
        client: {
          include: {
            orders: {
              select: { id: true, orderNumber: true, createdAt: true, status: true, type: true },
              orderBy: { createdAt: "desc" },
              take: 8,
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  return {
    rows: orders.map((order) => ({
      id: order.id,
      orderNumber: order.orderNumber,
      createdAt: order.createdAt.toISOString(),
      type: toType(order.type),
      status: toStatus(order.status),
      comment: order.comment,
      preferredCallTime: order.preferredCallTime,
      eventDate: order.eventDate,
      eventTime: order.eventTime,
      masterclassTopic: order.masterclassTopic,
      consultationMode: order.consultationMode,
      utmSource: order.utmSource,
      utmMedium: order.utmMedium,
      utmCampaign: order.utmCampaign,
      entryPoint: order.entryPoint,
      sessionHistory: parseHistory(order.sessionHistory),
      delivery: order.telegramOutbox
        ? {
            state: order.telegramOutbox.state,
            attempts: order.telegramOutbox.attempts,
            nextAttemptAt: order.telegramOutbox.nextAttemptAt.toISOString(),
            lastErrorCode: order.telegramOutbox.lastErrorCode,
          }
        : null,
      customerNotifications: order.customerNotifications.map((notification) => ({
        id: notification.id,
        status: notification.status,
        state: notification.state,
        provider: notification.provider,
        attempts: notification.attempts,
        cost: notification.cost,
        currency: notification.currency,
        lastErrorCode: notification.lastErrorCode,
        createdAt: notification.createdAt.toISOString(),
      })),
      submitted: {
        firstName: order.submittedFirstName,
        lastName: order.submittedLastName,
        phone: order.submittedPhone,
        email: order.submittedEmail,
        region: order.submittedRegion,
      },
      client: {
        id: order.client.id,
        firstName: order.client.firstName,
        lastName: order.client.lastName,
        phone: order.client.phone,
        phoneNormalized: order.client.phoneNormalized,
        email: order.client.email,
        region: order.client.region,
        previousOrders: order.client.orders
          .filter((previous) => previous.id !== order.id)
          .map((previous) => ({
            id: previous.id,
            orderNumber: previous.orderNumber,
            createdAt: previous.createdAt.toISOString(),
            status: toStatus(previous.status),
            type: toType(previous.type),
          })),
      },
      items: order.items.map((item) => ({
        id: item.id,
        productSlug: item.productSlug,
        name: getProductName(item.productSlug),
        quantity: item.quantity,
        priceAtPurchase: item.priceAtPurchase,
      })),
    })),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

export async function getOrderRegions() {
  await requireCrmAccess();
  const regions = await prisma.client.findMany({
    distinct: ["region"],
    select: { region: true },
    orderBy: { region: "asc" },
  });
  return regions.map((entry) => entry.region).filter(Boolean);
}

export async function updateOrderStatus(orderId: string, nextStatus: string) {
  await requireCrmAccess();
  const parsedId = z.string().trim().min(1).max(100).safeParse(orderId);
  const parsedStatus = statusSchema.safeParse(nextStatus);
  if (!parsedId.success || !parsedStatus.success) {
    return { ok: false, message: "Некорректный заказ или статус." };
  }

  const result = await transitionOrderStatus(
    {
      orderId: parsedId.data,
      nextStatus: parsedStatus.data,
      source: "crm",
      actorKey: `crm:${process.env.CRM_BASIC_USER || "local-development"}`,
    },
    prisma,
  );
  if (result.outcome === "not_found") return { ok: false, message: "Заявка не найдена." };
  if (result.outcome === "invalid_transition") {
    return { ok: false, message: `Переход ${result.previousStatus} → ${result.status} запрещён.` };
  }
  if (result.outcome === "conflict") return { ok: false, message: "Статус уже изменён. Обновите список." };
  revalidatePath("/dashboard");
  revalidatePath("/orders");
  revalidatePath("/clients");
  revalidatePath("/results");
  return { ok: true, message: result.outcome === "unchanged" ? "Статус уже установлен." : "Статус обновлён." };
}

export async function retryTelegramDelivery(orderId: string) {
  await requireCrmAccess();
  const parsed = z.string().uuid().safeParse(orderId);
  if (!parsed.success) return { ok: false, message: "Некорректная заявка." };
  const updated = await rearmTelegramOutbox(parsed.data, prisma);
  if (updated) {
    const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
    const chatId = process.env.TELEGRAM_CHAT_ID?.trim() ?? "";
    if (!botToken || !chatId) return { ok: false, message: "Очередь восстановлена, но Telegram не настроен." };
    const result = await deliverTelegramOutbox(
      parsed.data,
      (payload) => sendTelegramApplication(payload, { botToken, chatId }),
      { db: prisma },
    );
    revalidatePath("/orders");
    revalidatePath("/dashboard");
    return result.delivery === "sent"
      ? { ok: true, message: "Заявка доставлена в Telegram." }
      : { ok: false, message: `Повтор не завершён: ${result.state}. Заявка остаётся в CRM.` };
  }
  revalidatePath("/orders");
  revalidatePath("/dashboard");
  return { ok: false, message: "Эту доставку нельзя повторить в текущем состоянии." };
}

export async function cancelTelegramDelivery(orderId: string) {
  await requireCrmAccess();
  const parsed = z.string().uuid().safeParse(orderId);
  if (!parsed.success) return { ok: false, message: "Некорректная заявка." };
  const updated = await cancelTelegramOutbox(parsed.data, prisma);
  revalidatePath("/orders");
  revalidatePath("/dashboard");
  return updated
    ? { ok: true, message: "Повторная доставка отменена. Заявка сохранена в CRM." }
    : { ok: false, message: "Эту доставку нельзя отменить в текущем состоянии." };
}

export async function deleteOrder(orderId: string) {
  await requireCrmAccess();
  const parsedId = z.string().trim().min(1).max(100).safeParse(orderId);
  if (!parsedId.success) {
    return { ok: false, message: "Некорректный идентификатор заявки." };
  }

  const deleted = await deleteOrderFromDb(parsedId.data, prisma);
  if (!deleted) return { ok: false, message: "Заявка уже удалена или не найдена." };

  revalidatePath("/dashboard");
  revalidatePath("/orders");
  revalidatePath("/clients");
  revalidatePath("/results");
  return { ok: true, message: "Заявка удалена." };
}

export async function getClients(search = ""): Promise<ClientView[]> {
  await requireCrmAccess();
  const normalizedSearch = search.trim();
  const clients = await prisma.client.findMany({
    where: normalizedSearch
      ? {
          OR: [
            { firstName: { contains: normalizedSearch } },
            { lastName: { contains: normalizedSearch } },
            { phone: { contains: normalizedSearch } },
            { email: { contains: normalizedSearch } },
          ],
        }
      : undefined,
    include: {
      notes: { orderBy: { createdAt: "desc" }, take: 50 },
      profileAudits: {
        select: { id: true, actor: true, createdAt: true },
        orderBy: { createdAt: "desc" },
        take: 10,
      },
      orders: {
        include: { items: true },
        orderBy: { createdAt: "desc" },
      },
    },
    orderBy: { updatedAt: "desc" },
    take: 200,
  });

  return clients.map((client) => {
    const orderedChronologically = [...client.orders].sort(
      (left, right) => left.createdAt.getTime() - right.createdAt.getTime(),
    );
    return {
      id: client.id,
      firstName: client.firstName,
      lastName: client.lastName,
      phone: client.phone,
      phoneNormalized: client.phoneNormalized,
      email: client.email,
      region: client.region,
      createdAt: client.createdAt.toISOString(),
      updatedAt: client.updatedAt.toISOString(),
      notificationsOptedOut: Boolean(client.customerNotificationsOptOutAt),
      orderCount: client.orders.length,
      firstOrderAt: orderedChronologically[0]?.createdAt.toISOString() ?? null,
      lastOrderAt: orderedChronologically.at(-1)?.createdAt.toISOString() ?? null,
      totalValue: client.orders.reduce(
        (total, order) =>
          total +
          (order.status === "DONE"
            ? order.items.reduce(
                (orderTotal, item) =>
                  orderTotal + (item.priceAtPurchase > 0 ? item.priceAtPurchase * item.quantity : 0),
                0,
              )
            : 0),
        0,
      ),
      insights: (() => {
        const insight = calculateClientInsights(client.orders);
        return {
          ...insight,
          preferredProducts: insight.preferredProducts.map((product) => ({
            ...product,
            name: getProductName(product.slug),
          })),
        };
      })(),
      orders: client.orders.map((order) => ({
        id: order.id,
        orderNumber: order.orderNumber,
        createdAt: order.createdAt.toISOString(),
        type: toType(order.type),
        status: toStatus(order.status),
        value: order.items.reduce((total, item) => total + item.priceAtPurchase * item.quantity, 0),
      })),
      profileAudits: client.profileAudits.map((audit) => ({
        id: audit.id,
        actor: audit.actor,
        createdAt: audit.createdAt.toISOString(),
      })),
      notes: client.notes.map((note) => ({
        id: note.id,
        body: note.body,
        actor: note.actor,
        createdAt: note.createdAt.toISOString(),
      })),
    };
  });
}

const clientNoteSchema = z.string().trim().min(1).max(1200);

export async function addClientNote(clientId: string, body: string) {
  await requireCrmAccess();
  const parsedId = z.string().uuid().safeParse(clientId);
  const parsedBody = clientNoteSchema.safeParse(body);
  if (!parsedId.success || !parsedBody.success) return { ok: false, message: "Проверьте текст заметки." };
  const exists = await prisma.client.findUnique({ where: { id: parsedId.data }, select: { id: true } });
  if (!exists) return { ok: false, message: "Клиент не найден." };
  await prisma.clientNote.create({
    data: {
      clientId: parsedId.data,
      body: parsedBody.data,
      actor: (process.env.CRM_BASIC_USER || "local-development").slice(0, 160),
    },
  });
  revalidatePath("/clients");
  return { ok: true, message: "Заметка добавлена в журнал." };
}

export async function setClientNotificationOptOut(clientId: string, optedOut: boolean) {
  await requireCrmAccess();
  const parsedId = z.string().uuid().safeParse(clientId);
  const parsedValue = z.boolean().safeParse(optedOut);
  if (!parsedId.success || !parsedValue.success) return { ok: false, message: "Некорректное изменение уведомлений." };
  const client = await prisma.client.findUnique({
    where: { id: parsedId.data },
    select: { customerNotificationsOptOutAt: true },
  });
  if (!client) return { ok: false, message: "Клиент не найден." };
  const previous = Boolean(client.customerNotificationsOptOutAt);
  if (previous === parsedValue.data) return { ok: true, message: "Изменений нет." };
  await prisma.$transaction([
    prisma.client.update({
      where: { id: parsedId.data },
      data: { customerNotificationsOptOutAt: parsedValue.data ? new Date() : null },
    }),
    prisma.clientProfileAudit.create({
      data: {
        clientId: parsedId.data,
        actor: process.env.CRM_BASIC_USER || "local-development",
        before: { customerNotificationsOptOut: previous },
        after: { customerNotificationsOptOut: parsedValue.data },
      },
    }),
  ]);
  revalidatePath("/clients");
  return {
    ok: true,
    message: parsedValue.data ? "Отказ от уведомлений зафиксирован." : "Разрешение восстановлено менеджером.",
  };
}

export async function getConsultationSlots(): Promise<ConsultationSlotView[]> {
  await requireCrmAccess();
  const slots = await prisma.consultationSlot.findMany({
    include: { audits: { orderBy: { createdAt: "desc" }, take: 10 } },
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
    take: 200,
  });
  return slots.map((slot) => ({
    id: slot.id,
    startsAt: slot.startsAt.toISOString(),
    endsAt: slot.endsAt.toISOString(),
    mode: slot.mode === "offline" ? "offline" : "online",
    state: slot.state,
    reservedOrderId: slot.reservedOrderId,
    createdBy: slot.createdBy,
    audits: slot.audits.map((audit) => ({
      id: audit.id,
      actor: audit.actor,
      fromState: audit.fromState,
      toState: audit.toState,
      reason: audit.reason,
      createdAt: audit.createdAt.toISOString(),
    })),
  }));
}

const slotInputSchema = z.object({
  localStart: z.string().regex(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/u),
  durationMinutes: z.coerce.number().int().min(15).max(240),
  mode: z.enum(CONSULTATION_SLOT_MODES),
});

export async function createConsultationSlotAction(raw: z.input<typeof slotInputSchema>) {
  await requireCrmAccess();
  const parsed = slotInputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, message: "Проверьте дату, время, формат и длительность." };
  const startsAt = chisinauMinuteToDate(parsed.data.localStart);
  if (!startsAt || startsAt <= new Date())
    return { ok: false, message: "Выберите однозначное будущее время Кишинёва." };
  const endsAt = new Date(startsAt.getTime() + parsed.data.durationMinutes * 60_000);
  try {
    await createConsultationSlot(
      { startsAt, endsAt, mode: parsed.data.mode, actor: process.env.CRM_BASIC_USER || "local-development" },
      prisma,
    );
  } catch (error) {
    if (error instanceof Error && error.message === "CONSULTATION_SLOT_OVERLAP") {
      return { ok: false, message: "Новый слот пересекается с существующим." };
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2004"].includes(error.code)) {
      return { ok: false, message: "Слот с таким временем или пересечением уже существует." };
    }
    throw error;
  }
  revalidatePath("/orders");
  return { ok: true, message: "Слот опубликован." };
}

export async function changeConsultationSlotStateAction(slotId: string, nextState: string, reason = "") {
  await requireCrmAccess();
  const parsedId = z.string().uuid().safeParse(slotId);
  const parsedState = z.enum(["OPEN", "CLOSED", "CANCELLED"]).safeParse(nextState);
  const parsedReason = z.string().trim().max(300).safeParse(reason);
  if (!parsedId.success || !parsedState.success || !parsedReason.success)
    return { ok: false, message: "Некорректное изменение слота." };
  let result: Awaited<ReturnType<typeof changeConsultationSlotState>>;
  try {
    result = await changeConsultationSlotState(
      {
        slotId: parsedId.data,
        nextState: parsedState.data,
        actor: process.env.CRM_BASIC_USER || "local-development",
        reason: parsedReason.data,
      },
      prisma,
    );
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2004") {
      return { ok: false, message: "Открытие слота пересекается с другим расписанием." };
    }
    throw error;
  }
  revalidatePath("/orders");
  if (result.outcome === "updated" || result.outcome === "unchanged")
    return { ok: true, message: "Состояние слота обновлено." };
  if (result.outcome === "reserved")
    return { ok: false, message: "Зарезервированный слот изменяется через статус связанной заявки." };
  if (result.outcome === "past") return { ok: false, message: "Прошедший слот нельзя открыть повторно." };
  return { ok: false, message: "Слот изменился или не найден. Обновите страницу." };
}

const clientProfileSchema = z.object({
  firstName: z.string().trim().min(1).max(60),
  lastName: z.string().trim().min(1).max(60),
  phone: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .regex(/^[\d\s+()-]+$/u)
    .refine((value) => {
      const digits = value.replace(/\D/g, "");
      return digits.length >= 7 && digits.length <= 15;
    }),
  email: z.string().trim().email().optional().or(z.literal("")),
  region: z.enum(MOLDOVA_REGIONS),
});

export async function updateClientProfile(clientId: string, rawProfile: z.input<typeof clientProfileSchema>) {
  await requireCrmAccess();
  const actor = process.env.CRM_BASIC_USER || "local-development";
  const parsedId = z.string().uuid().safeParse(clientId);
  const parsed = clientProfileSchema.safeParse(rawProfile);
  if (!parsedId.success || !parsed.success) {
    return { ok: false, message: "Проверьте данные профиля клиента." };
  }

  const phone = normalizePhone(parsed.data.phone);
  const result = await updateCanonicalClientProfile(
    parsedId.data,
    {
      firstName: parsed.data.firstName,
      lastName: parsed.data.lastName,
      phone: phone.phone,
      phoneNormalized: phone.phoneNormalized,
      email: parsed.data.email || null,
      region: parsed.data.region,
    },
    actor,
    prisma,
  );
  if (result.outcome === "not_found") {
    return { ok: false, message: "Клиент не найден." };
  }
  if (result.outcome === "phone_conflict") {
    return {
      ok: false,
      message: "Этот телефон уже принадлежит другому профилю. Автоматическое объединение запрещено.",
    };
  }
  if (result.outcome === "no_change") {
    return { ok: true, message: "Изменений нет." };
  }
  revalidatePath("/clients");
  revalidatePath("/orders");
  revalidatePath("/dashboard");
  return { ok: true, message: "Профиль обновлён; изменение записано в журнал." };
}

export async function getCatalogProducts(): Promise<CatalogProductView[]> {
  await requireCrmAccess();
  const prices = await prisma.productCatalog.findMany();
  const priceMap = new Map(prices.map((price) => [price.slug, price]));
  return products.map((product) => {
    const price = priceMap.get(product.slug);
    return {
      ...product,
      internalPrice: price?.internalPrice ?? 0,
      retailPrice: price?.retailPrice ?? 0,
      distributorPrice: price?.distributorPrice ?? 0,
      updatedAt: price?.updatedAt.toISOString() ?? null,
    };
  });
}

export async function updateProductPrice(
  slug: string,
  _previousState: { ok: boolean; message: string },
  formData: FormData,
) {
  await requireCrmAccess();
  const product = products.find((candidate) => candidate.slug === slug);
  const retail = fixedPriceSchema.safeParse(formData.get("retailPrice"));
  const distributor = fixedPriceSchema.safeParse(formData.get("distributorPrice"));
  if (!product || !retail.success || !distributor.success) {
    return {
      ok: false,
      message: "Укажите обе утверждённые цены: от 0,01 до 1 000 000 MDL, до двух знаков после запятой.",
    };
  }

  await prisma.productCatalog.upsert({
    where: { slug },
    create: { slug, sku: product.sku, retailPrice: retail.data, distributorPrice: distributor.data },
    update: { sku: product.sku, retailPrice: retail.data, distributorPrice: distributor.data },
  });
  revalidatePath("/catalog");
  revalidatePath("/results");
  revalidatePath("/dashboard");
  return { ok: true, message: "Утверждённые цены сохранены. Снимки старых заказов не изменены." };
}
