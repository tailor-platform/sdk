/**
 * The `allowedEmailDomains` entry that permits every email domain. It has to be
 * the only entry in the list.
 */
export const ALL_EMAIL_DOMAINS = "*";

/** Platform rules that deploy reports itself, with a warning for an unchanged IdP, so loading a config leaves them alone. */
export const DEPLOY_REPORTED_RULE_IDS: ReadonlySet<string> = new Set([
  "allowed_email_domains_required",
]);

type EmailDomainPolicy = {
  useNonEmailIdentifier?: boolean | undefined;
  allowedEmailDomains?: readonly string[] | undefined;
};

/**
 * Whether a policy leaves the accepted email domains implicit.
 *
 * The platform rejects creating or updating a namespace whose
 * `allowedEmailDomains` is empty or omitted, so deploy warns about such
 * policies and refuses to create or update a namespace with one. Namespaces with
 * `useNonEmailIdentifier` never reach domain validation and cannot set the
 * field at all, so they are not affected.
 * @param policy - The IdP user auth policy
 * @returns Whether the policy leaves the accepted email domains implicit
 */
export function hasImplicitAllEmailDomains(policy: EmailDomainPolicy | undefined): boolean {
  if (policy?.useNonEmailIdentifier === true) {
    return false;
  }
  return !policy?.allowedEmailDomains || policy.allowedEmailDomains.length === 0;
}
