import "./config/env";
import { buildApp } from "./app";
import { sequelize } from "./config/database";
import { redis } from "./config/redis_client";
import {
  getAuthConfig,
  getCorsOrigins,
  validateServerStartupConfig,
} from "./modules/auth/auth.config";

import cors from "@fastify/cors";
import formBodyPlugin from "@fastify/formbody";

const SHUTDOWN_TIMEOUT_MS = 10000;
let appInstance: Awaited<ReturnType<typeof buildApp>> | null = null;
let isShuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    console.warn(`[Shutdown] Duplicate ${signal} received; shutdown already in progress.`);
    return;
  }
  isShuttingDown = true;
  console.log(`[Shutdown] Received ${signal}. Closing HTTP server, Redis, and database...`);

  const forceTimer = setTimeout(() => {
    console.error("[Shutdown] Timed out waiting for graceful shutdown; forcing exit.");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceTimer.unref();

  let exitCode = 0;

  if (appInstance) {
    try {
      await appInstance.close();
      console.log("[Shutdown] HTTP server closed.");
    } catch (err) {
      exitCode = 1;
      console.error("[Shutdown] Error closing HTTP server:", err);
    }
  }

  try {
    if (redis.isOpen) {
      await redis.quit();
      console.log("[Shutdown] Redis connection closed.");
    }
  } catch (err) {
    exitCode = 1;
    console.error("[Shutdown] Error closing Redis connection:", err);
  }

  try {
    await sequelize.close();
    console.log("[Shutdown] Database connection pool closed.");
  } catch (err) {
    exitCode = 1;
    console.error("[Shutdown] Error closing database connection:", err);
  }

  clearTimeout(forceTimer);
  process.exit(exitCode);
}

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

const start = async () => {
  validateServerStartupConfig();
  const authConfig = getAuthConfig();
  const corsOrigin = getCorsOrigins();
  const app = await buildApp();
  appInstance = app;
  let port = process.env.PORT ? parseInt(process.env.PORT) : 3000;
  let host = process.env.HOST || "0.0.0.0";
  try {
    await app.register(cors, {
      origin: corsOrigin,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "x-registration-code"],
    });
    app.register(formBodyPlugin);

    await app.listen({
      port: port,
      host: host,
    });
    app.log.info(
      { registrationMode: authConfig.registrationMode, corsOrigin },
      "Auth configuration active",
    );
    console.log(`🚀 Server running at http://${host}:${port}`);
  } catch (err) {
    app.log.error(err);
    await shutdown("STARTUP_ERROR");
  }
};

start();
