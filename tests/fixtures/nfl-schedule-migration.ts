import sql from "../../src/db/migrations/0004_nfl_schedule.sql?raw";

// Separate top-level statements without splitting each trigger body.
export const nflScheduleMigration = { name: "0004_nfl_schedule.sql", queries: sql.trim().split(/;\n\n/).map(statement => statement.trim()) };
