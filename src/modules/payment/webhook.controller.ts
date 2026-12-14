import { NextFunction, Request, Response } from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { env } from "../../config/env";
import { db } from "../../config/db";
import { setCatalystSubscriptionCredentials, verifyWebhookSignature } from "./catalyst.service";
import {
    findPaymentSessionByCatalystSubscriptionId,
    findPaymentSessionByCatalystTransactionId,
    findPaymentSessionByToken,
    updatePaymentSessionStatus,
} from "./payment-session.repository";
import {
    activateSubscriptionById,
    applyProviderSubscriptionStatus,
    createSubscription,
    findSubscriptionByCatalystSubscriptionId,
    findSubscriptionByCatalystTransactionId,
    findSubscriptionByPaymentReference,
    updateSubscriptionPaymentStatusById,
    type ProviderSubscriptionStatus,
} from "../subscription/subscription.repository";
import { createUser, findUserByEmail, updateUserPlanId } from "../user/user.repository";
import { getPlans } from "../plans/plans.repository";
import {
    createWebhookLog,
    updateWebhookLog,
    type CreateWebhookLogData,
} from "./webhook-log.repository";

const ORDER_WEBHOOK_BILLING_FREQUENCY = "MONTHLY";

const ORDER_AMOUNT_PLAN_MAP: Record<number, { name: string; fallbackPlanId: number }> = {
    29: { name: "Basic", fallbackPlanId: 1 },
    59: { name: "Standard", fallbackPlanId: 3 },
    99: { name: "Premium", fallbackPlanId: 2 },
};

// CatalystPay may spell a chargeback as CHARGEBACK, CHARGED_BACK, CHARGE-BACK, etc.
function isChargebackStatus(status: string): boolean {
    const normalized = status.toUpperCase().replace(/[\s_-]/g, "");
    return normalized === "CHARGEBACK" || normalized === "CHARGEDBACK";
}

function generateWebhookUserPassword(): string {
    return crypto.randomBytes(12).toString("base64url");
}

function getSessionTokenFromPayload(payload: Record<string, unknown>): string | null {
    return (
        (payload.session_token as string | undefined) ??
        ((payload.session as Record<string, unknown> | undefined)?.token as string | undefined) ??
        null
    );
}

function getTenantReferenceSessionToken(payload: Record<string, unknown>): string | null {
    const txBlock = payload.transaction as Record<string, unknown> | undefined;
    const tenantRef =
        (txBlock?.tenant_reference_id as string | undefined) ??
        (payload.tenant_reference_id as string | undefined);

    if (!tenantRef || !tenantRef.startsWith("future-work-")) {
        return null;
    }

    // format: future-work-<userId>-<sessionToken>
    const parts = tenantRef.split("-");
    if (parts.length < 4) {
        return null;
    }

    return parts.slice(3).join("-") || null;
}

function getStringValue(payload: Record<string, unknown>, keys: string[]): string | null {
    for (const key of keys) {
        const value = payload[key];

        if (typeof value === "string" && value.trim()) {
            return value.trim();
        }
    }

    return null;
}

function getNumberValue(payload: Record<string, unknown>, keys: string[]): number | null {
    for (const key of keys) {
        const value = payload[key];

        if (typeof value === "number" && Number.isFinite(value)) {
            return value;
        }

        if (typeof value === "string" && value.trim()) {
            const parsed = Number(value.trim());

            if (Number.isFinite(parsed)) {
                return parsed;
            }
        }
    }

    return null;
}

function parseProviderAmount(value: string | null): number | null {
    if (!value) return null;
    const normalized = value.replace(/[\p{L}\p{Sc}\s]/gu, "");
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(normalized)) return null;
    const amount = Number(normalized.replace(/,/g, ""));
    return Number.isFinite(amount) && amount > 0 ? amount : null;
}

