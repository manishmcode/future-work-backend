import type { Knex } from "knex";

const TABLE_NAME = "webhook_logs";
const PURGE_FUNCTION = "purge_expired_webhook_logs";
const PURGE_TRIGGER = "webhook_logs_purge_expired";

export async function up(knex: Knex): Promise<void> {
    const exists = await knex.schema.hasTable(TABLE_NAME);
    if (exists) return;

    await knex.schema.createTable(TABLE_NAME, (table) => {
        table.bigIncrements("id");
        table.string("provider", 50).notNullable().defaultTo("catalyst");
        table.string("event_type", 150).nullable();
        table.string("route_path", 255).nullable();
        table.string("status", 30).notNullable().defaultTo("received");
        table.integer("http_status").nullable();
        table.boolean("signature_valid").nullable();
        table.jsonb("headers").nullable();
        table.jsonb("payload").nullable();
        table.text("raw_body").nullable();
        table.text("error_message").nullable();
        table.timestamp("processed_at", { useTz: true }).nullable();
        table.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
        table.timestamp("expires_at", { useTz: true }).notNullable()
            .defaultTo(knex.raw("now() + interval '1 month'"));

        table.index(["expires_at"], "idx_webhook_logs_expires_at");
        table.index(["event_type"], "idx_webhook_logs_event_type");
        table.index(["status"], "idx_webhook_logs_status");
        table.index(["created_at"], "idx_webhook_logs_created_at");
    });

    // PostgreSQL has no TTL index, so expired rows are purged on each insert.
    // EXECUTE PROCEDURE is used because it works on PostgreSQL versions before 11.
    await knex.raw(`
        CREATE OR REPLACE FUNCTION ${PURGE_FUNCTION}() RETURNS trigger AS $$
        BEGIN
            DELETE FROM ${TABLE_NAME} WHERE expires_at < now();
            RETURN NULL;
        END;
        $$ LANGUAGE plpgsql;
    `);

    await knex.raw(`
        CREATE TRIGGER ${PURGE_TRIGGER}
        AFTER INSERT ON ${TABLE_NAME}
        FOR EACH STATEMENT
        EXECUTE PROCEDURE ${PURGE_FUNCTION}();
    `);
}

export async function down(knex: Knex): Promise<void> {
    await knex.raw(`DROP TRIGGER IF EXISTS ${PURGE_TRIGGER} ON ${TABLE_NAME}`);
    await knex.raw(`DROP FUNCTION IF EXISTS ${PURGE_FUNCTION}()`);
    await knex.schema.dropTableIfExists(TABLE_NAME);
}
