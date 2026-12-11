import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Fastify, { FastifyInstance } from "fastify";
import { Op } from "sequelize";

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret-key-at-least-32-chars";

import { sequelize } from "../src/config/database";
import { User } from "../src/modules/users/user.model";
import { Organization } from "../src/modules/organizations/organization.model";
import { OrganizationUser } from "../src/modules/roles/role.model";
import { Role } from "../src/modules/rbac/role.model";
import { Permission } from "../src/modules/rbac/permission.model";
import { UserRole } from "../src/modules/rbac/user-role.model";
import { Session } from "../src/modules/sessions/session.model";
import jwtPlugin from "../src/plugins/jwt.plugin";
import authRoutes from "../src/modules/auth/auth.routes";
import {
  getAuthConfig,
  getCorsOrigins,
  validateAuthStartupConfig,
} from "../src/modules/auth/auth.config";
import {
  createRateLimiter,
  defaultMemoryRateLimitFallback,
  InMemoryRateLimitFallback,
} from "../src/middleware/rate-limit.middleware";
import { AuthRepository } from "../src/modules/auth/auth.repository";
import { AuthService } from "../src/modules/auth/auth.service";
import { RbacService } from "../src/modules/rbac/rbac.service";
import { RoleRepository } from "../src/modules/rbac/role.repository";

interface FakeStore {
  organizations: any[];
  users: any[];
  organizationUsers: any[];
  roles: any[];
  permissions: any[];
  rolePermissions: any[];
  userRoles: any[];
  sessions: any[];
  advisoryLocks: number[];
  transactionsCommitted: number;
  transactionsRolledBack: number;
}

function cloneStore(store: FakeStore): FakeStore {
  return {
    organizations: store.organizations.map((r) => ({ ...r })),
    users: store.users.map((r) => ({ ...r })),
    organizationUsers: store.organizationUsers.map((r) => ({ ...r })),
    roles: store.roles.map((r) => ({ ...r })),
    permissions: store.permissions.map((r) => ({ ...r })),
    rolePermissions: store.rolePermissions.map((r) => ({ ...r })),
    userRoles: store.userRoles.map((r) => ({ ...r })),
    sessions: store.sessions.map((r) => ({ ...r })),
    advisoryLocks: [...store.advisoryLocks],
    transactionsCommitted: store.transactionsCommitted,
    transactionsRolledBack: store.transactionsRolledBack,
  };
}

