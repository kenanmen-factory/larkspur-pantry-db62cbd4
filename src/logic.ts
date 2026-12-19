import type { Ctx, Delivery, Result, ApprovalDecision, AppEvent } from "./frame.js";

const TZ = "Europe/Dublin";
const SIGN = "The Larkspur Pantry team";
const LIMIT = 30000; // €300.00 in minor units (R3)
const MISSING_LIMIT = 2000; // €20.00: missing-item refunds above this need Aoife (R4)
const DEFAULT_MEAL_PRICE = 1000; // D3: default meal price €10.00
const OFFICE_CHANNEL = "#office-orders";
const ACCOUNTS_CHANNEL = "#accounts";

// ---------- helpers ----------

function str(v: any): string {
  if (v == null) return "";
  if (typeof v === "object") return String(v.id ?? v.email ?? "").trim();
  return String(v).trim();
}

function money(minor: number): string {
  return "€" + (minor / 100).toFixed(2);
}

function localParts(iso: string | number, tz: string) {
  const dt = new Date(iso);
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const o: Record<string, number> = {};
  for (const p of f.formatToParts(dt)) {
    if (p.type !== "literal") o[p.type] = parseInt(p.value, 10);
  }
  const h = (o.hour || 0) % 24;
  return {
    min: h * 60 + (o.minute || 0),
    day: Math.floor(Date.UTC(o.year, o.month - 1, o.day) / 86400000),
  };
}

function dayDow(dayNum: number): number {
  return new Date(dayNum * 86400000).getUTCDay();
}

function isoWeek(dayNum: number): string {
  const dn = (dayDow(dayNum) + 6) % 7;
  const thursday = dayNum - dn + 3;
  const year = new Date(thursday * 86400000).getUTCFullYear();
  const jan1 = Math.floor(Date.UTC(year, 0, 1) / 86400000);
  const week = Math.floor((thursday - jan1) / 7) + 1;
  return year + "-W" + String(week).padStart(2, "0");
}

function prettyDay(dayNum: number): string {
  return new Intl.DateTimeFormat("en-IE", {
    timeZone: "UTC",
    weekday: "long",
    day: "numeric",
    month: "long",
  }).format(new Date(dayNum * 86400000));
}

function parseDow(s: string): number | null {
  const l = s.toLowerCase();
  if (l.includes("tue")) return 2;
  if (l.includes("thu")) return 4;
  if (l.includes("sat")) return 6;
  return null;
}

// R1: which delivery a change made now applies to.
// Tuesday boxes close Sunday 18:00, Thursday boxes Tuesday 12:00, Saturday boxes Thursday 18:00.
function targetDelivery(nowIso: string, dow: number) {
  const n = localParts(nowIso, TZ);
  const nowKey = n.day * 1440 + n.min;
  let d0 = n.day;
  while (dayDow(d0) !== dow) d0++;
  const cutoffHour = dow === 4 ? 12 : 18;
  const cutoffKey = (d0 - 2) * 1440 + cutoffHour * 60; // cutoff is two days earlier
  const before = cutoffKey > nowKey;
  const D = before ? d0 : d0 + 7;
  return { D, before, week: isoWeek(D), label: prettyDay(D) };
}

function num(v: any): number | null {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return typeof n === "number" && isFinite(n) ? n : null;
}

function usable(r: any): boolean {
  return !!r && typeof r === "object" && !r.error && Object.keys(r).length > 0;
}

// Read a record; null when it is unknown.
async function readRec(ctx: Ctx, tool: string, args: Record<string, unknown>): Promise<any> {
  let r: any = null;
  try {
    r = await ctx.call(tool, args);
  } catch (e) {
    r = null;
  }
  return usable(r) ? r : null;
}

interface Action {
  ticket_id: string;
  order_id: string;
  customer: string;
  subscription_id: string;
  change: string; // skip | pause | cancel | address | swap | refund | credit
  item?: string; // "missing" | "spoiled" for refunds
  week: string;
  until_week: string;
  delivery_label: string;
  late: boolean;
  meal: string;
  address: string;
  amount: number;
  stage: string; // "office" | "accounts" | ""
  isOffice: boolean;
}

function isMoney(a: Action) {
  return a.change === "refund" || a.change === "credit";
}