async function createUserFromSubscriptionCreateWebhook(payload: Record<string, unknown>): Promise<string> {
    const nestedSubscription = payload.subscription as Record<string, unknown> | undefined;
    const fields = { ...payload, ...(nestedSubscription ?? {}) };
    const emailValue = getStringValue(fields, ["email", "Email"]);
    const subscriptionId = getStringValue(fields, ["subscription_id", "SubscriptionId", "catalyst_subscription_id", "id"]);
    const email = emailValue?.toLowerCase() ?? null;
    const name = getStringValue(fields, ["name", "Name"]) ?? email?.split("@")[0] ?? null;
    if (!email || !/^\S+@\S+\.\S+$/.test(email) || !name || !subscriptionId) {
        return "Missing name/email/subscription_id, nothing processed";
    }

    const amount = parseProviderAmount(getStringValue(fields, ["amount", "Amount", "billing_amount", "BillingAmount"]));
    const productName = getStringValue(fields, ["product_name", "ProductName"]);
    const plans = (await getPlans()).filter((plan) => plan.is_active);
    const matchingPlan = plans.find((plan) => amount !== null && Number(plan.price) === amount)
        ?? plans.find((plan) => Boolean(productName?.toLowerCase().includes(plan.name.toLowerCase())));
    const plan = matchingPlan;
    const temporaryPassword = crypto.randomBytes(12).toString("base64url");
    const passwordHash = await bcrypt.hash(temporaryPassword, 10);
    const started = getStringValue(fields, ["start_date", "StartDate"]);
    const nextBilling = getStringValue(fields, ["next_billing_date", "NextBillingDate"]);
    const parsedStart = started ? Date.parse(started) : NaN;
    const parsedEnd = nextBilling ? Date.parse(nextBilling) : NaN;
    const startsAt = Number.isFinite(parsedStart) ? new Date(parsedStart) : new Date();
    const endsAt = Number.isFinite(parsedEnd) ? new Date(parsedEnd) : new Date(startsAt);
    if (!Number.isFinite(parsedEnd)) endsAt.setUTCMonth(endsAt.getUTCMonth() + 1);
    const ibanValue = getStringValue(fields, ["iban_last4", "IbanLast4", "iban_masked", "IbanMasked"]);

    const created = await db.transaction(async (trx) => {
        await trx.raw("select pg_advisory_xact_lock(hashtext(?))", [`catalyst-subscription:${subscriptionId}`]);
        await trx.raw("select pg_advisory_xact_lock(hashtext(?))", [`catalyst-customer:${email}`]);
        const duplicate = await trx("user_meta").where({ meta_key: "subscription_id", meta_value: subscriptionId }).first("umeta_id");
        const existingUser = await trx("users").where({ email }).first("id");
        if (duplicate || existingUser) return false;

        const [user] = await trx("users").insert({ name, email, password: passwordHash, plan_id: plan?.id ?? null })
            .returning(["id"]);
        await trx("user_meta").insert({ user_id: user.id, meta_key: "subscription_id", meta_value: subscriptionId });
        if (plan) {
            await trx("user_meta").insert([
                { user_id: user.id, meta_key: "plan_id", meta_value: String(plan.id) },
                { user_id: user.id, meta_key: "subscription_status", meta_value: "active" },
            ]);
            await trx("subscriptions").insert({
                user_id: user.id,
                plan_id: plan.id,
                plan_name: plan.name,
                price: amount ?? Number(plan.price),
                status: "active",
                payment_status: "active",
                payment_reference: getStringValue(fields, ["order_number", "OrderNumber"]) ?? subscriptionId,
                catalyst_subscription_id: subscriptionId,
                currency: getStringValue(fields, ["currency", "Currency"]) ?? env.CATALYST_CURRENCY,
                billing_frequency: getStringValue(fields, ["billing_frequency", "BillingFrequency"]) ?? "MONTHLY",
                iban_last4: ibanValue?.match(/\d{4}$/)?.[0] ?? null,
                starts_at: startsAt,
                ends_at: endsAt,
            });
        }
        return true;
    });

    if (!created) return "User already exists";
    const resultMessage = plan ? "User created" : "User created (no plan assigned)";
    try {
        await setCatalystSubscriptionCredentials(subscriptionId, { username: email, password: temporaryPassword });
        return resultMessage;
    } catch (error) {
        console.error("[webhook] Unable to deliver Future Work Academy subscription credentials", error);
        return `${resultMessage}, sending credentials to Velmora failed`;
    }
}

