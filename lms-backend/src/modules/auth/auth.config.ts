import { timingSafeEqual, createHash } from "crypto";

export type RegistrationMode =
  | "open"
  | "first_user_only"
  | "invite_code"
  | "disabled";

export interface AuthConfig {
  registrationMode: RegistrationMode;
  registrationInviteCode: string | null;
  registrationRateLimitMax: number;
  registrationRateLimitWindowMs: number;
  loginRateLimitMax: number;
  loginRateLimitWindowMs: number;
}

const VALID_REGISTRATION_MODES = new Set<RegistrationMode>([
  "open",
  "first_user_only",
  "invite_code",
  "disabled",
]);

function parsePositiveInt(
  rawValue: string | undefined,
  defaultValue: number,
  envName: string,
  minValue = 1,
): number {
  if (rawValue === undefined || rawValue.trim() === "") {
    return defaultValue;
  }

  const parsed = Number(rawValue);
  if (!Number.isInteger(parsed) || parsed < minValue) {
    throw new Error(
      `Invalid ${envName} configuration: expected an integer >= ${minValue}`,
    );
  }

  return parsed;
}

export function getAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
): AuthConfig {
  const rawMode = env.REGISTRATION_MODE?.trim().toLowerCase();
  const registrationMode: RegistrationMode = rawMode
    ? (rawMode as RegistrationMode)
    : "first_user_only";

  if (!VALID_REGISTRATION_MODES.has(registrationMode)) {
    throw new Error(
      `Invalid REGISTRATION_MODE '${env.REGISTRATION_MODE}'. Allowed values: open, first_user_only, invite_code, disabled`,
    );
  }

  const rawInviteCode = env.REGISTRATION_INVITE_CODE?.trim() || null;
  if (registrationMode === "invite_code" && !rawInviteCode) {
    throw new Error(
      "REGISTRATION_INVITE_CODE is required when REGISTRATION_MODE is set to 'invite_code'",
    );
  }

  return {
    registrationMode,
    registrationInviteCode: rawInviteCode,
    registrationRateLimitMax: parsePositiveInt(
      env.REGISTRATION_RATE_LIMIT_MAX,
      5,
      "REGISTRATION_RATE_LIMIT_MAX",
      1,
    ),
    registrationRateLimitWindowMs: parsePositiveInt(
      env.REGISTRATION_RATE_LIMIT_WINDOW_MS,
      900000,
      "REGISTRATION_RATE_LIMIT_WINDOW_MS",
      1000,
    ),
    loginRateLimitMax: parsePositiveInt(
      env.LOGIN_RATE_LIMIT_MAX,
      10,
      "LOGIN_RATE_LIMIT_MAX",
      1,
    ),
    loginRateLimitWindowMs: parsePositiveInt(
      env.LOGIN_RATE_LIMIT_WINDOW_MS,
      900000,
      "LOGIN_RATE_LIMIT_WINDOW_MS",
      1000,
    ),
  };
}

export function getCorsOrigins(
  env: NodeJS.ProcessEnv = process.env,
): string | string[] {
  const rawOrigins = env.CORS_ORIGIN?.trim();

  if (!rawOrigins) {
    if (env.NODE_ENV === "production") {
      throw new Error(
        "CORS_ORIGIN environment variable is required when NODE_ENV is 'production'",
      );
    }

    return ["http://localhost:4200", "http://127.0.0.1:4200"];
  }

  if (rawOrigins === "*") {
    if (env.NODE_ENV === "production") {
      throw new Error(
        "Wildcard CORS_ORIGIN '*' is forbidden when NODE_ENV is 'production'",
      );
    }
    return "*";
  }

  const origins = rawOrigins
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (origins.length === 0) {
    throw new Error("CORS_ORIGIN must specify at least one valid origin");
  }

  return origins.length === 1 ? origins[0] : origins;
}

export function validateAuthStartupConfig(
  env: NodeJS.ProcessEnv = process.env,
): AuthConfig {
  return getAuthConfig(env);
}

export function validateServerStartupConfig(
  env: NodeJS.ProcessEnv = process.env,
): void {
  getAuthConfig(env);
  getCorsOrigins(env);
}

export function verifyInviteCodeConstantTime(
  supplied: string | undefined,
  expected: string,
): boolean {
  if (!supplied || !supplied.trim()) {
    return false;
  }

  const suppliedDigest = createHash("sha256")
    .update(supplied.trim(), "utf8")
    .digest();
  const expectedDigest = createHash("sha256")
    .update(expected.trim(), "utf8")
    .digest();

  return timingSafeEqual(suppliedDigest, expectedDigest);
}
