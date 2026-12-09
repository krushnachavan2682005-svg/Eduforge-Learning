import { Course } from "./course.model";
import { redis } from "../../config/redis_client";
import { CourseRepository } from "./course.repository";
import {
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
} from "../../utils/globalErrorHandlingFile";
import S3_FOLDER from "../../constants/s3-folder-constant";
import { handleFormDataFileUpload } from "../../utils/s3-upload-utility";
import { ALLOWED_MIME_TYPES } from "../../constants/mimeType";
import { SingleFlightGroup } from "../../utils/single_flight";

const CACHE_TTL_SECONDS = 300;
const NEGATIVE_CACHE_TTL_SECONDS = 60;
const LOCK_TTL_MS = 2000;
const WAIT_BUDGET_MS = 3000;
const INITIAL_BACKOFF_MS = 50;
const MAX_BACKOFF_MS = 400;
const SINGLE_FLIGHT_TIMEOUT_MS = 4000;

export const courseSingleFlight = new SingleFlightGroup();

export class CourseService {
  private courseRepo = new CourseRepository();
  public readonly singleFlight = courseSingleFlight;

  async getAllCourses(
    organizationId: string,
    page: number,
    limit: number,
    cursor: string | undefined,
    filters: Record<string, any>,
    skipFirstLesson: boolean,
    includeLessons: boolean = false,
  ) {
    return await this.courseRepo.getAllCourses(
      organizationId,
      page,
      limit,
      cursor,
      filters,
      skipFirstLesson,
      includeLessons,
    );
  }

  async getCourseById(organizationId: string, id: string) {
    const key = `org:${organizationId}:course:${id}`;
    const lockKey = `${key}:lock`;

    return this.singleFlight.do(
      key,
      async () => {
        // 1. Initial Cache Read: try/catch must cover only redis.get(key)
        let cached: string | null = null;
        try {
          cached = await redis.get(key);
        } catch (err) {
          // REDIS GET FAILURE POLICY: Fail-open (cache bypass / treat as cache miss).
          // If Redis GET fails (e.g. temporary network partition, timeout, or Redis outage),
          // log the warning and proceed with cached = null. This allows the request to attempt
          // distributed lock acquisition and PostgreSQL rebuild rather than failing immediately.
          console.warn(`Redis GET failed for key "${key}":`, err);
        }

        // Handle "NOT_FOUND" outside the catch by throwing NotFoundError
        if (cached === "NOT_FOUND") {
          throw new NotFoundError("Course not found");
        }

        // Parse normal cached JSON outside the GET try/catch
        if (cached !== null) {
          return JSON.parse(cached);
        }

        // Winner Rebuild Flow helper: executed only after lock acquisition
        const runWinnerRebuild = async (): Promise<any> => {
          try {
            
            // GET the cache key again before querying PostgreSQL (double-checked locking)
            let secondCached: string | null = null;
            try {
              secondCached = await redis.get(key);
            } catch (err) {
              // REDIS GET FAILURE POLICY: Fail-open on double-check
              console.warn(
                `Redis GET (double-check) failed for key "${key}":`,
                err,
              );
            }

            // Treat "NOT_FOUND" as a cache hit and throw NotFoundError
            if (secondCached === "NOT_FOUND") {
              throw new NotFoundError("Course not found");
            }

            // Return cached JSON immediately if found
            if (secondCached !== null) {
              return JSON.parse(secondCached);
            }

            // Only query PostgreSQL if the second GET is a genuine cache miss
            const course = await this.courseRepo.getCourseById(
              organizationId,
              id,
            );

            if (!course || (Array.isArray(course) && course.length === 0)) {
              // Cache "NOT_FOUND" for 60 seconds, then throw NotFoundError
              try {
                await redis.set(key, "NOT_FOUND", {
                  EX: NEGATIVE_CACHE_TTL_SECONDS,
                });
              } catch (err) {
                console.warn(
                  `Failed to set negative cache for key "${key}":`,
                  err,
                );
              }
              throw new NotFoundError("Course not found");
            }

            // Cache course JSON for 300 seconds
            try {
              await redis.set(key, JSON.stringify(course), {
                EX: CACHE_TTL_SECONDS,
              });
            } catch (err) {
              console.warn(
                `Failed to set positive cache for key "${key}":`,
                err,
              );
            }

            return course;
          } finally {
            try {
              // KNOWN-UNSAFE RELEASE: will be replaced by atomic Lua script on Day 4.
              await redis.del(lockKey);
            } catch (err) {
              console.warn(`Failed to release lock "${lockKey}":`, err);
            }
          }
        };

        // 2. Initial lock acquisition attempt using fresh UUID token
        const initialToken = crypto.randomUUID();
        let acquired: string | null = null;
        try {
          acquired = await redis.set(lockKey, initialToken, {
            NX: true,
            PX: LOCK_TTL_MS,
          });
        } catch (err) {
          console.warn(
            `Initial lock acquisition failed for key "${lockKey}":`,
            err,
          );
        }

        if (acquired) {
          return await runWinnerRebuild();
        }

        // 3. Waiter Flow: if lock acquisition returns null
        const startTime = Date.now();
        let backoffMs = INITIAL_BACKOFF_MS;

        while (Date.now() - startTime < WAIT_BUDGET_MS) {
          const elapsed = Date.now() - startTime;
          const remaining = WAIT_BUDGET_MS - elapsed;
          if (remaining <= 0) {
            break;
          }

          // Exponential backoff with random jitter bounded by remaining budget
          const jitter = Math.floor(Math.random() * (backoffMs * 0.5));
          const sleepMs = Math.min(backoffMs + jitter, remaining);
          await new Promise((resolve) => setTimeout(resolve, sleepMs));

          // Poll ONLY the cache key (never GET or poll the lock key)
          let pollCached: string | null = null;
          try {
            pollCached = await redis.get(key);
          } catch (err) {
            // REDIS GET FAILURE POLICY: Fail-open on poll
            console.warn(`Redis GET poll failed for key "${key}":`, err);
          }

          if (pollCached === "NOT_FOUND") {
            throw new NotFoundError("Course not found");
          }

          if (pollCached !== null) {
            return JSON.parse(pollCached);
          }

          if (Date.now() - startTime >= WAIT_BUDGET_MS) {
            break;
          }

          // After each cache miss, retry SET NX PX in case previous holder crashed and TTL expired
          const retryToken = crypto.randomUUID();
          let retryAcquired: string | null = null;
          try {
            retryAcquired = await redis.set(lockKey, retryToken, {
              NX: true,
              PX: LOCK_TTL_MS,
            });
          } catch (err) {
            console.warn(
              `Retry lock acquisition failed for key "${lockKey}":`,
              err,
            );
          }

          if (retryAcquired) {
            return await runWinnerRebuild();
          }

          // Increase backoff exponentially up to MAX_BACKOFF_MS
          backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
        }

        // Total wait budget expired: throw clear 503 error (never query PostgreSQL directly as fallback)
        throw new ServiceUnavailableError(
          "Service is currently busy, try again later."
        );
      },
      { timeoutMs: SINGLE_FLIGHT_TIMEOUT_MS },
    );
  }