function getOrderCustomer(payload: Record<string, unknown>): Record<string, unknown> {
    const customer = payload.customer as Record<string, unknown> | undefined;
    const billing = payload.billing as Record<string, unknown> | undefined;
    const order = payload.order as Record<string, unknown> | undefined;
    const orderCustomer = order?.customer as Record<string, unknown> | undefined;

    return {
        ...payload,
        ...(billing ?? {}),
        ...(customer ?? {}),
        ...(orderCustomer ?? {}),
    };
}

async function createUserFromOrderWebhook(payload: Record<string, unknown>): Promise<void> {
    const customer = getOrderCustomer(payload);
    const email = getStringValue(customer, ["Email", "email", "customer_email"]);
    const name =
        getStringValue(customer, ["Name", "name", "customer_name", "full_name"]) ??
        email?.split("@")[0] ??
        null;

    if (!name || !email) {
        console.warn("[webhook] order webhook missing Name/name or Email/email, skipping user create", {
            has_name: Boolean(name),
            has_email: Boolean(email),
        });
        return;
    }

    const normalizedEmail = email.toLowerCase();
    const existingUser = await findUserByEmail(normalizedEmail);
    let userId = existingUser?.id ?? null;

    if (existingUser) {
        console.log("[webhook] User already exists for order webhook email, skipping create", {
            user_id: existingUser.id,
            email: normalizedEmail,
        });
    } else {
        const randomPassword = generateWebhookUserPassword();
        const hashedPassword = await bcrypt.hash(randomPassword, 10);
        const createdUser = await createUser({
            name,
            email: normalizedEmail,
            password: hashedPassword,
            plan_id: null,
        });
        userId = createdUser.id;

        console.log("[webhook] Created user from order webhook", {
            user_id: createdUser.id,
            email: createdUser.email,
        });
    }

    if (userId === null) {
        console.warn("[webhook] order webhook user id unavailable, skipping subscription create", {
            email: normalizedEmail,
        });
        return;
    }

    await createSubscriptionFromOrderWebhook(userId, normalizedEmail, customer);
}

async function getOrderWebhookPlan(amount: number): Promise<{ planId: number; planName: string } | null> {
    const planConfig = ORDER_AMOUNT_PLAN_MAP[amount];

    if (!planConfig) {
        return null;
    }

    const plans = await getPlans();
    const matchedPlan = plans.find((plan) => plan.name === planConfig.name || Number(plan.price) === amount);

    return {
        planId: matchedPlan?.id ?? planConfig.fallbackPlanId,
        planName: planConfig.name,
    };
}

function getOrderWebhookPaymentReference(payload: Record<string, unknown>, email: string, amount: number): string {
    const reference = getStringValue(payload, [
        "order_id",
        "OrderId",
        "order_number",
        "OrderNumber",
        "payment_reference",
        "PaymentReference",
    ]);

    return reference ?? `order-webhook-${email}-${amount}`;
}

async function createSubscriptionFromOrderWebhook(
    userId: number,
    email: string,
    payload: Record<string, unknown>,
): Promise<void> {
    const amount = getNumberValue(payload, ["Amount", "amount", "price", "Price"]);

    if (amount === null) {
        console.warn("[webhook] order webhook missing Amount/amount, skipping subscription create", {
            user_id: userId,
            email,
        });
        return;
    }

    const plan = await getOrderWebhookPlan(amount);

    if (!plan) {
        console.warn("[webhook] order webhook amount does not match a known plan, skipping subscription create", {
            user_id: userId,
            email,
            amount,
        });
        return;
    }

    const paymentReference = getOrderWebhookPaymentReference(payload, email, amount);
    const existingSubscription = await findSubscriptionByPaymentReference(userId, paymentReference);

    if (existingSubscription) {
        await updateUserPlanId(userId, plan.planId);
        console.log("[webhook] Subscription already exists for order webhook, skipping create", {
            user_id: userId,
            subscription_id: existingSubscription.id,
            payment_reference: paymentReference,
        });
        return;
    }

    const startsAt = new Date();
    const endsAt = new Date(startsAt);
    endsAt.setMonth(endsAt.getMonth() + 1);

    const currency = getStringValue(payload, ["Currency", "currency"]) ?? null;

    const created = await createSubscription({
        user_id: userId,
        plan_name: plan.planName,
        price: amount,
        status: "pending_activation",
        payment_status: "active",
        payment_reference: paymentReference,
        starts_at: startsAt,
        ends_at: endsAt,
        currency,
        billing_frequency: ORDER_WEBHOOK_BILLING_FREQUENCY,
    });

    await updateUserPlanId(userId, plan.planId);

    console.log("[webhook] Created subscription from order webhook", {
        user_id: userId,
        subscription_id: created.id,
        plan_id: plan.planId,
        plan_name: plan.planName,
        amount,
        currency,
    });
}