function installInMemoryDatabaseStub() {
  const originals = {
    transaction: sequelize.transaction,
    query: sequelize.query,
    orgFindOne: Organization.findOne,
    orgCreate: Organization.create,
    userFindOne: User.findOne,
    userCreate: User.create,
    userCount: User.count,
    orgUserCreate: OrganizationUser.create,
    orgUserFindOne: OrganizationUser.findOne,
    roleFindOne: Role.findOne,
    userRoleFindOrCreate: UserRole.findOrCreate,
    userRoleFindAll: UserRole.findAll,
    sessionCreate: Session.create,
  };

  let store: FakeStore;
  let activeTxQueue = Promise.resolve();
  let forceUserRoleError: Error | null = null;
  let simulateDuplicateEmailRaceOnCreate = false;

  function resetStore() {
    const permView = { id: randomUUID(), code: "LMS_VIEW", name: "View LMS", description: null };
    const permOrgAdmin = { id: randomUUID(), code: "ORG_ADMIN", name: "Manage organization", description: null };
    const permMemberCreate = { id: randomUUID(), code: "MEMBER_CREATE", name: "Create organization members", description: null };
    const roleOrgAdminId = randomUUID();
    const roleTeacherId = randomUUID();
    const roleStudentId = randomUUID();

    store = {
      organizations: [],
      users: [],
      organizationUsers: [],
      roles: [
        { id: randomUUID(), organization_id: null, code: "super_admin", name: "Super Admin", is_system_role: true },
        { id: roleOrgAdminId, organization_id: null, code: "organization_admin", name: "Organization Admin", is_system_role: true },
        { id: roleTeacherId, organization_id: null, code: "teacher", name: "Teacher", is_system_role: true },
        { id: roleStudentId, organization_id: null, code: "student", name: "Student", is_system_role: true },
      ],
      permissions: [permView, permOrgAdmin, permMemberCreate],
      rolePermissions: [
        { role_id: roleOrgAdminId, permission_id: permView.id },
        { role_id: roleOrgAdminId, permission_id: permOrgAdmin.id },
        { role_id: roleOrgAdminId, permission_id: permMemberCreate.id },
      ],
      userRoles: [],
      sessions: [],
      advisoryLocks: [],
      transactionsCommitted: 0,
      transactionsRolledBack: 0,
    };
    forceUserRoleError = null;
    simulateDuplicateEmailRaceOnCreate = false;
  }

  resetStore();

  (sequelize as any).transaction = async (fn: (t: any) => Promise<any>) => {
    let snapshot: FakeStore | null = null;
    const tx = { id: randomUUID(), lockAcquired: false };

    const run = async () => {
      snapshot = cloneStore(store);
      try {
        const result = await fn(tx);
        store.transactionsCommitted += 1;
        return result;
      } catch (error) {
        if (snapshot) {
          const prevCommits = store.transactionsCommitted;
          const prevRollbacks = store.transactionsRolledBack;
          store = snapshot;
          store.transactionsCommitted = prevCommits;
          store.transactionsRolledBack = prevRollbacks + 1;
        }
        throw error;
      }
    };

    const next = activeTxQueue.then(run, run);
    activeTxQueue = next.then(() => undefined, () => undefined);
    return next;
  };

  (sequelize as any).query = async (sql: string, options?: any) => {
    if (sql.includes("pg_advisory_xact_lock")) {
      const lockKey = Number(options?.replacements?.lockKey ?? 0);
      store.advisoryLocks.push(lockKey);
      if (options?.transaction) {
        options.transaction.lockAcquired = true;
      }
      return [[{ pg_advisory_xact_lock: "" }], null];
    }
    return [[], null];
  };

  (Organization as any).findOne = async (options?: any) => {
    const slug = options?.where?.slug;
    if (slug) {
      return store.organizations.find((o) => o.slug === slug) || null;
    }
    return null;
  };

  (Organization as any).create = async (data: any) => {
    const slug = String(data.slug).trim().toLowerCase();
    if (store.organizations.some((o) => o.slug === slug)) {
      const err: any = new Error("Validation error");
      err.name = "SequelizeUniqueConstraintError";
      err.fields = { slug };
      err.parent = { code: "23505", constraint: "organizations_slug_key" };
      throw err;
    }
    const org = {
      id: randomUUID(),
      name: data.name,
      slug,
      is_active: data.is_active ?? true,
      created_at: new Date(),
      updated_at: new Date(),
    };
    store.organizations.push(org);
    return org;
  };

  (User as any).count = async () => store.users.length;

  (User as any).findOne = async (options?: any) => {
    const where = options?.where || {};
    return (
      store.users.find((u) => {
        if (where.email !== undefined && u.email !== where.email) return false;
        if (where.is_active !== undefined && u.is_active !== where.is_active) return false;
        return true;
      }) || null
    );
  };

  (User as any).create = async (data: any) => {
    const normalizedEmail = String(data.email).trim().toLowerCase();
    if (
      simulateDuplicateEmailRaceOnCreate ||
      store.users.some((u) => u.email === normalizedEmail)
    ) {
      const err: any = new Error("duplicate key value violates unique constraint \"users_email_key\"");
      err.name = "SequelizeUniqueConstraintError";
      err.fields = { email: normalizedEmail };
      err.parent = {
        code: "23505",
        constraint: "users_email_key",
        detail: `Key (email)=(${normalizedEmail}) already exists.`,
      };
      throw err;
    }
    const user = {
      id: randomUUID(),
      organization_id: data.organization_id,
      first_name: data.first_name,
      last_name: data.last_name,
      email: normalizedEmail,
      password_hash: data.password_hash,
      is_active: data.is_active ?? true,
      created_at: new Date(),
      updated_at: new Date(),
    };
    store.users.push(user);
    return user;
  };

  (OrganizationUser as any).create = async (data: any) => {
    const membership = {
      id: randomUUID(),
      organization_id: data.organization_id,
      user_id: data.user_id,
      role: data.role || "owner",
      is_active: data.is_active ?? true,
      created_at: new Date(),
      updated_at: new Date(),
    };
    store.organizationUsers.push(membership);
    return membership;
  };

  (OrganizationUser as any).findOne = async (options?: any) => {
    const where = options?.where || {};
    const matches = store.organizationUsers.filter((m) => {
      if (where.user_id !== undefined && m.user_id !== where.user_id) return false;
      if (where.organization_id !== undefined && m.organization_id !== where.organization_id) return false;
      if (where.is_active !== undefined && m.is_active !== where.is_active) return false;
      return true;
    });
    const m = matches[0];
    if (!m) return null;
    const organization = store.organizations.find((o) => o.id === m.organization_id);
    const user = store.users.find((u) => u.id === m.user_id);
    return { ...m, organization, user };
  };

  (Role as any).findOne = async (options?: any) => {
    const where = options?.where || {};
    const code = where.code;
    const orList = where[Op.or] as any[] | undefined;
    const orgIds = orList ? orList.map((entry) => entry.organization_id) : [null];
    return (
      store.roles.find(
        (r) => r.code === code && orgIds.includes(r.organization_id ?? null),
      ) || null
    );
  };

  (UserRole as any).findOrCreate = async (options: any) => {
    if (forceUserRoleError) {
      throw forceUserRoleError;
    }
    const where = options.where;
    let existing = store.userRoles.find(
      (ur) =>
        ur.user_id === where.user_id &&
        ur.organization_id === where.organization_id &&
        ur.role_id === where.role_id,
    );
    if (existing) {
      return [existing, false];
    }
    existing = {
      id: randomUUID(),
      user_id: where.user_id,
      organization_id: where.organization_id,
      role_id: where.role_id,
      created_at: new Date(),
      updated_at: new Date(),
    };
    store.userRoles.push(existing);
    return [existing, true];
  };

  (UserRole as any).findAll = async (options?: any) => {
    const where = options?.where || {};
    const matched = store.userRoles.filter(
      (ur) =>
        ur.user_id === where.user_id &&
        ur.organization_id === where.organization_id,
    );
    return matched.map((ur) => {
      const role = store.roles.find((r) => r.id === ur.role_id);
      const perms = store.rolePermissions
        .filter((rp) => rp.role_id === role?.id)
        .map((rp) => store.permissions.find((p) => p.id === rp.permission_id))
        .filter(Boolean);
      return {
        ...ur,
        role: role ? { ...role, permissions: perms } : null,
      };
    });
  };

  (Session as any).create = async (data: any) => {
    const session = {
      id: randomUUID(),
      user_id: data.user_id,
      refresh_token: data.refresh_token,
      expires_at: data.expires_at,
      user_agent: data.user_agent || null,
      ip_address: data.ip_address || null,
      created_at: new Date(),
      updated_at: new Date(),
    };
    store.sessions.push(session);
    return session;
  };

  return {
    resetStore,
    getStore: () => store,
    setForceUserRoleError: (err: Error | null) => {
      forceUserRoleError = err;
    },
    setSimulateDuplicateEmailRace: (flag: boolean) => {
      simulateDuplicateEmailRaceOnCreate = flag;
    },
    restore() {
      (sequelize as any).transaction = originals.transaction;
      (sequelize as any).query = originals.query;
      (Organization as any).findOne = originals.orgFindOne;
      (Organization as any).create = originals.orgCreate;
      (User as any).findOne = originals.userFindOne;
      (User as any).create = originals.userCreate;
      (User as any).count = originals.userCount;
      (OrganizationUser as any).create = originals.orgUserCreate;
      (OrganizationUser as any).findOne = originals.orgUserFindOne;
      (Role as any).findOne = originals.roleFindOne;
      (UserRole as any).findOrCreate = originals.userRoleFindOrCreate;
      (UserRole as any).findAll = originals.userRoleFindAll;
      (Session as any).create = originals.sessionCreate;
    },
  };
}