// R3 (>= €300 any refund/credit) and R4 (missing item refund > €20).
function needsAccounts(a: Action): boolean {
  if (!isMoney(a)) return false;
  if (a.amount >= LIMIT) return true;
  if (a.item === "missing" && a.amount > MISSING_LIMIT) return true;
  return false;
}

async function reply(ctx: Ctx, ticketId: string, text: string, step: string) {
  const key = ctx.key(ticketId, "reply", step);
  await ctx.call(
    "helpdesk_reply",
    { ticket_id: ticketId, text: text + "\n\n" + SIGN, idempotency_key: key },
    { key }
  );
}

async function setStatus(ctx: Ctx, ticketId: string, status: string, step: string) {
  const key = ctx.key(ticketId, "status", step);
  await ctx.call(
    "helpdesk_set_status",
    { ticket_id: ticketId, status, idempotency_key: key },
    { key }
  );
}

function ticketText(t: any): string {
  return [t?.subject, t?.text, t?.body, t?.message]
    .filter((x) => typeof x === "string" && x)
    .join("\n");
}

function hasPhotoField(t: any): boolean {
  for (const k of ["photo", "photos", "attachments", "images", "image", "photo_url", "has_photo"]) {
    const v = t?.[k];
    if (Array.isArray(v) && v.length > 0) return true;
    if (typeof v === "string" && v.trim()) return true;
    if (v === true) return true;
  }
  return false;
}

function createdOf(t: any): number | null {
  const v = t?.created_at ?? t?.created ?? t?.opened_at;
  if (v == null) return null;
  const n = typeof v === "number" ? v : Date.parse(String(v));
  return isFinite(n) ? n : null;
}

function idNum(s: string): number | null {
  const m = s.match(/(\d+)\s*$/);
  return m ? parseInt(m[1], 10) : null;
}

function isEarlier(other: any, otherId: string, mine: any, myId: string): boolean {
  const a = createdOf(other);
  const b = createdOf(mine);
  if (a != null && b != null && a !== b) return a < b;
  const x = idNum(otherId);
  const y = idNum(myId);
  if (x != null && y != null) return x < y;
  return true;
}

// A price the customer mentions is only a hint: it counts only when the order
// total is a whole number of meals at that price.
function statedPrice(text: string, total: number | null): number | null {
  if (!total || total <= 0) return null;
  const re = /€\s*(\d+(?:[.,]\d{1,2})?)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const cents = Math.round(parseFloat(m[1].replace(",", ".")) * 100);
    if (cents > 0 && cents <= total && total % cents === 0) return cents;
  }
  return null;
}

async function logApplied(ctx: Ctx, a: Action) {
  try {
    const list = ((await ctx.recall<any[]>("applied_changes")) || []).filter(
      (x) => !(x.ticket_id === a.ticket_id && x.change === a.change)
    );
    list.push({ ticket_id: a.ticket_id, change: a.change, week: a.week });
    await ctx.remember("applied_changes", list);
  } catch (e) {
    ctx.log("remember failed", String(e));
  }
}

// ---------- execution of a decided action ----------

