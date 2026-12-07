import { config } from "dotenv";
config();

import { startServer } from "./server";
import { Logger } from "./libs/loggers";

process.on("unhandledRejection", (reason) => {
  Logger.error({
    message: `Unhandled rejection: ${
      reason instanceof Error ? reason.message : String(reason)
    }`,
    location: reason instanceof Error ? reason.stack : "unhandledRejection",
  });
});

startServer();
