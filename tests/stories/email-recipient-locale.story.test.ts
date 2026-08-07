import { describe, expect, it } from "vitest";

import { EmailService } from "../../src/core/email/email.service.js";
import type { EmailRecipientLocaleResolver } from "../../src/core/email/email-recipient-locale.token.js";

/**
 * Story · Recipient-locale seam.
 *
 * The email layer ships a locale-fallback planner and locale-suffixed
 * template files, but nothing told it WHICH locale a recipient reads —
 * so every send rendered the project default and the i18n half of the
 * subsystem was dead code.
 *
 * The missing piece is a LOOKUP, and a lookup is necessarily
 * project-specific: core has no opinion on where a user's language is
 * stored. So core provides the seam and the project provides the query.
 *
 * Two properties matter and both are pinned here:
 *   - with no resolver registered the behaviour is unchanged, so the
 *     seam cannot regress an existing consumer;
 *   - a resolver failure never costs a mail.
 */
describe("Story · Recipient-locale seam", () => {
  function makeService(resolver?: EmailRecipientLocaleResolver, defaultLocale?: string) {
    return new EmailService({
      // Driverless: these cases only exercise locale resolution, which
      // happens before any transport is touched.
      ...(resolver ? { recipientLocaleResolver: resolver } : {}),
      ...(defaultLocale ? { defaultLocale } : {}),
    } as ConstructorParameters<typeof EmailService>[0]);
  }

  it("falls back to 'en' when neither resolver nor defaultLocale is configured", async () => {
    const svc = makeService();
    await expect(svc.resolveRecipientLocale("someone@example.test")).resolves.toBe("en");
  });

  it("uses the configured defaultLocale when no resolver is registered", async () => {
    const svc = makeService(undefined, "de");
    await expect(svc.resolveRecipientLocale("someone@example.test")).resolves.toBe("de");
  });

  it("returns the recipient's own locale when the resolver knows them", async () => {
    const svc = makeService({
      defaultLocale: "de",
      resolve: async (to) => (to === "known@example.test" ? "fr" : undefined),
    });
    await expect(svc.resolveRecipientLocale("known@example.test")).resolves.toBe("fr");
  });

  it("falls back for an unknown recipient", async () => {
    const svc = makeService({ defaultLocale: "de", resolve: async () => undefined }, "de");
    await expect(svc.resolveRecipientLocale("stranger@example.test")).resolves.toBe("de");
  });

  it("treats a blank resolver answer as no preference", async () => {
    const svc = makeService({ defaultLocale: "de", resolve: async () => "   " }, "de");
    await expect(svc.resolveRecipientLocale("blank@example.test")).resolves.toBe("de");
  });

  it("never lets a resolver failure cost a mail", async () => {
    // The contract says implementations should swallow their own storage
    // errors — this guards the case where one does not.
    const svc = makeService(
      {
        defaultLocale: "de",
        resolve: async () => {
          throw new Error("profile lookup exploded");
        },
      },
      "de",
    );
    await expect(svc.resolveRecipientLocale("boom@example.test")).resolves.toBe("de");
  });

  it("trims a padded locale rather than passing it through", async () => {
    const svc = makeService({ defaultLocale: "en", resolve: async () => " fr " });
    await expect(svc.resolveRecipientLocale("padded@example.test")).resolves.toBe("fr");
  });
});