function getRawBody(req: Request): Buffer | null {
    const body = req.body as unknown;

    if (Buffer.isBuffer(body)) {
        return body.length > 0 ? body : null;
    }

    if (typeof body === "string") {
        return body.trim() ? Buffer.from(body, "utf8") : null;
    }

    if (body && typeof body === "object") {
        return Buffer.from(JSON.stringify(body), "utf8");
    }

    return null;
}

// Only these headers are stored in webhook_logs.headers. Never add authorization or secrets.
const LOGGED_WEBHOOK_HEADERS = [
    "content-type",
    "user-agent",
    "x-catalystpay-event",
    "x-forwarded-for",
    "x-request-id",
] as const;

function pickLoggedHeaders(headers: Request["headers"]): Record<string, string> {
    const result: Record<string, string> = {};

    for (const name of LOGGED_WEBHOOK_HEADERS) {
        const value = headers[name];

        if (typeof value === "string") {
            result[name] = value;
        } else if (Array.isArray(value)) {
            result[name] = value.join(", ");
        }
    }

    return result;
}

function formatErrorForLog(error: unknown): string {
    if (error instanceof Error) {
        return `${error.message}\n${error.stack ?? ""}`.trim();
    }

    return String(error);
}

async function respondRejected(
    res: Response,
    base: Omit<CreateWebhookLogData, "status">,
    httpStatus: number,
    message: string,
): Promise<void> {
    await createWebhookLog({
        ...base,
        status: "rejected",
        http_status: httpStatus,
        error_message: message,
    });
    res.status(httpStatus).json({ success: false, message });
}

async function ensureSubscriptionFromPaymentSession(
    sessionToken: string,
    payload: Record<string, unknown>,
    shouldActivate: boolean,
): Promise<void> {
    const paymentSession = await findPaymentSessionByToken(sessionToken);

    if (!paymentSession) {
        console.warn(`[webhook] No payment_session found for token ${sessionToken}`);
        return;
    }

    const subBlock = payload.subscription as Record<string, unknown> | undefined;
    const txBlock = payload.transaction as Record<string, unknown> | undefined;
    const pmBlock = payload.payment_method as Record<string, unknown> | undefined;
    const orderBlock = payload.order as Record<string, unknown> | undefined;

    const catalystSubscriptionId = (subBlock?.id as string) ?? paymentSession.catalyst_subscription_id;
    const catalystTransactionId = (txBlock?.id as string) ?? paymentSession.catalyst_transaction_id;
    const ibanLast4 = (pmBlock?.iban_last4 as string) ?? paymentSession.iban_last4;
    const catalystOrderId = (orderBlock?.id as string) ?? (payload.order_id as string) ?? paymentSession.catalyst_order_id;
    const catalystOrderNumber =
        (orderBlock?.order_number as string) ?? (payload.order_number as string) ?? paymentSession.catalyst_order_number;

    let subscriptionId = paymentSession.subscription_id;

    if (subscriptionId === null) {
        const existing = await findSubscriptionByPaymentReference(paymentSession.user_id, sessionToken);

        if (existing) {
            subscriptionId = existing.id;
            if (shouldActivate && existing.status !== "active") {
                await activateSubscriptionById(existing.id);
            }
        } else {
            const startsAt = new Date();
            const endsAt = new Date(startsAt);
            endsAt.setMonth(endsAt.getMonth() + 1);

            const created = await createSubscription({
                user_id: paymentSession.user_id,
                plan_name: paymentSession.plan_name,
                price: Number(paymentSession.amount),
                status: shouldActivate ? "active" : "pending_activation",
                payment_status: shouldActivate ? "active" : "pending",
                payment_reference: sessionToken,
                starts_at: startsAt,
                ends_at: endsAt,
                currency: paymentSession.currency,
                billing_frequency: paymentSession.billing_frequency,
                catalyst_session_token: sessionToken,
                catalyst_subscription_id: catalystSubscriptionId,
                catalyst_transaction_id: catalystTransactionId,
                iban_last4: ibanLast4,
            });

            subscriptionId = created.id;
        }
    }

    await updatePaymentSessionStatus(sessionToken, {
        status: "COMPLETED",
        catalyst_order_id: catalystOrderId,
        catalyst_order_number: catalystOrderNumber,
        catalyst_subscription_id: catalystSubscriptionId,
        catalyst_transaction_id: catalystTransactionId,
        iban_last4: ibanLast4,
        webhook_payload: payload,
        subscription_id: subscriptionId,
    });

    if (shouldActivate && paymentSession.plan_id !== null) {
        console.log("[webhook] Saving plan_id to user from activated payment session", {
            user_id: paymentSession.user_id,
            plan_id: paymentSession.plan_id,
            session_token: paymentSession.session_token,
        });
        await updateUserPlanId(paymentSession.user_id, paymentSession.plan_id);
    } else if (shouldActivate) {
        console.log("[webhook] Activated payment session has no plan_id, users.plan_id not updated", {
            user_id: paymentSession.user_id,
            session_token: paymentSession.session_token,
        });
    }

    console.log(`[webhook] Updated payment_sessions for session ${sessionToken} to COMPLETED`);
}