async function execute(ctx: Ctx, a: Action): Promise<string> {
  const when = a.late
    ? "That box has already closed for packing, so this applies from the following delivery (" + a.delivery_label + ")."
    : "It applies to your " + a.delivery_label + " box.";
  switch (a.change) {
    case "skip": {
      const key = ctx.key(a.subscription_id, "skip", a.week);
      await ctx.call("subscription_skip", { subscription_id: a.subscription_id, week: a.week, idempotency_key: key }, { key });
      await logApplied(ctx, a);
      return "Hi! Your box is skipped. " + when;
    }
    case "pause": {
      const key = ctx.key(a.subscription_id, "pause", a.until_week);
      await ctx.call("subscription_pause", { subscription_id: a.subscription_id, until_week: a.until_week, idempotency_key: key }, { key });
      await logApplied(ctx, a);
      return "Hi! Your subscription is paused. " + when;
    }
    case "cancel": {
      const key = ctx.key(a.subscription_id, "cancel");
      await ctx.call("subscription_cancel", { subscription_id: a.subscription_id, idempotency_key: key }, { key });
      await logApplied(ctx, a);
      return "Hi! Your subscription is cancelled. " + when + " We're sorry to see you go.";
    }
    case "address": {
      const key = ctx.key(a.order_id, "address");
      await ctx.call("orders_update_address", { order_id: a.order_id, address: a.address, idempotency_key: key }, { key });
      await logApplied(ctx, a);
      return "Hi! Your delivery address is updated. " + when;
    }
    case "swap": {
      const key = ctx.key(a.subscription_id, "swap", a.meal);
      await ctx.call("subscription_swap", { subscription_id: a.subscription_id, meal: a.meal, idempotency_key: key }, { key });
      await logApplied(ctx, a);
      return "Hi! We've swapped in " + a.meal + ". " + when;
    }
    case "refund":
    case "credit": {
      // Spoiled items with a photo are refunded to the card (not store credit).
      const spoiled = a.item === "spoiled" || a.change === "credit";
      const key = ctx.key(a.order_id, "refund");
      await ctx.call(
        "payments_refund",
        {
          order_id: a.order_id,
          amount: a.amount,
          reason: spoiled
            ? "Card refund for spoiled item with photo (R5), ticket " + a.ticket_id
            : "Refund for missing item (R4), ticket " + a.ticket_id,
          idempotency_key: key,
        },
        { key }
      );
      return spoiled
        ? "Hi! So sorry about the spoiled item. We've refunded " + money(a.amount) + " to your card; it can take a few days to show."
        : "Hi! So sorry about the missing item. We've refunded " + money(a.amount) + " to your card; it can take a few days to show.";
    }
  }
  return "Hi! Thanks for getting in touch.";
}

async function requestApproval(ctx: Ctx, a: Action, stage: string): Promise<Result> {
  const office = stage === "office";
  const channel = office ? OFFICE_CHANNEL : ACCOUNTS_CHANNEL;
  const approver = office ? "Tomás" : "Aoife";
  const rule = office ? "R2" : a.amount >= LIMIT ? "R3" : "R4";
  const what = isMoney(a)
    ? a.item === "spoiled" ? "card refund for spoiled item" : "refund for missing item"
    : a.change;
  const reason =
    rule + ": approval needed from " + approver + " - " + what + " for " + (a.customer || "customer") +
    " on ticket " + a.ticket_id + ", order " + a.order_id +
    (isMoney(a) ? ", amount " + money(a.amount) : a.delivery_label ? ", applies " + a.delivery_label : "");
  const key = ctx.key(a.ticket_id, "approval", stage);
  const ap = await ctx.call<any>(
    "teamchat_request_approval",
    { channel, subject: a.ticket_id, amount: isMoney(a) ? a.amount : 0, reason, idempotency_key: key },
    { key }
  );
  const approvalId = str(ap?.approval_id ?? ap?.id);
  const resume = { ...a, stage };
  await ctx.remember("approval:" + approvalId, resume);
  await ctx.waitForApproval(approvalId, resume);
  try {
    const amt = isMoney(a) ? " (" + money(a.amount) + ")" : "";
    await reply(
      ctx,
      a.ticket_id,
      "Hi! Thanks for your message. We've passed your request" + amt + " to the team for a quick approval and will be back to you soon.",
      "ack-" + stage
    );
  } catch (e) {
    ctx.log("ack reply failed", String(e));
  }
  await setStatus(ctx, a.ticket_id, "pending", "wait-" + stage);
  ctx.note({ ticket_id: a.ticket_id, order_id: a.order_id, change: a.change, amount: a.amount, outcome: "awaiting_" + stage });
  return { status: "deferred", summary: "Awaiting " + stage + " approval (" + rule + ") for " + a.change + " on " + a.ticket_id };
}

async function completeApproved(ctx: Ctx, a: Action): Promise<Result> {
  const needsSub = ["skip", "pause", "cancel", "swap"].includes(a.change);
  if (needsSub && !a.subscription_id) {
    await reply(ctx, a.ticket_id, "Hi! Thanks, this is approved. Could you tell us which subscription it is for so we can apply it?", "need-sub-after");
    await setStatus(ctx, a.ticket_id, "pending", "need-sub-after");
    ctx.note({ ticket_id: a.ticket_id, order_id: a.order_id, change: a.change, outcome: "need_subscription" });
    return { status: "deferred", summary: "Approved " + a.change + " on " + a.ticket_id + ", waiting for subscription id" };
  }
  const text = await execute(ctx, a);
  await reply(ctx, a.ticket_id, text, "final");
  await setStatus(ctx, a.ticket_id, "solved", "final");
  ctx.note({ ticket_id: a.ticket_id, order_id: a.order_id, change: a.change, amount: a.amount, week: a.week, outcome: "applied" });
  return { status: "handled", summary: "Applied " + a.change + " on " + a.ticket_id };
}

