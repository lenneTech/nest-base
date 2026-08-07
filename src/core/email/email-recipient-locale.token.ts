/**
 * The email layer already ships a locale-fallback planner
 * (`locale-fallback.ts`) and locale-suffixed template files, but nothing ever
 * told it WHICH locale a given recipient wants. Every send therefore rendered
 * the project default, which left the whole i18n half of the subsystem as
 * dead code.
 *
 * The missing piece is not logic, it is a lookup — and the lookup is
 * necessarily project-specific: nest-base has no opinion on where a project
 * stores a user's language (a profile table, an org setting, a CRM). So core
 * provides the SEAM and the project provides the query.
 *
 * A project registers a resolver under {@link EMAIL_RECIPIENT_LOCALE} from a
 * `@Global()` module; `EmailModule` picks it up via an optional inject and
 * hands it to `EmailService`. With no resolver registered the behaviour is
 * byte-for-byte the pre-existing one.
 */

/**
 * Maps a recipient address to that recipient's preferred locale, and names
 * the project's own default language.
 *
 * `defaultLocale` is part of the seam rather than an env var because it is
 * load-bearing twice over: it is the last link of the fallback chain AND the
 * language the locale-less template files (`<name>.tsx`) are written in. Those
 * two must not be able to drift apart — a deployment that forgot an env var
 * would otherwise mail German users the English variant.
 *
 * `resolve()` contract:
 *   - returns `undefined` when the recipient is unknown or has no
 *     preference — the caller then falls back to {@link defaultLocale};
 *   - MUST NOT throw into the send path. `EmailService` guards anyway
 *     (a locale lookup may never cost a mail), but implementations should
 *     swallow their own storage errors and return `undefined`.
 */
export interface EmailRecipientLocaleResolver {
  /** Language of the locale-less `<name>.tsx` templates; last-resort fallback. */
  readonly defaultLocale: string;
  resolve(recipient: string): Promise<string | undefined>;
}

/** DI token for the optional {@link EmailRecipientLocaleResolver}. */
export const EMAIL_RECIPIENT_LOCALE = Symbol.for("lt:EmailRecipientLocaleResolver");
