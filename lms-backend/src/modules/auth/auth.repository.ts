import { randomUUID } from "crypto";
import { Transaction } from "sequelize";
import { sequelize } from "../../config/database";
import { Organization } from "../organizations/organization.model";
import { OrganizationUser } from "../roles/role.model";
import { Session } from "../sessions/session.model";
import { User } from "../users/user.model";

export interface CreateLocalAccountInput {
  first_name: string;
  last_name: string;
  email: string;
  password_hash: string;
  organization_name: string;
}

export interface CreateLocalAccountOptions {
  transaction?: Transaction;
}

export interface SessionInput {
  user_id: string;
  refresh_token: string;
  expires_at: Date;
  user_agent?: string | null;
  ip_address?: string | null;
}

const FIRST_USER_ADVISORY_LOCK_KEY = 8421001;

export class AuthRepository {
  async runInTransaction<T>(fn: (transaction: Transaction) => Promise<T>): Promise<T> {
    return sequelize.transaction(fn);
  }

  async acquireFirstUserLock(transaction: Transaction): Promise<void> {
    if (sequelize.getDialect() === "postgres") {
      await sequelize.query("SELECT pg_advisory_xact_lock(:lockKey)", {
        replacements: { lockKey: FIRST_USER_ADVISORY_LOCK_KEY },
        transaction,
      });
    }
  }

  async countUsers(transaction?: Transaction): Promise<number> {
    return User.count({ transaction });
  }

  async createLocalAccount(
    input: CreateLocalAccountInput,
    options?: CreateLocalAccountOptions,
  ) {
    const execute = async (transaction: Transaction) => {
      const organization = await this.createOrganizationWithUniqueSlug(
        input.organization_name,
        transaction,
      );

      const user = await User.create(
        {
          first_name: input.first_name,
          last_name: input.last_name,
          email: input.email,
          password_hash: input.password_hash,
          organization_id: organization.id,
          is_active: true,
        },
        { transaction },
      );

      const membership = await OrganizationUser.create(
        {
          organization_id: organization.id,
          user_id: user.id,
          role: "owner",
          is_active: true,
        },
        { transaction },
      );

      return { user, organization, membership };
    };

    if (options?.transaction) {
      return execute(options.transaction);
    }

    return sequelize.transaction(execute);
  }

  async findUserByEmail(email: string, transaction?: Transaction) {
    const normalizedEmail = String(email || "")
      .trim()
      .toLowerCase();
    if (!normalizedEmail) return null;

    return User.findOne({
      where: { email: normalizedEmail },
      attributes: [
        "id",
        "organization_id",
        "first_name",
        "last_name",
        "email",
        "password_hash",
        "is_active",
        "created_at",
        "updated_at",
      ],
      transaction,
    });
  }

  async findActiveUserByEmail(email: string) {
    const normalizedEmail = String(email || "")
      .trim()
      .toLowerCase();
    if (!normalizedEmail) return null;

    return User.findOne({
      where: { email: normalizedEmail, is_active: true },
      attributes: [
        "id",
        "first_name",
        "last_name",
        "email",
        "password_hash",
        "is_active",
        "created_at",
        "updated_at",
      ],
    });
  }

  async findPrimaryMembership(userId: string) {
    return OrganizationUser.findOne({
      where: { user_id: userId, is_active: true },
      attributes: ["id", "user_id", "organization_id", "role"],
      include: [
        {
          model: Organization,
          as: "organization",
          where: { is_active: true },
          attributes: ["id", "name", "slug", "is_active"],
        },
      ],
      order: [["created_at", "ASC"]],
    });
  }

  async findUserContext(userId: string, organizationId?: string) {
    const membership = await OrganizationUser.findOne({
      where: {
        user_id: userId,
        is_active: true,
        ...(organizationId ? { organization_id: organizationId } : {}),
      },
      attributes: ["id", "user_id", "organization_id", "role"],
      include: [
        {
          model: User,
          as: "user",
          where: { is_active: true },
          attributes: [
            "id",
            "first_name",
            "last_name",
            "email",
            "is_active",
            "created_at",
            "updated_at",
          ],
        },
        {
          model: Organization,
          as: "organization",
          where: { is_active: true },
          attributes: ["id", "name", "slug", "is_active"],
        },
      ],
      order: [["created_at", "ASC"]],
    });

    return membership;
  }

  async createSession(input: SessionInput, transaction?: Transaction) {
    return Session.create(input, { transaction });
  }

  private async createOrganizationWithUniqueSlug(
    name: string,
    transaction: Transaction,
  ) {
    const baseSlug = this.slugify(name);
    let slug = baseSlug;
    let suffix = 1;

    while (
      await Organization.findOne({
        where: { slug },
        transaction,
        attributes: ["id"],
      })
    ) {
      suffix += 1;
      slug = `${baseSlug}-${suffix}`;
    }

    return Organization.create({ name, slug }, { transaction });
  }

  private slugify(value: string) {
    const slug = value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");

    return slug || `organization-${randomUUID()}`;
  }
}
