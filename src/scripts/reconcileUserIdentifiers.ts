import { config } from "dotenv";
config();

import mongoose from "mongoose";
import { reconcileUserIdentifiers } from "../utils/userIdentifierReconciliation";

/**
 * Reconciles the existing user identifiers with the participant-bound x-user-key.
 * Prints the report as JSON (ids only, no personal data); writes nothing without --apply.
 */
const run = async () => {
  const apply = process.argv.includes("--apply");
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const report = await reconcileUserIdentifiers({ apply });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    await mongoose.connection.close();
  }
};

run().catch((error) => {
  process.stderr.write(`Reconciliation failed: ${error.message}\n`);
  process.exit(1);
});
