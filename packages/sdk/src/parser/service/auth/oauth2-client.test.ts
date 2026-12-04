import {
  AuthOAuth2Client_ClientType,
  AuthOAuth2Client_GrantType,
} from "@tailor-platform/tailor-proto/auth_resource_pb";
import { describe, expect, test } from "vitest";
import { oauth2ClientMessage } from "./oauth2-client";
import type { OAuth2Client } from "#/types/auth.generated";

const client: OAuth2Client = {
  description: "Web client",
  grantTypes: ["authorization_code", "refresh_token"],
  redirectURIs: ["https://example.com/callback"],
  accessTokenLifetimeSeconds: undefined,
  refreshTokenLifetimeSeconds: undefined,
  refreshTokenIdleLifetimeSeconds: undefined,
};

describe("oauth2ClientMessage", () => {
  test("sends the grant types and a confidential client by default", () => {
    expect(oauth2ClientMessage("web", client)).toEqual({
      name: "web",
      description: "Web client",
      grantTypes: [
        AuthOAuth2Client_GrantType.AUTHORIZATION_CODE,
        AuthOAuth2Client_GrantType.REFRESH_TOKEN,
      ],
      redirectUris: ["https://example.com/callback"],
      clientType: AuthOAuth2Client_ClientType.CONFIDENTIAL,
    });
  });

  test.each([
    ["confidential", AuthOAuth2Client_ClientType.CONFIDENTIAL],
    ["public", AuthOAuth2Client_ClientType.PUBLIC],
    ["browser", AuthOAuth2Client_ClientType.BROWSER],
  ] as const)("sends a %s client", (clientType, expected) => {
    expect(oauth2ClientMessage("web", { ...client, clientType }).clientType).toBe(expected);
  });
});