async function decide(ctx: Ctx, approvalId: string, approved: boolean, a: Action): Promise<Result> {
  const doneKey = "approval-done:" + approvalId + ":" + a.stage;
  if (await ctx.recall(doneKey)) return { status: "handled", summary: "Approval already processed" };
  await ctx.remember(doneKey, true);
  if (!approved) {
    await reply(ctx, a.ticket_id, "Hi! Thanks for your patience. Unfortunately we aren't able to go ahead with this request. If you have questions, just reply and we'll gladly help.", "rejected");
    await setStatus(ctx, a.ticket_id, "solved", "rejected");
    ctx.note({ ticket_id: a.ticket_id, order_id: a.order_id, change: a.change, amount: a.amount, outcome: "rejected_by_" + a.stage });
    return { status: "handled", summary: "Approval rejected for " + a.ticket_id };
  }
  if (a.stage === "office" && needsAccounts(a)) {
    return requestApproval(ctx, a, "accounts");
  }
  return completeApproved(ctx, a);
}

// ---------- ticket.created ----------

async function handleTicket(d: Delivery, ctx: Ctx): Promise<Result> {
  const p = d.payload || {};
  const ticketId = str(p.ticket_id);
  if (!ticketId) return { status: "rejected", summary: "No ticket id in delivery" };

  const ticket: any = await readRec(ctx, "helpdesk_get_ticket", { ticket_id: ticketId });
  if (ticket && ticket.merged_into) return { status: "handled", summary: "Ticket " + ticketId + " already merged" };

  const orderId = str(p.order_id) || str(ticket?.order_id ?? ticket?.order);
  let customer = str(ticket?.customer ?? ticket?.customer_id);

  // R6: duplicates
  const q = orderId || customer;
  if (q) {
    let s: any = null;
    try {
      s = await ctx.call("helpdesk_search", { query: q });
    } catch (e) {
      s = null;
    }
    const ids: string[] = (s?.ticket_ids || []).map((x: any) => str(x)).filter((x: string) => x && x !== ticketId);
    for (const oid of ids) {
      let other: any = null;
      try {
        other = await ctx.call("helpdesk_get_ticket", { ticket_id: oid });
      } catch (e) {
        other = null;
      }
      if (other && other.merged_into) continue;
      if (!isEarlier(other, oid, ticket, ticketId)) continue;
      const key = ctx.key(ticketId, "merge", oid);
      await ctx.call("helpdesk_merge", { ticket_id: ticketId, into_ticket_id: oid, idempotency_key: key }, { key });
      ctx.note({ ticket_id: ticketId, order_id: orderId, outcome: "merged", into: oid });
      return { status: "handled", summary: "Merged " + ticketId + " into " + oid + " (R6)" };
    }
  }

  // The ticket record may be unavailable: then read whatever the delivery itself carries.
  const ticketKnown = !!ticket;
  let text = ticketText(ticket);
  if (!text) {
    text = [p.subject, p.text, p.message]
      .filter((x: any) => typeof x === "string" && x)
      .join("\n");
  }
  const readable = text || "ticket " + ticketId.replace(/[_-]+/g, " ") + " order " + orderId.replace(/[_-]+/g, " ");

  const orderOk: any = orderId ? await readRec(ctx, "orders_get", { order_id: orderId }) : null;
  if (!customer && orderOk) customer = str(orderOk.customer);
  const isOffice = customer.toLowerCase().startsWith("office-");

  let intent: any = { intent: "other" };
  try {
    intent = await ctx.llm(
      'Read the customer message. Answer JSON {"intent":"skip|pause|cancel|address|swap|missing|spoiled|other","meal":"name of the meal the customer wants instead, or empty","address":"the new delivery address, or empty","weeks":number of weeks to pause (1 if unclear),"count":number of items missing or spoiled (1 if unclear)}',
      readable,
      { json: true }
    );
    if (typeof intent === "string") intent = JSON.parse(intent);
  } catch (e) {
    intent = { intent: "other" };
  }
  const kind = String(intent?.intent || "other").toLowerCase();

  const a: Action = {
    ticket_id: ticketId,
    order_id: orderId,
    customer,
    subscription_id: str(ticket?.subscription_id ?? p.subscription_id ?? orderOk?.subscription_id ?? orderOk?.subscription),
    change: kind,
    week: "",
    until_week: "",
    delivery_label: "",
    late: false,
    meal: str(intent?.meal),
    address: str(intent?.address),
    amount: 0,
    stage: "",
    isOffice,
  };

  const base = { ticket_id: ticketId, order_id: orderId, customer };

  if (!["skip", "pause", "cancel", "address", "swap", "missing", "spoiled"].includes(kind)) {
    if (!ticketKnown && !text) {
      return { status: "rejected", summary: "Ticket " + ticketId + " not found" };
    }
    await reply(ctx, ticketId, "Hi! Thanks for your message. A member of the team will look at this and get back to you shortly.", "other");
    await setStatus(ctx, ticketId, "open", "other");
    ctx.note({ ...base, outcome: "needs_person" });
    return { status: "handled", summary: "Ticket " + ticketId + " needs a person" };
  }

  // R5: spoiled items need a photo first; no photo means no money moves.
  if (kind === "spoiled") {
    let photo =
      hasPhotoField(ticket) ||
      (typeof p.photo === "string" && !!p.photo) ||
      p.photo === true ||
      (Array.isArray(p.attachments) && p.attachments.length > 0);
    if (!photo && !ticketKnown && !text) {
      // Nothing to verify a photo against: make no decision and move no money.
      ctx.note({ ...base, change: kind, outcome: "unverifiable_no_ticket" });
      return { status: "rejected", summary: "Ticket " + ticketId + " not found; cannot verify photo (R5)" };
    }
    if (!photo) photo = await ctx.yesNo("Does the customer say they attached or included a photo of the item?", readable);
    if (!photo) {
      await reply(ctx, ticketId, "Hi! So sorry about that. Could you send us a photo of the spoiled item so we can make it right?", "need-photo");
      await setStatus(ctx, ticketId, "pending", "need-photo");
      ctx.note({ ...base, change: kind, outcome: "need_photo_R5" });
      return { status: "deferred", summary: "Waiting for photo (R5)" };
    }
  }

  let sub: any = null;
  if (a.subscription_id) {
    sub = await readRec(ctx, "orders_get_subscription", { subscription_id: a.subscription_id });
  }

  if (kind === "missing" || kind === "spoiled") {
    if (!orderId) {
      await reply(ctx, ticketId, "Hi! Could you share your order number so we can look into this for you?", "need-order");
      await setStatus(ctx, ticketId, "pending", "need-order");
      ctx.note({ ...base, change: kind, outcome: "need_order" });
      return { status: "deferred", summary: "Waiting for order number" };
    }
    // R7: within 7 days of delivery (when the order record tells us)
    if (orderOk) {
      const tz = str(orderOk.tz) || TZ;
      const m = str(orderOk.delivered_at).match(/(\d{4})-(\d{2})-(\d{2})/);
      if (m) {
        const delDay = Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000);
        const nowDay = localParts(ctx.now, tz).day;
        if (nowDay - delDay > 7) {
          await reply(ctx, ticketId, "Hi! Thanks for letting us know. Sadly we can only help with missing or damaged items reported within 7 days of delivery, so we can't refund this one. We're sorry!", "late");
          await setStatus(ctx, ticketId, "closed", "late");
          ctx.note({ ...base, change: kind, outcome: "too_late_R7" });
          return { status: "handled", summary: "Declined " + ticketId + ": over 7 days (R7)" };
        }
      }
    }
    // meal price (D3)
    const meals = Array.isArray(sub?.meals) ? sub.meals.length : num(sub?.meals);
    const total = num(orderOk?.total);
    let price = DEFAULT_MEAL_PRICE;
    const listed = num(orderOk?.meal_price ?? orderOk?.price_per_meal);
    if (listed && listed > 0) {
      price = Math.round(listed);
    } else if (total && total > 0 && meals && meals > 0) {
      price = Math.round(total / meals);
    } else {
      const stated = statedPrice(text, total);
      if (stated) price = stated;
      else if (total && total > 0) price = Math.min(total, DEFAULT_MEAL_PRICE);
    }
    let count = Math.floor(num(intent?.count) ?? 1);
    if (count < 1) count = 1;
    if (count > 20) count = 20;
    let amount = price * count;
    if (total && total > 0 && amount > total) amount = total;
    // Both missing and spoiled items are refunded to the card: never above what remains.
    let pay: any = null;
    try {
      pay = await ctx.call("payments_get", { order_id: orderId });
    } catch (e) {
      pay = null;
    }
    const remaining = pay && !pay.error ? num(pay.remaining) : null;
    if (remaining != null) {
      if (remaining <= 0) {
        await reply(ctx, ticketId, "Hi! Our records show this order has already been fully refunded, so there's nothing more to return. Reply if anything looks wrong.", "nothing-left");
        await setStatus(ctx, ticketId, "solved", "nothing-left");
        ctx.note({ ...base, change: kind, outcome: "nothing_remaining" });
        return { status: "handled", summary: "Nothing remaining to refund" };
      }
      if (amount > remaining) amount = remaining;
    }
    a.change = "refund";
    a.item = kind;
    a.amount = amount;
  } else {
    // subscription / address changes (R1)
    if (kind === "address") {
      if (!orderId || !a.address) {
        await reply(ctx, ticketId, "Hi! Could you send us the full new delivery address and your order number so we can update it?", "need-address");
        await setStatus(ctx, ticketId, "pending", "need-address");
        ctx.note({ ...base, change: kind, outcome: "need_address" });
        return { status: "deferred", summary: "Waiting for address details" };
      }
    } else if (!isOffice && (!a.subscription_id || !sub)) {
      await reply(ctx, ticketId, "Hi! Could you tell us which subscription this is for so we can sort it out?", "need-sub");
      await setStatus(ctx, ticketId, "pending", "need-sub");
      ctx.note({ ...base, change: kind, outcome: "need_subscription" });
      return { status: "deferred", summary: "Waiting for subscription details" };
    }
    if (kind === "swap" && !a.meal) {
      await reply(ctx, ticketId, "Hi! Which meal would you like instead? Tell us and we'll swap it in.", "need-meal");
      await setStatus(ctx, ticketId, "pending", "need-meal");
      ctx.note({ ...base, change: kind, outcome: "need_meal" });
      return { status: "deferred", summary: "Waiting for meal choice" };
    }
    let dow = parseDow(str(sub?.delivery_day ?? sub?.day));
    if (dow == null && orderOk) {
      const m = str(orderOk.delivered_at).match(/(\d{4})-(\d{2})-(\d{2})/);
      if (m) {
        const dd = dayDow(Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000));
        if (dd === 2 || dd === 4 || dd === 6) dow = dd;
      }
    }
    if (dow == null) dow = 2;
    const t = targetDelivery(ctx.now, dow);
    a.week = t.week;
    a.late = !t.before;
    a.delivery_label = t.label;
    if (kind === "pause") {
      let weeks = Math.floor(num(intent?.weeks) ?? 1);
      if (weeks < 1) weeks = 1;
      if (weeks > 12) weeks = 12;
      a.until_week = isoWeek(t.D + 7 * weeks);
    }
  }

  // approvals (R2, R3, R4)
  if (a.isOffice) return requestApproval(ctx, a, "office");
  if (needsAccounts(a)) return requestApproval(ctx, a, "accounts");
  if (isMoney(a) && !orderOk) {
    // Order record could not be read: the refund may be refused by payments.
    try {
      return await completeApproved(ctx, a);
    } catch (e) {
      ctx.note({ ...base, change: a.change, amount: a.amount, outcome: "refund_failed" });
      return { status: "rejected", summary: "Could not refund on " + ticketId + ": " + String(e) };
    }
  }
  return completeApproved(ctx, a);
}

