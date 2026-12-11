import { FastifyInstance } from "fastify";
import { randomUUID } from "crypto";
import { Transaction } from "sequelize";
import { AuthRepository } from "./auth.repository";
import { comparePassword, hashPassword } from "../../utils/password";
import { RbacService } from "../rbac/rbac.service";
import {
  getAuthConfig,
  verifyInviteCodeConstantTime,
} from "./auth.config";

export interface RegisterInput {
  first_name: string;
  last_name: string;
  email: string;
  password: string;
  confirm_password: string;
  organization_name: string;
  registration_code?: string;
  user_agent?: string | null;
  ip_address?: string | null;
}

export interface LoginInput {
  email: string;
  password: string;
  user_agent?: string | null;
  ip_address?: string | null;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function createHttpError(message: string, statusCode: number): Error {
  const error = new Error(message);
  (error as any).statusCode = statusCode;
  return error;
}

function isUniqueEmailViolation(error: any): boolean {
  const name = error?.name;
  const code = error?.parent?.code || error?.original?.code;
  if (name !== "SequelizeUniqueConstraintError" && code !== "23505") {
    return false;
  }

  const fields = error?.fields ? Object.keys(error.fields) : [];
  const constraint = String(
    error?.parent?.constraint || error?.original?.constraint || "",
  ).toLowerCase();
  const detail = String(
    error?.parent?.detail || error?.original?.detail || "",
  ).toLowerCase();

  return (
    fields.includes("email") ||
    constraint.includes("email") ||
    detail.includes("(email)") ||
    Boolean(error?.errors?.some?.((item: any) => item?.path === "email"))
  );
}

export class AuthService {
  constructor(
    private readonly authRepository = new AuthRepository(),
    private readonly rbacService = new RbacService(),
  ) {}

  async register(input: RegisterInput, fastify: FastifyInstance) {
    const config = getAuthConfig();

    if (config.registrationMode === "disabled") {
      throw createHttpError("Public registration is currently disabled", 403);
    }

    if (config.registrationMode === "invite_code") {
      if (
        !config.registrationInviteCode ||
        !verifyInviteCodeConstantTime(
          input.registration_code,
          config.registrationInviteCode,
        )
      ) {
        throw createHttpError(
          "Invalid or missing registration invite code",
          403,
        );
      }
    }

    const sanitized = this.validateRegistrationInput(input);

    if (config.registrationMode === "first_user_only") {
      const existingCount = await this.authRepository.countUsers();
      if (existingCount > 0) {
        throw createHttpError(
          "Public registration is closed after initial setup",
          403,
        );
      }
    }

    const existingPreCheck = await this.authRepository.findUserByEmail(
      sanitized.email,
    );
    if (existingPreCheck) {
      throw createHttpError("User with this email already exists", 409);
    }

    const password_hash = await hashPassword(sanitized.password);

    try {
      return await this.authRepository.runInTransaction(async (transaction) => {
        if (config.registrationMode === "first_user_only") {
          await this.authRepository.acquireFirstUserLock(transaction);
          const lockedCount = await this.authRepository.countUsers(transaction);
          if (lockedCount > 0) {
            throw createHttpError(
              "Public registration is closed after initial setup",
              403,
            );
          }
        }

        const existingInTx = await this.authRepository.findUserByEmail(
          sanitized.email,
          transaction,
        );
        if (existingInTx) {
          throw createHttpError("User with this email already exists", 409);
        }

        const account = await this.authRepository.createLocalAccount(
          {
            first_name: sanitized.first_name,
            last_name: sanitized.last_name,
            email: sanitized.email,
            password_hash,
            organization_name: sanitized.organization_name,
          },
          { transaction },
        );

        await this.rbacService.assignRoleToUser(
          {
            user_id: account.user.id,
            organization_id: account.organization.id,
            role_code: "organization_admin",
          },
          transaction,
        );

        return this.createAuthResponse(
          account.user,
          account.organization,
          account.membership.role,
          fastify,
          input.user_agent,
          input.ip_address,
          transaction,
        );
      });
    } catch (error: any) {
      if (isUniqueEmailViolation(error)) {
        throw createHttpError("User with this email already exists", 409);
      }
      throw error;
    }
  }