async function processPaymentSessionCompleted(payload: Record<string, unknown>): Promise<void> {
    const sessionToken = getSessionTokenFromPayload(payload);

    if (!sessionToken) {
        console.warn("[webhook] payment_session.completed without session_token – skipping");
        return;
    }

    await ensureSubscriptionFromPaymentSession(sessionToken, payload, false);
}

async function processSubscriptionStatusChanged(payload: Record<string, unknown>): Promise<void> {
    const subBlock = payload.subscription as Record<string, unknown> | undefined;
    const catalystSubscriptionId =
        (subBlock?.id as string | undefined) ??
        (payload.catalyst_subscription_id as string | undefined) ??
        (payload.subscription_id as string | undefined) ??
        null;

    const rawStatus =
        (subBlock?.status as string | undefined) ??
        (payload.status as string | undefined) ??
        "";

    const status = rawStatus.toUpperCase();

    if (!catalystSubscriptionId) {
        return;
    }

    const lifecycleStatus: ProviderSubscriptionStatus | null =
        status === "ACTIVE" || status === "COMPLETED" ? "active" :
        isChargebackStatus(status) ? "chargeback" :
        status === "FAILED" ? "failed" :
        status === "PAUSED" || status === "PAUSE" ? "paused" :
        status === "CANCELLED" || status === "CANCELED" || status === "EXPIRED" ? "cancelled" : null;

    if (!lifecycleStatus) {
        console.log("[webhook] Ignoring unsupported subscription status", { status });
        return;
    }

    const knownSubscription = await findSubscriptionByCatalystSubscriptionId(catalystSubscriptionId);

    if (knownSubscription) {
        await applyProviderSubscriptionStatus(knownSubscription.id, lifecycleStatus);
        console.log("[webhook] Updated subscription and synchronized user plan", {
            subscription_id: knownSubscription.id,
            user_id: knownSubscription.user_id,
            status: lifecycleStatus,
            catalyst_subscription_id: catalystSubscriptionId,
        });
    }

    const paymentSession = await findPaymentSessionByCatalystSubscriptionId(catalystSubscriptionId);

    if (paymentSession) {
        if (lifecycleStatus === "failed") {
            await updatePaymentSessionStatus(paymentSession.session_token, {
                status: "FAILED",
                webhook_payload: payload,
            });
            console.log(
                `[webhook] Updated payment_sessions for session ${paymentSession.session_token} to FAILED via catalyst_subscription_id=${catalystSubscriptionId}`,
            );
        } else if (lifecycleStatus === "active") {
            await ensureSubscriptionFromPaymentSession(paymentSession.session_token, payload, true);
        } else {
            const linked = paymentSession.subscription_id !== null
                ? await findSubscriptionByPaymentReference(paymentSession.user_id, paymentSession.session_token)
                : await findSubscriptionByCatalystSubscriptionId(catalystSubscriptionId);
            if (linked) await applyProviderSubscriptionStatus(linked.id, lifecycleStatus);
        }
    }
}