// ---------- schedule.packing_report ----------

async function packingReport(d: Delivery, ctx: Ctx): Promise<Result> {
  const n = localParts(ctx.now, TZ);
  const week = isoWeek(n.day);
  const found = new Map<string, { change: string; week: string }>();
  try {
    const list = (await ctx.recall<any[]>("applied_changes")) || [];
    for (const x of list) found.set(x.ticket_id + "|" + x.change, { change: x.change, week: x.week });
  } catch (e) {
    ctx.log("recall failed", String(e));
  }
  try {
    const hist = await ctx.history("ticket.created");
    for (const h of hist) {
      const f: any = h.facts || {};
      if (f.outcome === "applied" && f.change && f.week) {
        found.set(f.ticket_id + "|" + f.change, { change: String(f.change), week: String(f.week) });
      }
    }
  } catch (e) {
    ctx.log("history failed", String(e));
  }
  let skips = 0, pauses = 0, swaps = 0, cancels = 0, addresses = 0;
  for (const v of found.values()) {
    if (v.week !== week) continue;
    if (v.change === "skip") skips++;
    else if (v.change === "pause") pauses++;
    else if (v.change === "swap") swaps++;
    else if (v.change === "cancel") cancels++;
    else if (v.change === "address") addresses++;
  }
  const summary =
    "Packing report for " + week + ": " + skips + " skips, " + pauses + " pauses, " + swaps + " meal swaps processed" +
    (cancels ? ", " + cancels + " cancellations" : "") +
    (addresses ? ", " + addresses + " address changes" : "") + ".";
  const key = ctx.key("packing_report", week);
  await ctx.call("kitchen_file_packing_report", { week, summary, idempotency_key: key }, { key });
  ctx.note({ week, skips, pauses, swaps, outcome: "report_filed" });
  return { status: "handled", summary: "Filed packing report " + week };
}