  async createCourse(organizationId: string, data: Partial<Course>) {
    try {
      return await this.courseRepo.createCourse(organizationId, data);
    } catch (error: any) {
      if (error?.message?.includes("already exists")) {
        throw new ConflictError(error.message);
      }
      throw error;
    }
  }

  async updateCourse(
    organizationId: string,
    id: string,
    data: Partial<Course>,
  ) {
    const key = `org:${organizationId}:course:${id}`;
    const course = await this.courseRepo.findById(organizationId, id);
    if (!course) {
      throw new NotFoundError("Course not found");
    }

    try {
      const updated = await this.courseRepo.updateCourse(course, data);
      try {
        await redis.del(key);
      } catch (err) {
        console.warn(
          "Redis Key Deletation Failed The following error introduced",
          err,
        );
      }
      return updated;
    } catch (error: any) {
      if (error?.message?.includes("already exists")) {
        throw new ConflictError(error.message);
      }
      throw error;
    }
  }

  async deleteCourse(organizationId: string, id: string) {
    const key = `org:${organizationId}:course:${id}`;

    const course = await this.courseRepo.findById(organizationId, id);

    if (!course) {
      throw new NotFoundError("Course not found");
    }

    const result = await this.courseRepo.deleteCourse(course);

    console.log("DB Course Deletion Successful, Deleting Redis Key");

    try {
      await redis.del(key);
    } catch (err) {
      console.warn(
        "Redis Key Deletation Failed The following error introduced",
        err,
      );
    }

    return result;
  }

  async uploadCourseImage(
    organizationId: string,
    file: any,
    server: any,
    id: string,
  ) {
    const folder = S3_FOLDER.COURSR_FOLDER(organizationId, id);

    const result = await handleFormDataFileUpload(file, { server } as any, {
      folder,
      allowedTypes: ALLOWED_MIME_TYPES,
      maxSize: 5 * 1024 * 1024,
    });

    return result;
  }
}