  private validateRegistrationInput(input: RegisterInput) {
    const first_name = String(input.first_name || "").trim();
    const last_name = String(input.last_name || "").trim();
    const email = this.normalizeEmail(input.email);
    const organization_name = String(input.organization_name || "").trim();
    const password = typeof input.password === "string" ? input.password : "";
    const confirm_password =
      typeof input.confirm_password === "string" ? input.confirm_password : "";

    if (!first_name || first_name.length > 100) {
      throw createHttpError(
        "First name must be between 1 and 100 characters",
        400,
      );
    }

    if (!last_name || last_name.length > 100) {
      throw createHttpError(
        "Last name must be between 1 and 100 characters",
        400,
      );
    }

    if (!email || email.length > 255 || !EMAIL_PATTERN.test(email)) {
      throw createHttpError("A valid email address is required", 400);
    }

    if (!organization_name || organization_name.length > 150) {
      throw createHttpError(
        "Organization name must be between 1 and 150 characters",
        400,
      );
    }

    if (
      password.length < 8 ||
      !/[A-Za-z]/.test(password) ||
      !/[0-9]/.test(password)
    ) {
      throw createHttpError(
        "Password must be at least 8 characters and include at least one letter and one number",
        400,
      );
    }

    if (Buffer.byteLength(password, "utf8") > 72) {
      throw createHttpError("Password must not exceed 72 bytes", 400);
    }

    if (password !== confirm_password) {
      throw createHttpError("Password confirmation does not match", 400);
    }

    return {
      first_name,
      last_name,
      email,
      password,
      organization_name,
    };
  }

  async login(input: LoginInput, fastify: FastifyInstance) {
    const email = this.normalizeEmail(input.email);
    const user = await this.authRepository.findActiveUserByEmail(email);
    if (!user) {
      const error = new Error("Invalid email or password");
      (error as any).statusCode = 401;
      throw error;
    }

    const validPassword = await comparePassword(input.password, user.password_hash);
    if (!validPassword) {
      const error = new Error("Invalid email or password");
      (error as any).statusCode = 401;
      throw error;
    }

    const membership = await this.authRepository.findPrimaryMembership(user.id);
    if (!membership) {
      const error = new Error("User does not belong to an active organization");
      (error as any).statusCode = 403;
      throw error;
    }

    const organization = (membership as any).organization;
    return this.createAuthResponse(
      user,
      organization,
      membership.role,
      fastify,
      input.user_agent,
      input.ip_address,
    );
  }

  async me(userId: string, organizationId: string) {
    const membership = await this.authRepository.findUserContext(userId, organizationId);
    if (!membership) {
      const error = new Error("Authenticated user was not found");
      (error as any).statusCode = 404;
      throw error;
    }

    return this.serializeUserContext(
      (membership as any).user,
      (membership as any).organization,
      membership.role,
    );
  }

  private async createAuthResponse(
    user: any,
    organization: any,
    role: string,
    fastify: FastifyInstance,
    userAgent?: string | null,
    ipAddress?: string | null,
    transaction?: Transaction,
  ) {
    const [roleIds, permissionsVersion] = await Promise.all([
      this.rbacService.getUserRoleIds(user.id, organization.id, transaction),
      this.rbacService.getPermissionsVersion(user.id, organization.id, transaction),
    ]);

    const access_token = fastify.generateAccessToken({
      sub: user.id,
      email: user.email,
      organization_id: organization.id,
      role,
      role_ids: roleIds,
      permissions_version: permissionsVersion,
    });

    const refresh_token = randomUUID();
    const expires_at = new Date();
    expires_at.setDate(expires_at.getDate() + 30);

    await this.authRepository.createSession(
      {
        user_id: user.id,
        refresh_token,
        expires_at,
        user_agent: userAgent,
        ip_address: ipAddress,
      },
      transaction,
    );

    return {
      access_token,
      refresh_token,
      token_type: "Bearer",
      user: this.serializeUser(user),
      organization: this.serializeOrganization(organization),
      membership: { role, role_ids: roleIds },
      permissions_version: permissionsVersion,
    };
  }

  private serializeUserContext(user: any, organization: any, role: string) {
    return {
      user: this.serializeUser(user),
      organization: this.serializeOrganization(organization),
      membership: { role },
    };
  }

  private serializeUser(user: any) {
    return {
      id: user.id,
      first_name: user.first_name,
      last_name: user.last_name,
      email: user.email,
      is_active: user.is_active,
      created_at: user.created_at,
      updated_at: user.updated_at,
    };
  }

  private serializeOrganization(organization: any) {
    return {
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      is_active: organization.is_active,
    };
  }

  private normalizeEmail(email: string) {
    return String(email || "").trim().toLowerCase();
  }
}