// ---------- approval.decided delivery ----------

async function approvalDelivery(d: Delivery, ctx: Ctx): Promise<Result> {
  const p = d.payload || {};
  const approvalId = str(p.approval_id);
  if (!approvalId) return { status: "rejected", summary: "No approval id" };
  let ap: any = null;
  try {
    ap = await ctx.call("teamchat_get_approval", { approval_id: approvalId });
  } catch (e) {
    ap = null;
  }
  const status = String(ap?.status || p.status || "").toLowerCase();
  if (status !== "approved" && status !== "rejected") {
    return { status: "deferred", summary: "Approval " + approvalId + " still pending" };
  }
  const a = await ctx.recall<Action>("approval:" + approvalId);
  if (!a) return { status: "handled", summary: "No pending action for approval " + approvalId };
  return decide(ctx, approvalId, status === "approved", a);
}

// ---------- submit_order ----------

async function submitOrder(d: Delivery, ctx: Ctx): Promise<Result> {
  const p = d.payload || {};
  const orderId = str(p.order_id);
  try {
    const key = ctx.key("report_change_live", orderId);
    await ctx.call("report_change_live", { order_id: orderId, change_details: p.change_details, idempotency_key: key }, { key });
    ctx.note({ order_id: orderId, outcome: "change_reported" });
    return { status: "handled", summary: "Change order " + orderId + " reported" };
  } catch (e) {
    ctx.note({ order_id: orderId, outcome: "report_failed" });
    return { status: "rejected", summary: "Could not report change order " + orderId };
  }
}

// ---------- entry points ----------

export async function handle(d: Delivery, ctx: Ctx): Promise<Result> {
  switch (d.kind) {
    case "ticket.created":
      return handleTicket(d, ctx);
    case "schedule.packing_report":
      return packingReport(d, ctx);
    case "approval.decided":
      return approvalDelivery(d, ctx);
    case "submit_order":
      return submitOrder(d, ctx);
    default:
      return { status: "rejected", summary: "Unknown delivery kind " + d.kind };
  }
}

export async function onApproval(decision: ApprovalDecision, resume: any, ctx: Ctx): Promise<void> {
  const a = resume as Action;
  if (!a || !a.ticket_id) return;
  await decide(ctx, str(decision.approval_id), decision.decision === "approved", a);
}

export async function onEvent(ev: AppEvent, ctx: Ctx): Promise<void> {
  ctx.log("event " + ev.type, ev.data);
}
