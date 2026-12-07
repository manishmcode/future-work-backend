import { db } from "../../config/db";

const TABLE = "webhook_logs";

export type WebhookLogStatus = "received" | "processed" | "failed" | "rejected";

export interface CreateWebhookLogData {
    provider?: string;
    event_type?: string | null;
    route_path?: string | null;
    status: WebhookLogStatus;
    http_status?: number | null;
    signature_valid?: boolean | null;
    headers?: Record<string, string> | null;
    payload?: Record<string, unknown> | null;
    raw_body?: string | null;
    error_message?: string | null;
}

export interface UpdateWebhookLogData {
    status?: WebhookLogStatus;
    http_status?: number | null;
    error_message?: string | null;
    processed_at?: Date | null;
}

/**
 * Inserts a webhook log row and returns its id.
 * Logging is best-effort: errors are logged and `null` is returned, never thrown.
 */
export async function createWebhookLog(data: CreateWebhookLogData): Promise<number | null> {
    try {
        const [row] = await db(TABLE)
            .insert({
                ...data,
                headers: data.headers ? JSON.stringify(data.headers) : null,
                payload: data.payload ? JSON.stringify(data.payload) : null,
            })
            .returning("id");

        // bigint columns come back from pg as strings.
        return row ? Number(row.id) : null;
    } catch (error) {
        console.error("[webhook-log] Failed to insert webhook log", error);
        return null;
    }
}

/**
 * Updates a webhook log row. Does nothing when `id` is null (the insert failed).
 * Errors are logged and swallowed.
 */
export async function updateWebhookLog(id: number | null, data: UpdateWebhookLogData): Promise<void> {
    if (id === null) return;

    try {
        await db(TABLE).where({ id }).update(data);
    } catch (error) {
        console.error("[webhook-log] Failed to update webhook log", { id, error });
    }
}
