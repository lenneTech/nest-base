import { HttpException, HttpStatus, Logger } from "@nestjs/common";
import type { ArgumentsHost } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { ProblemDetailsExceptionFilter } from "../../src/core/errors/problem-details.filter.js";

/**
 * A rejected write must leave a trace.
 *
 * Concrete trigger downstream: three `POST` requests failed with 400 on a
 * staging deployment. The reverse-proxy access log had the status code, the
 * API had NOTHING — WHICH rule rejected the payload did not exist
 * server-side at all, and the cause had to be reconstructed from the source.
 *
 * The filter used to log only 5xx (error) and TenantIsolationError (warn);
 * every 4xx response was invisible.
 */

interface CapturedResponse {
  statusCode: number;
  body: unknown;
}

function fakeHost(method: string, url: string): { host: ArgumentsHost; res: CapturedResponse } {
  const res: CapturedResponse = { statusCode: 0, body: undefined };
  const host = {
    switchToHttp: () => ({
      getRequest: () => ({ method, url, originalUrl: url }),
      getResponse: () => ({
        setHeader: () => undefined,
        status(code: number) {
          res.statusCode = code;
          return this;
        },
        json(payload: unknown) {
          res.body = payload;
          return this;
        },
      }),
    }),
  } as unknown as ArgumentsHost;
  return { host, res };
}

function zodErrorFor(value: unknown): z.ZodError {
  const schema = z.object({ parkId: z.string().min(1), priority: z.number() });
  const parsed = schema.safeParse(value);
  if (parsed.success) throw new Error("fixture must fail validation");
  return parsed.error;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Story · ProblemDetailsExceptionFilter loggt Client-Fehler", () => {
  it("loggt eine Validierungs-Ablehnung mit Route, Status und Feldpfaden", () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { host, res } = fakeHost("POST", "/api/governance/missions");

    new ProblemDetailsExceptionFilter().catch(zodErrorFor({ parkId: "" }), host);

    expect(res.statusCode).toBe(400);
    expect(warn).toHaveBeenCalledTimes(1);

    const line = String(warn.mock.calls[0]?.[0] ?? "");
    expect(line).toContain("POST");
    expect(line).toContain("/api/governance/missions");
    expect(line).toContain("400");
    // Die Feldpfade sind der eigentliche Diagnosewert.
    expect(line).toContain("parkId");
    expect(line).toContain("priority");
  });

  it("loggt auch nicht-Zod-Client-Fehler (z. B. 409 Conflict)", () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { host, res } = fakeHost("PATCH", "/api/governance/missions/m01");

    new ProblemDetailsExceptionFilter().catch(
      new HttpException("stage conflict", HttpStatus.CONFLICT),
      host,
    );

    expect(res.statusCode).toBe(409);
    expect(String(warn.mock.calls[0]?.[0] ?? "")).toContain("409");
  });

  it("leaves 5xx to the existing error log — no duplicate warn entry", () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const { host, res } = fakeHost("GET", "/api/governance/missions");

    new ProblemDetailsExceptionFilter().catch(new Error("boom"), host);

    expect(res.statusCode).toBe(500);
    expect(error).toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("loggt erfolgreiche Antworten nicht — der Filter sieht sie ohnehin nie", () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { host } = fakeHost("GET", "/api/governance/missions");

    new ProblemDetailsExceptionFilter().catch(
      new HttpException("gone", HttpStatus.NOT_FOUND),
      host,
    );

    // 404 ist ein Client-Fehler und wird geloggt; die Zusicherung hier ist,
    // that it logs EXACTLY once (no duplicate entries per response).
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
