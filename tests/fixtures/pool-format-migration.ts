import sql from "../../src/db/migrations/0003_pool_formats.sql?raw";

export const poolFormatMigration = { name: "0003_pool_formats.sql", queries: sql.split(";\n").filter(Boolean) };
