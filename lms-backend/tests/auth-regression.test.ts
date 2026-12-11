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
import { Student } from "../src/modules/students/student.model";
import jwtPlugin from "../src/plugins/jwt.plugin";
import authRoutes from "../src/modules/auth/auth.routes";
import { requirePermission } from "../src/middleware/rbac.middleware";
import { MemberService } from "../src/modules/members/member.service";
import { MemberRepository } from "../src/modules/members/member.repository";
import { defaultMemoryRateLimitFallback } from "../src/middleware/rate-limit.middleware";
import { asyncLocalStorage } from "../src/constants/request-context";

describe("Auth, RBAC, Tenant Isolation & Member Regression Suite", () => {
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
    orgUserCount: OrganizationUser.count,
    roleFindOne: Role.findOne,
    permissionFindOne: Permission.findOne,
    userRoleFindOrCreate: UserRole.findOrCreate,
    userRoleFindAll: UserRole.findAll,
    sessionCreate: Session.create,
    studentFindOrCreate: Student.findOrCreate,
  };

  let organizations: any[] = [];
  let users: any[] = [];
  let orgUsers: any[] = [];
  let roles: any[] = [];
  let permissions: any[] = [];
  let rolePermissions: any[] = [];
  let userRoles: any[] = [];
  let sessions: any[] = [];
  let students: any[] = [];
  let app: FastifyInstance;

  function resetData() {
    const pView = { id: randomUUID(), code: "LMS_VIEW", name: "View LMS", description: null };
    const pOrg = { id: randomUUID(), code: "ORG_ADMIN", name: "Org Admin", description: null };
    const pMemberCreate = { id: randomUUID(), code: "MEMBER_CREATE", name: "Create Member", description: null };
    const rOrgAdmin = { id: randomUUID(), organization_id: null, code: "organization_admin", name: "Organization Admin", is_system_role: true };
    const rTeacher = { id: randomUUID(), organization_id: null, code: "teacher", name: "Teacher", is_system_role: true };
    const rStudent = { id: randomUUID(), organization_id: null, code: "student", name: "Student", is_system_role: true };

    organizations = [];
    users = [];
    orgUsers = [];
    roles = [rOrgAdmin, rTeacher, rStudent];
    permissions = [pView, pOrg, pMemberCreate];
    rolePermissions = [
      { role_id: rOrgAdmin.id, permission_id: pView.id },
      { role_id: rOrgAdmin.id, permission_id: pOrg.id },
      { role_id: rOrgAdmin.id, permission_id: pMemberCreate.id },
      { role_id: rTeacher.id, permission_id: pView.id },
      { role_id: rStudent.id, permission_id: pView.id },
    ];
    userRoles = [];
    sessions = [];
    students = [];
  }

  beforeEach(async () => {
    resetData();
    defaultMemoryRateLimitFallback.clear();
    process.env.JWT_SECRET = "test-jwt-secret-key-at-least-32-chars";
    process.env.REGISTRATION_MODE = "open";
    process.env.REGISTRATION_RATE_LIMIT_MAX = "20";
    process.env.LOGIN_RATE_LIMIT_MAX = "20";

    (sequelize as any).transaction = async (fn?: (t: any) => Promise<any>) => {
      if (typeof fn === "function") {
        return fn({});
      }
      return {
        commit: async () => {},
        rollback: async () => {},
      };
    };
    (sequelize as any).query = async () => [[], null];
    (Organization as any).findOne = async ({ where }: any) =>
      organizations.find((o) => o.slug === where?.slug) || null;
    (Organization as any).create = async (data: any) => {
      const org = { id: randomUUID(), ...data, is_active: true, created_at: new Date(), updated_at: new Date() };
      organizations.push(org);
      return org;
    };
    (User as any).count = async () => users.length;
    (User as any).findOne = async ({ where }: any) =>
      users.find((u) => {
        if (where.email !== undefined && u.email !== where.email) return false;
        if (where.is_active !== undefined && u.is_active !== where.is_active) return false;
        return true;
      }) || null;
    (User as any).create = async (data: any) => {
      const u = { id: randomUUID(), ...data, email: data.email.trim().toLowerCase(), is_active: true, created_at: new Date(), updated_at: new Date() };
      users.push(u);
      return u;
    };
    (OrganizationUser as any).create = async (data: any) => {
      const m = { id: randomUUID(), ...data, is_active: true, created_at: new Date(), updated_at: new Date() };
      orgUsers.push(m);
      return m;
    };
    (OrganizationUser as any).count = async ({ where }: any) =>
      orgUsers.filter((m) => m.user_id === where.user_id && m.is_active === where.is_active).length;
    (OrganizationUser as any).findOne = async ({ where }: any) => {
      const m = orgUsers.find((item) => {
        if (where.user_id !== undefined && item.user_id !== where.user_id) return false;
        if (where.organization_id !== undefined && item.organization_id !== where.organization_id) return false;
        if (where.is_active !== undefined && item.is_active !== where.is_active) return false;
        return true;
      });
      if (!m) return null;
      return {
        ...m,
        organization: organizations.find((o) => o.id === m.organization_id),
        user: users.find((u) => u.id === m.user_id),
      };
    };
    (Role as any).findOne = async ({ where }: any) => {
      const orList = where[Op.or] as any[] | undefined;
      const orgIds = orList ? orList.map((e) => e.organization_id) : [null];
      return roles.find((r) => r.code === where.code && orgIds.includes(r.organization_id ?? null)) || null;
    };
    (Permission as any).findOne = async ({ where }: any) =>
      permissions.find((p) => p.code === where?.code) || null;
    (UserRole as any).findOrCreate = async ({ where }: any) => {
      let existing = userRoles.find(
        (ur) => ur.user_id === where.user_id && ur.organization_id === where.organization_id && ur.role_id === where.role_id,
      );
      if (existing) return [existing, false];
      existing = { id: randomUUID(), ...where };
      userRoles.push(existing);
      return [existing, true];
    };
    (UserRole as any).findAll = async ({ where }: any) =>
      userRoles
        .filter((ur) => ur.user_id === where.user_id && ur.organization_id === where.organization_id)
        .map((ur) => {
          const role = roles.find((r) => r.id === ur.role_id);
          const perms = rolePermissions
            .filter((rp) => rp.role_id === role?.id)
            .map((rp) => permissions.find((p) => p.id === rp.permission_id))
            .filter(Boolean);
          return { ...ur, role: role ? { ...role, permissions: perms } : null };
        });
    (Session as any).create = async (data: any) => {
      const s = { id: randomUUID(), ...data, created_at: new Date(), updated_at: new Date() };
      sessions.push(s);
      return s;
    };
    (Student as any).findOrCreate = async ({ defaults }: any) => {
      const existing = students.find(
        (s) => s.organization_id === defaults.organization_id && s.user_id === defaults.user_id,
      );
      if (existing) return [existing, false];
      const s = { id: randomUUID(), ...defaults };
      students.push(s);
      return [s, true];
    };

    app = Fastify({ logger: false });
    app.addHook("onRequest", (req, reply, done) => {
      asyncLocalStorage.run({ queryCount: 0 }, done);
    });
    await app.register(jwtPlugin);
    await app.register(authRoutes, { prefix: "/eduforge/api/auth" });
    app.get(
      "/eduforge/api/organizations/:organization_id/protected",
      { preHandler: requirePermission("ORG_ADMIN") },
      async (req) => ({
        success: true,
        organization_id: req.user?.organization_id,
        context_org_id: asyncLocalStorage.getStore()?.organizationId,
      }),
    );
    await app.ready();
  });

  after(async () => {
    if (app) await app.close();
    (sequelize as any).transaction = originals.transaction;
    (sequelize as any).query = originals.query;
    (Organization as any).findOne = originals.orgFindOne;
    (Organization as any).create = originals.orgCreate;
    (User as any).findOne = originals.userFindOne;
    (User as any).create = originals.userCreate;
    (User as any).count = originals.userCount;
    (OrganizationUser as any).create = originals.orgUserCreate;
    (OrganizationUser as any).findOne = originals.orgUserFindOne;
    (OrganizationUser as any).count = originals.orgUserCount;
    (Role as any).findOne = originals.roleFindOne;
    (Permission as any).findOne = originals.permissionFindOne;
    (UserRole as any).findOrCreate = originals.userRoleFindOrCreate;
    (UserRole as any).findAll = originals.userRoleFindAll;
    (Session as any).create = originals.sessionCreate;
    (Student as any).findOrCreate = originals.studentFindOrCreate;
  });

  it("supports login, wrong password rejection, /auth/me, /auth/permissions, RBAC, and tenant isolation", async () => {
    const reg = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: {
        first_name: "Maya",
        last_name: "Rao",
        email: "maya@org-a.edu",
        password: "Password123",
        confirm_password: "Password123",
        organization_name: "Org A",
      },
    });
    assert.equal(reg.statusCode, 201);
    const orgAId = reg.json().data.organization.id;

    // Login succeeds & creates session
    const loginRes = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/login",
      payload: { email: "maya@org-a.edu", password: "Password123" },
    });
    assert.equal(loginRes.statusCode, 200);
    const token = loginRes.json().data.access_token;
    assert.equal(sessions.length, 2);

    // Wrong password rejected with 401
    const badLogin = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/login",
      payload: { email: "maya@org-a.edu", password: "WrongPassword123" },
    });
    assert.equal(badLogin.statusCode, 401);

    // GET /auth/me
    const meRes = await app.inject({
      method: "GET",
      url: "/eduforge/api/auth/me",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(meRes.statusCode, 200);
    assert.equal(meRes.json().data.user.email, "maya@org-a.edu");
    assert.equal(meRes.json().data.organization.id, orgAId);

    // GET /auth/permissions
    const permRes = await app.inject({
      method: "GET",
      url: "/eduforge/api/auth/permissions",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(permRes.statusCode, 200);
    assert.ok(permRes.json().data.permission_codes.includes("ORG_ADMIN"));

    // Unauthenticated rejected
    const unauth = await app.inject({
      method: "GET",
      url: "/eduforge/api/auth/me",
    });
    assert.equal(unauth.statusCode, 401);

    // Same-org RBAC succeeds and propagates organizationId to request context
    const sameOrg = await app.inject({
      method: "GET",
      url: `/eduforge/api/organizations/${orgAId}/protected`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(sameOrg.statusCode, 200);
    assert.equal(sameOrg.json().context_org_id, orgAId);

    // Cross-org access forbidden (403)
    const crossOrg = await app.inject({
      method: "GET",
      url: `/eduforge/api/organizations/${randomUUID()}/protected`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(crossOrg.statusCode, 403);
  });

  it("preserves MemberService.createMember for teacher and student creation and student login", async () => {
    const reg = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/register",
      payload: {
        first_name: "Owner",
        last_name: "Admin",
        email: "owner@school.edu",
        password: "Password123",
        confirm_password: "Password123",
        organization_name: "School One",
      },
    });
    const orgId = reg.json().data.organization.id;

    const repoStub = new MemberRepository();
    (repoStub as any).getMemberById = async (organizationId: string, userId: string) => ({
      organization_id: organizationId,
      user_id: userId,
    });
    const memberService = new MemberService(repoStub);

    await memberService.createMember(orgId, {
      first_name: "Tia",
      last_name: "Teacher",
      email: "teacher@school.edu",
      role: "teacher",
      password: "Password123",
      confirm_password: "Password123",
    });

    await memberService.createMember(orgId, {
      first_name: "Sam",
      last_name: "Student",
      email: "student@school.edu",
      role: "student",
      password: "Password123",
      confirm_password: "Password123",
    });

    assert.equal(students.length, 1);

    const studentLogin = await app.inject({
      method: "POST",
      url: "/eduforge/api/auth/login",
      payload: { email: "student@school.edu", password: "Password123" },
    });
    assert.equal(studentLogin.statusCode, 200);
    const studentToken = studentLogin.json().data.access_token;

    // Student cannot access ORG_ADMIN protected route
    const forbidden = await app.inject({
      method: "GET",
      url: `/eduforge/api/organizations/${orgId}/protected`,
      headers: { authorization: `Bearer ${studentToken}` },
    });
    assert.equal(forbidden.statusCode, 403);
  });
});
