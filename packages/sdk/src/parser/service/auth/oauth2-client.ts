import {
  AuthOAuth2Client_ClientType,
  AuthOAuth2Client_GrantType,
  type AuthOAuth2ClientSchema,
} from "@tailor-platform/tailor-proto/auth_resource_pb";
import { omitUndefined } from "#/utils/omit-undefined";
import type { OAuth2Client } from "#/types/auth.generated";
import type { MessageInitShape } from "@bufbuild/protobuf";

const GRANT_TYPES = {
  authorization_code: AuthOAuth2Client_GrantType.AUTHORIZATION_CODE,
  refresh_token: AuthOAuth2Client_GrantType.REFRESH_TOKEN,
} satisfies Record<OAuth2Client["grantTypes"][number], AuthOAuth2Client_GrantType>;

const CLIENT_TYPES = {
  confidential: AuthOAuth2Client_ClientType.CONFIDENTIAL,
  public: AuthOAuth2Client_ClientType.PUBLIC,
  browser: AuthOAuth2Client_ClientType.BROWSER,
} satisfies Record<NonNullable<OAuth2Client["clientType"]>, AuthOAuth2Client_ClientType>;

/**
 * The OAuth2 client deploy sends for a parsed client definition, whose token lifetimes are
 * already Durations.
 * @param name - OAuth2 client name
 * @param oauth2Client - Parsed OAuth2 client definition
 * @returns The OAuth2 client message
 */
export function oauth2ClientMessage(
  name: string,
  oauth2Client: OAuth2Client,
): MessageInitShape<typeof AuthOAuth2ClientSchema> {
  return omitUndefined({
    name,
    description: oauth2Client.description,
    grantTypes: oauth2Client.grantTypes.map((grantType) => GRANT_TYPES[grantType]),
    redirectUris: oauth2Client.redirectURIs,
    clientType: CLIENT_TYPES[oauth2Client.clientType ?? "confidential"],
    accessTokenLifetime: oauth2Client.accessTokenLifetimeSeconds,
    refreshTokenLifetime: oauth2Client.refreshTokenLifetimeSeconds,
    refreshTokenIdleLifetime: oauth2Client.refreshTokenIdleLifetimeSeconds,
    requireDpop: oauth2Client.requireDpop,
  });
}