async function processTransactionStatusChanged(payload: Record<string, unknown>): Promise<void> {
    const txBlock = payload.transaction as Record<string, unknown> | undefined;
    const txStatus =
        (txBlock?.status as string | undefined) ??
        (payload.status as string | undefined) ??
        "";
    const normalizedTxStatus = txStatus.toLowerCase();

    const txId =
        (txBlock?.id as string | undefined) ??
        (payload.catalyst_transaction_id as string | undefined) ??
        (payload.transaction_id as string | undefined) ??
        null;

    if (txId && isChargebackStatus(txStatus)) {
        const byTx = await findPaymentSessionByCatalystTransactionId(txId);
        const linkedSubscription =
            byTx && byTx.subscription_id !== null
                ? await findSubscriptionByPaymentReference(byTx.user_id, byTx.session_token)
                : await findSubscriptionByCatalystTransactionId(txId);

        if (linkedSubscription) {
            await applyProviderSubscriptionStatus(linkedSubscription.id, "chargeback");
            console.log(
                `[webhook] Updated subscriptions.id=${linkedSubscription.id} to status=chargeback via catalyst_transaction_id=${txId}`,
            );
        } else {
            console.warn(`[webhook] Chargeback received but no subscription found for catalyst_transaction_id=${txId}`);
        }
        return;
    }

    if (txId) {
        const byTx = await findPaymentSessionByCatalystTransactionId(txId);
        if (byTx) {
            if (normalizedTxStatus === "approved") {
                await updatePaymentSessionStatus(byTx.session_token, {
                    status: "APPROVED",
                    catalyst_transaction_id: txId,
                    webhook_payload: payload,
                });
                console.log(
                    `[webhook] Updated payment_sessions for session ${byTx.session_token} to APPROVED via catalyst_transaction_id=${txId}`,
                );

                const linkedSubscription =
                    byTx.subscription_id !== null
                        ? await findSubscriptionByPaymentReference(byTx.user_id, byTx.session_token)
                        : await findSubscriptionByCatalystTransactionId(txId);

                if (linkedSubscription) {
                    await updateSubscriptionPaymentStatusById(linkedSubscription.id, "approved");
                    console.log(
                        `[webhook] Updated subscriptions.id=${linkedSubscription.id} payment_status=approved via catalyst_transaction_id=${txId}`,
                    );
                }

                await ensureSubscriptionFromPaymentSession(byTx.session_token, payload, true);
            } else if (normalizedTxStatus === "declined" || normalizedTxStatus === "failed") {
                await updatePaymentSessionStatus(byTx.session_token, {
                    status: "FAILED",
                    catalyst_transaction_id: txId,
                    webhook_payload: payload,
                });
                console.log(
                    `[webhook] Updated payment_sessions for session ${byTx.session_token} to FAILED via catalyst_transaction_id=${txId}`,
                );

                const linkedSubscription =
                    byTx.subscription_id !== null
                        ? await findSubscriptionByPaymentReference(byTx.user_id, byTx.session_token)
                        : await findSubscriptionByCatalystTransactionId(txId);

                if (linkedSubscription) {
                    await applyProviderSubscriptionStatus(linkedSubscription.id, "failed");
                    console.log(
                        `[webhook] Updated subscriptions.id=${linkedSubscription.id} to status=failed payment_status=failed via catalyst_transaction_id=${txId}`,
                    );
                }
            }
            return;
        }
    }

    if (normalizedTxStatus !== "approved") {
        return;
    }

    const fromTenantRef = getTenantReferenceSessionToken(payload);
    if (fromTenantRef) {
        await ensureSubscriptionFromPaymentSession(fromTenantRef, payload, true);
    }
}

