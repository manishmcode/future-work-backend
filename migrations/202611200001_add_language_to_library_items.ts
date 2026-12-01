import type { Knex } from "knex";

const TABLE_NAME = "library_items";

export async function up(knex: Knex): Promise<void> {
    await knex.schema.alterTable(TABLE_NAME, (table) => {
        // ISO 639-1 language code, for example "en" or "de".
        // Nullable keeps existing library items valid until their language is set.
        table.string("language", 2).nullable();
    });
}

export async function down(knex: Knex): Promise<void> {
    await knex.schema.alterTable(TABLE_NAME, (table) => {
        table.dropColumn("language");
    });
}