async function buildTestServer(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(jwtPlugin);
  await app.register(authRoutes, { prefix: "/eduforge/api/auth" });
  await app.ready();
  return app;
}

const VALID_PAYLOAD = {
  first_name: "Asha",
  last_name: "Patel",
  email: "Asha.Patel@Example.com",
  password: "Password123",
  confirm_password: "Password123",
  organization_name: "Asha Academy",
};

describe("Backend User Registration Implementation", () => {
  const db = installInMemoryDatabaseStub();
  const savedEnv = { ...process.env };
  let app: FastifyInstance;

  beforeEach(async () => {
    db.resetStore();
    defaultMemoryRateLimitFallback.clear();
    process.env.JWT_SECRET = "test-jwt-secret-key-at-least-32-chars";
    process.env.REGISTRATION_MODE = "open";
    delete process.env.REGISTRATION_INVITE_CODE;
    process.env.REGISTRATION_RATE_LIMIT_MAX = "20";
    process.env.REGISTRATION_RATE_LIMIT_WINDOW_MS = "900000";
    process.env.LOGIN_RATE_LIMIT_MAX = "20";
    process.env.LOGIN_RATE_LIMIT_WINDOW_MS = "900000";
    app = await buildTestServer();
  });

  after(async () => {
    if (app) await app.close();
    db.restore();
    process.env = savedEnv;
  });

  it("valid registration returns 201 and atomically creates organization, user, owner membership, organization_admin UserRole, Session, and JWT", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: VALID_PAYLOAD,
    });

    assert.equal(res.statusCode, 201);
    const body = res.json();
    assert.equal(body.success, true);
    assert.equal(body.message, "User registered successfully");
    assert.equal(body.data.token_type, "Bearer");
    assert.ok(body.data.access_token);
    assert.ok(body.data.refresh_token);

    const store = db.getStore();
    assert.equal(store.organizations.length, 1);
    assert.equal(store.users.length, 1);
    assert.equal(store.organizationUsers.length, 1);
    assert.equal(store.userRoles.length, 1);
    assert.equal(store.sessions.length, 1);
    assert.equal(store.transactionsCommitted, 1);

    const org = store.organizations[0];
    const user = store.users[0];
    const membership = store.organizationUsers[0];
    const userRole = store.userRoles[0];
    const assignedRole = store.roles.find((r) => r.id === userRole.role_id);

    assert.equal(org.name, "Asha Academy");
    assert.equal(org.slug, "asha-academy");
    assert.equal(user.email, "asha.patel@example.com");
    assert.equal(user.organization_id, org.id);
    assert.equal((user as any).confirm_password, undefined);
    assert.equal(membership.organization_id, org.id);
    assert.equal(membership.user_id, user.id);
    assert.equal(membership.role, "owner");
    assert.equal(assignedRole?.code, "organization_admin");
    assert.equal(userRole.organization_id, org.id);

    const decoded = app.verifyAccessToken(body.data.access_token);
    assert.equal(decoded.sub, user.id);
    assert.equal(decoded.email, "asha.patel@example.com");
    assert.equal(decoded.organization_id, org.id);
    assert.equal(decoded.role, "owner");
    assert.deepEqual(decoded.role_ids, [assignedRole!.id]);
    assert.ok(decoded.permissions_version);
  });

  it("rejects weak passwords (too short, missing letter, missing number, >72 bytes) with 400", async () => {
    for (const badPassword of [
      "Pass1",
      "12345678",
      "abcdefgh",
      "A1" + "b".repeat(71),
    ]) {
      const res = await app.inject({
        method: "POST",
        url: "/eduforge/api/auth/register",
        payload: {
          ...VALID_PAYLOAD,
          password: badPassword,
          confirm_password: badPassword,
        },
      });
      assert.equal(res.statusCode, 400, `Expected 400 for password length=${badPassword.length}`);
    }
    assert.equal(db.getStore().users.length, 0);
  });

  it("rejects mismatched confirm_password with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: {
        ...VALID_PAYLOAD,
        confirm_password: "Password999",
      },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().message, "Password confirmation does not match");
    assert.equal(db.getStore().users.length, 0);
  });

  it("rejects invalid email with 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: {
        ...VALID_PAYLOAD,
        email: "not-an-email",
      },
    });
    assert.equal(res.statusCode, 400);
  });

  it("rejects duplicate email (case-insensitive) and inactive existing email with 409", async () => {
    const first = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: VALID_PAYLOAD,
    });
    assert.equal(first.statusCode, 201);

    const dup = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: {
        ...VALID_PAYLOAD,
        email: "  asha.patel@example.com ",
        organization_name: "Second Academy",
      },
    });
    assert.equal(dup.statusCode, 409);

    // Deactivate user and retry with the same email -> still 409 (not 500!)
    db.getStore().users[0].is_active = false;
    const inactiveDup = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: {
        ...VALID_PAYLOAD,
        email: "asha.patel@example.com",
        organization_name: "Third Academy",
      },
    });
    assert.equal(inactiveDup.statusCode, 409);
  });

  it("handles concurrent duplicate requests and Postgres 23505 unique constraint errors safely with 409", async () => {
    const [r1, r2] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/eduforge/api/auth/register",
        payload: VALID_PAYLOAD,
      }),
      app.inject({
        method: "POST",
        url: "/eduforge/api/auth/register",
        payload: VALID_PAYLOAD,
      }),
    ]);

    const statuses = [r1.statusCode, r2.statusCode].sort();
    assert.deepEqual(statuses, [201, 409]);
    assert.equal(db.getStore().users.length, 1);

    // Explicitly simulate race where 23505 happens inside User.create despite pre-check
    db.resetStore();
    db.setSimulateDuplicateEmailRace(true);
    const raceRes = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: { ...VALID_PAYLOAD, email: "race@example.com" },
    });
    assert.equal(raceRes.statusCode, 409);
    assert.equal(db.getStore().organizations.length, 0);
  });

  it("rolls back complete registration (organization, user, membership, session) if RBAC assignment fails, and hides internal errors with sanitized 500", async () => {
    db.setForceUserRoleError(new Error("SQLSTATE 42P01: relation user_roles constraint failure"));

    const res = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: VALID_PAYLOAD,
    });

    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.json(), {
      success: false,
      message: "Failed to register user",
    });

    const store = db.getStore();
    assert.equal(store.transactionsRolledBack, 1);
    assert.equal(store.organizations.length, 0);
    assert.equal(store.users.length, 0);
    assert.equal(store.organizationUsers.length, 0);
    assert.equal(store.userRoles.length, 0);
    assert.equal(store.sessions.length, 0);
  });

  it("prevents public registration from assigning super_admin or setting organization_id/role/permissions", async () => {
    for (const extra of [
      { role: "super_admin" },
      { organization_id: randomUUID() },
      { permissions: ["ORG_ADMIN"] },
      { super_admin: true },
    ]) {
      const res = await app.inject({
        method: "POST",
        url: "/eduforge/api/auth/register",
        payload: { ...VALID_PAYLOAD, ...extra },
      });
      assert.equal(res.statusCode, 400);
    }

    // Even at AuthService layer, passed extra properties never elevate role
    const authService = new AuthService(new AuthRepository(), new RbacService(new RoleRepository()));
    const result = await authService.register(
      { ...VALID_PAYLOAD, role: "super_admin" } as any,
      app,
    );
    assert.equal(result.membership.role, "owner");
    const assignedRole = db.getStore().roles.find(
      (r) => r.id === result.membership.role_ids[0],
    );
    assert.equal(assignedRole?.code, "organization_admin");
  });

  it("enforces first_user_only mode including advisory lock serialization for concurrent first-user requests", async () => {
    process.env.REGISTRATION_MODE = "first_user_only";

    const [first, second] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/eduforge/api/auth/register",
        payload: { ...VALID_PAYLOAD, email: "first@example.com" },
      }),
      app.inject({
        method: "POST",
        url: "/eduforge/api/auth/register",
        payload: { ...VALID_PAYLOAD, email: "second@example.com", organization_name: "Second Org" },
      }),
    ]);

    const codes = [first.statusCode, second.statusCode].sort();
    assert.deepEqual(codes, [201, 403]);
    assert.equal(db.getStore().users.length, 1);
    assert.ok(db.getStore().advisoryLocks.length >= 1);

    const third = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: { ...VALID_PAYLOAD, email: "third@example.com", organization_name: "Third Org" },
    });
    assert.equal(third.statusCode, 403);
  });

  it("enforces invite_code mode and never exposes the expected invite code", async () => {
    process.env.REGISTRATION_MODE = "invite_code";
    process.env.REGISTRATION_INVITE_CODE = "super-secret-invite-2026";

    const missing = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: VALID_PAYLOAD,
    });
    assert.equal(missing.statusCode, 403);
    assert.ok(!missing.body.includes("super-secret-invite-2026"));

    const wrong = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: { ...VALID_PAYLOAD, registration_code: "wrong-code" },
    });
    assert.equal(wrong.statusCode, 403);
    assert.ok(!wrong.body.includes("super-secret-invite-2026"));

    const valid = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: { ...VALID_PAYLOAD, registration_code: "super-secret-invite-2026" },
    });
    assert.equal(valid.statusCode, 201);
  });

  it("enforces disabled mode with 403", async () => {
    process.env.REGISTRATION_MODE = "disabled";
    const res = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: VALID_PAYLOAD,
    });
    assert.equal(res.statusCode, 403);
    assert.equal(db.getStore().users.length, 0);
  });

  it("enforces rate limiting with 429 on /register and /login using Redis or safe memory fallback", async () => {
    process.env.REGISTRATION_RATE_LIMIT_MAX = "2";
    process.env.REGISTRATION_RATE_LIMIT_WINDOW_MS = "60000";

    const r1 = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: { ...VALID_PAYLOAD, email: "r1@example.com" },
    });
    assert.equal(r1.statusCode, 201);

    const r2 = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: { ...VALID_PAYLOAD, email: "r2@example.com", organization_name: "Org 2" },
    });
    assert.equal(r2.statusCode, 201);

    const r3 = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: { ...VALID_PAYLOAD, email: "r3@example.com", organization_name: "Org 3" },
    });
    assert.equal(r3.statusCode, 429);
    assert.ok(r3.headers["retry-after"]);

    // Verify Redis client integration & Redis error fallback safety directly
    const redisMap = new Map<string, number>();
    const fakeRedis = {
      isOpen: true,
      async incr(key: string) {
        const next = (redisMap.get(key) || 0) + 1;
        redisMap.set(key, next);
        return next;
      },
      async pTTL() {
        return 60000;
      },
      async pExpire() {
        return 1;
      },
    };
    const fallback = new InMemoryRateLimitFallback();
    const limiterApp = Fastify({ logger: false });
    limiterApp.post(
      "/test",
      {
        preValidation: createRateLimiter(
          {
            keyPrefix: "unit",
            resolveLimits: () => ({ max: 2, windowMs: 60000 }),
            redisClient: fakeRedis,
          },
          fallback,
        ),
      },
      async () => ({ ok: true }),
    );
    await limiterApp.ready();

    assert.equal((await limiterApp.inject({ method: "POST", url: "/test", payload: { email: "u@example.com" } })).statusCode, 200);
    assert.equal((await limiterApp.inject({ method: "POST", url: "/test", payload: { email: "u@example.com" } })).statusCode, 200);
    assert.equal((await limiterApp.inject({ method: "POST", url: "/test", payload: { email: "u@example.com" } })).statusCode, 429);

    // Simulate Redis throwing -> must NOT fail-open to unlimited requests!
    fakeRedis.incr = async () => {
      throw new Error("Redis connection lost");
    };
    assert.equal((await limiterApp.inject({ method: "POST", url: "/test", payload: { email: "f@example.com" } })).statusCode, 200);
    assert.equal((await limiterApp.inject({ method: "POST", url: "/test", payload: { email: "f@example.com" } })).statusCode, 200);
    assert.equal((await limiterApp.inject({ method: "POST", url: "/test", payload: { email: "f@example.com" } })).statusCode, 429);

    await limiterApp.close();
  });

  it("validates startup config and CORS origins safely (no silent fallback to open mode or production wildcard)", () => {
    assert.equal(getAuthConfig({} as any).registrationMode, "first_user_only");
    assert.throws(() => validateAuthStartupConfig({ REGISTRATION_MODE: "invalid_mode" } as any));
    assert.throws(() => validateAuthStartupConfig({ REGISTRATION_MODE: "invite_code" } as any));
    assert.throws(() => validateAuthStartupConfig({ REGISTRATION_RATE_LIMIT_MAX: "0" } as any));

    assert.deepEqual(getCorsOrigins({} as any), ["http://localhost:4200", "http://127.0.0.1:4200"]);
    assert.deepEqual(
      getCorsOrigins({ NODE_ENV: "production", CORS_ORIGIN: "https://app.eduforge.com,https://admin.eduforge.com" } as any),
      ["https://app.eduforge.com", "https://admin.eduforge.com"],
    );
    assert.throws(() => getCorsOrigins({ NODE_ENV: "production" } as any));
    assert.throws(() => getCorsOrigins({ NODE_ENV: "production", CORS_ORIGIN: "*" } as any));
  });
});