async function processWebhookEvent(eventType: string, payload: Record<string, unknown>, routePath: string): Promise<string | void> {
    const normalizedPath = (routePath.split("?")[0] ?? routePath).replace(/\/$/, "");
    if (
        eventType === "order.created" ||
        eventType === "order_created" ||
        eventType === "commerce.order.created" ||
        normalizedPath.endsWith("/order-created")
    ) {
        await createUserFromOrderWebhook(payload);
        return;
    }

    if (
        eventType === "order.status_changed" ||
        eventType === "order_status_changed" ||
        eventType === "commerce.order.status_changed" ||
        normalizedPath.endsWith("/order-status-change")
    ) {
        await createUserFromOrderWebhook(payload);
        return;
    }

    if (eventType === "payment_session.completed") {
        await processPaymentSessionCompleted(payload);
        return;
    }

    if (eventType === "subscription.created" || normalizedPath.endsWith("/subscription-create")) {
        return createUserFromSubscriptionCreateWebhook(payload);
    }

    if (eventType === "subscription.status_changed" || normalizedPath.endsWith("/status-change")) {
        await processSubscriptionStatusChanged(payload);
        return;
    }

    if (eventType === "transaction.status_changed" || normalizedPath.endsWith("/transaction-status")) {
        await processTransactionStatusChanged(payload);
        return;
    }
}

export async function catalystWebhookController(
    req: Request,
    res: Response,
    next: NextFunction,
): Promise<void> {
    try {
        console.log("[webhook] Incoming Catalyst webhook request");

        const signature =
            (req.headers["x-catalystpay-signature"] as string | undefined) ??
            (req.headers["X-CatalystPay-Signature"] as string | undefined);
        const eventType =
            (req.headers["x-catalystpay-event"] as string | undefined) ??
            (req.headers["X-CatalystPay-Event"] as string | undefined) ??
            "unknown";
        console.log(`[webhook] Event header: ${eventType}`);

        // Shared log fields for every row written for this request.
        const logBase: Omit<CreateWebhookLogData, "status"> = {
            event_type: eventType,
            route_path: req.originalUrl,
            headers: pickLoggedHeaders(req.headers),
        };

        const rawBody = getRawBody(req);

        if (!rawBody) {
            console.warn("[webhook] Empty or invalid body received", {
                body_type: typeof req.body,
                is_buffer: Buffer.isBuffer(req.body),
            });
            await respondRejected(res, logBase, 400, "Empty or invalid body");
            return;
        }

        let payload: Record<string, unknown>;
        try {
            payload = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
        } catch {
            console.warn("[webhook] Failed to parse JSON body");
            await respondRejected(res, { ...logBase, raw_body: rawBody.toString("utf8") }, 400, "Invalid JSON body");
            return;
        }

        if (!env.CATALYST_WEBHOOK_SECRET) {
            console.error("[webhook] CATALYST_WEBHOOK_SECRET is not configured");
            await respondRejected(
                res,
                { ...logBase, signature_valid: null, payload },
                503,
                "Webhook verification is not configured",
            );
            return;
        }
        if (!signature) {
            console.warn("[webhook] Missing signature header");
            await respondRejected(res, { ...logBase, signature_valid: false, payload }, 401, "Missing signature");
            return;
        }
        if (!verifyWebhookSignature(rawBody, signature, env.CATALYST_WEBHOOK_SECRET)) {
            console.warn("[webhook] Invalid signature received");
            await respondRejected(res, { ...logBase, signature_valid: false, payload }, 401, "Invalid signature");
            return;
        }

        console.log("[webhook] Payload received:", JSON.stringify(payload, null, 2));

        // Logging is best-effort: createWebhookLog returns null instead of throwing,
        // and updateWebhookLog does nothing when logId is null.
        const logId = await createWebhookLog({
            ...logBase,
            status: "received",
            signature_valid: true,
            payload,
        });

        let message: string | void;
        try {
            message = await processWebhookEvent(eventType, payload, req.originalUrl);
        } catch (error) {
            await updateWebhookLog(logId, {
                status: "failed",
                http_status: 500,
                processed_at: new Date(),
                error_message: formatErrorForLog(error),
            });
            throw error;
        }

        await updateWebhookLog(logId, {
            status: "processed",
            http_status: 200,
            processed_at: new Date(),
            error_message: message ?? null,
        });

        console.log("[webhook] Acknowledging processed webhook with 200 response");
        res.status(200).json({ received: true, ...(message ? { message } : {}) });
    } catch (error) {
        next(error);
    }
}

