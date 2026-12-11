import "./config/env";
import { buildApp } from "./app";
import {
  getAuthConfig,
  getCorsOrigins,
  validateServerStartupConfig,
} from "./modules/auth/auth.config";

import cors from "@fastify/cors";
import formBodyPlugin from "@fastify/formbody";

const start = async () => {
  validateServerStartupConfig();
  const authConfig = getAuthConfig();
  const corsOrigin = getCorsOrigins();
  const app = await buildApp();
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
    process.exit(1);
  }
};

start();
