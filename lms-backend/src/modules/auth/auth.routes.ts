import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authenticate } from "../../middleware/auth.middleware";
import {
  loginRateLimit,
  registerRateLimit,
} from "../../middleware/rate-limit.middleware";
import { AuthController } from "./auth.controller";
import { loginSchema, registerSchema } from "./auth.schemas";

const authController = new AuthController();
const ALLOWED_REGISTER_FIELDS = new Set(
  Object.keys(registerSchema.body.properties),
);

async function normalizeAndGuardRegisterBody(
  req: FastifyRequest,
  reply: FastifyReply,
) {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    return;
  }

  const body = req.body as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!ALLOWED_REGISTER_FIELDS.has(key)) {
      return reply.code(400).send({
        success: false,
        message: `Field '${key}' is not allowed in registration`,
      });
    }
  }

  if (typeof body.email === "string") {
    body.email = body.email.trim().toLowerCase();
  }
}

export default async function authRoutes(fastify: FastifyInstance) {
  fastify.post(
    "/register",
    {
      preValidation: [registerRateLimit, normalizeAndGuardRegisterBody],
      schema: registerSchema,
    },
    (req, reply) => authController.register(req, reply),
  );

  fastify.post(
    "/login",
    {
      preValidation: loginRateLimit,
      schema: loginSchema,
    },
    (req, reply) => authController.login(req, reply),
  );

  fastify.get("/me", { preHandler: authenticate }, (req, reply) =>
    authController.me(req, reply),
  );

  fastify.get("/permissions", { preHandler: authenticate }, (req, reply) =>
    authController.permissions(req, reply),
  );
}
