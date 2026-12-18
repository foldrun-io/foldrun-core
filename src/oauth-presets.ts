// Public OAuth app defaults. Client credentials always come from the app
// registered with the provider. Presets with discovery still have URLs for
// callers that deliberately configure the app by hand.
export interface OAuthPreset {
  label: string;
  docs_url: string;
  authorize_url: string;
  token_url: string;
  refresh_url?: string;
  issuer?: string;
  authorize_extra?: Record<string, string>;
  scopes_example: string;
  token_auth?: "client_secret_basic";
  token_format?: "json";
  pkce?: false;
  /** Retained for older CLI and platform consumers. */
  hint?: string;
}

export const OAUTH_PRESETS: Record<string, OAuthPreset> = {
  google: {
    label: "Google",
    docs_url: "https://developers.google.com/identity/protocols/oauth2/web-server",
    issuer: "https://accounts.google.com",
    authorize_url: "https://accounts.google.com/o/oauth2/v2/auth",
    token_url: "https://oauth2.googleapis.com/token",
    authorize_extra: { access_type: "offline", prompt: "consent" },
    scopes_example: "https://www.googleapis.com/auth/drive.metadata.readonly",
    hint: "Scopes are full URLs. Offline access is requested for you, so a refresh token comes back.",
  },
  microsoft: {
    label: "Microsoft / Entra",
    docs_url: "https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow",
    // The common metadata has a templated issuer. The strict discovery
    // check only accepts a concrete issuer, so use the common endpoints.
    authorize_url: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    token_url: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    scopes_example: "offline_access https://graph.microsoft.com/User.Read",
    hint: "Include offline_access in the scopes or no refresh token is issued.",
  },
  slack: {
    label: "Slack",
    docs_url: "https://docs.slack.dev/authentication/installing-with-oauth/",
    authorize_url: "https://slack.com/oauth/v2/authorize",
    token_url: "https://slack.com/api/oauth.v2.access",
    scopes_example: "channels:read",
  },
  github: {
    label: "GitHub",
    docs_url: "https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps",
    authorize_url: "https://github.com/login/oauth/authorize",
    token_url: "https://github.com/login/oauth/access_token",
    scopes_example: "read:user",
    hint: "GitHub OAuth Apps issue long-lived tokens and no refresh token.",
  },
  gitlab: {
    label: "GitLab",
    docs_url: "https://docs.gitlab.com/api/oauth2/",
    issuer: "https://gitlab.com",
    authorize_url: "https://gitlab.com/oauth/authorize",
    token_url: "https://gitlab.com/oauth/token",
    scopes_example: "read_api",
  },
  notion: {
    label: "Notion",
    docs_url: "https://developers.notion.com/guides/authorization/overview",
    authorize_url: "https://api.notion.com/v1/oauth/authorize",
    token_url: "https://api.notion.com/v1/oauth/token",
    authorize_extra: { owner: "user" },
    scopes_example: "", // Capabilities are set on the app.
    token_auth: "client_secret_basic",
    token_format: "json",
    pkce: false,
  },
  atlassian: {
    label: "Atlassian",
    docs_url: "https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/",
    authorize_url: "https://auth.atlassian.com/authorize",
    token_url: "https://auth.atlassian.com/oauth/token",
    authorize_extra: { audience: "api.atlassian.com", prompt: "consent" },
    scopes_example: "read:jira-user offline_access",
    token_format: "json",
    pkce: false,
  },
  salesforce: {
    label: "Salesforce",
    docs_url: "https://help.salesforce.com/s/articleView?id=xcloud.remoteaccess_oauth_web_server_flow.htm&type=5",
    issuer: "https://login.salesforce.com",
    authorize_url: "https://login.salesforce.com/services/oauth2/authorize",
    token_url: "https://login.salesforce.com/services/oauth2/token",
    scopes_example: "api refresh_token",
  },
  hubspot: {
    label: "HubSpot",
    docs_url: "https://developers.hubspot.com/docs/apps/legacy-apps/authentication/oauth-quickstart-guide",
    authorize_url: "https://app.hubspot.com/oauth/authorize",
    token_url: "https://api.hubapi.com/oauth/2026-03/token",
    scopes_example: "oauth crm.objects.contacts.read",
  },
  zoom: {
    label: "Zoom",
    docs_url: "https://developers.zoom.us/docs/integrations/oauth/",
    authorize_url: "https://zoom.us/oauth/authorize",
    token_url: "https://zoom.us/oauth/token",
    scopes_example: "user:read:user",
    token_auth: "client_secret_basic",
  },
  dropbox: {
    label: "Dropbox",
    docs_url: "https://developers.dropbox.com/oauth-guide",
    authorize_url: "https://www.dropbox.com/oauth2/authorize",
    token_url: "https://api.dropboxapi.com/oauth2/token",
    authorize_extra: { token_access_type: "offline" },
    scopes_example: "files.metadata.read",
  },
  box: {
    label: "Box",
    docs_url: "https://developer.box.com/guides/authentication/oauth2/",
    authorize_url: "https://account.box.com/api/oauth2/authorize",
    token_url: "https://api.box.com/oauth2/token",
    scopes_example: "root_readonly",
  },
  linear: {
    label: "Linear",
    docs_url: "https://linear.app/developers/oauth-2-0-authentication",
    authorize_url: "https://linear.app/oauth/authorize",
    token_url: "https://api.linear.app/oauth/token",
    scopes_example: "read",
  },
  asana: {
    label: "Asana",
    docs_url: "https://developers.asana.com/docs/oauth",
    authorize_url: "https://app.asana.com/-/oauth_authorize",
    token_url: "https://app.asana.com/-/oauth_token",
    scopes_example: "tasks:read",
  },
  figma: {
    label: "Figma",
    docs_url: "https://developers.figma.com/docs/rest-api/oauth-apps/",
    authorize_url: "https://www.figma.com/oauth",
    token_url: "https://api.figma.com/v1/oauth/token",
    refresh_url: "https://api.figma.com/v1/oauth/refresh",
    scopes_example: "file_content:read",
    token_auth: "client_secret_basic",
  },
  linkedin: {
    label: "LinkedIn",
    docs_url: "https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow",
    authorize_url: "https://www.linkedin.com/oauth/v2/authorization",
    token_url: "https://www.linkedin.com/oauth/v2/accessToken",
    scopes_example: "openid profile r_organization_admin r_organization_social w_organization_social",
    hint: "Company page scopes require approval and an administrator of the page.",
  },
};

export const OAUTH_PRESET_NAMES = Object.keys(OAUTH_PRESETS);
export const OAUTH_PROVIDER_PRESETS = Object.entries(OAUTH_PRESETS).map(([id, { hint: _hint, ...preset }]) => ({ id, ...preset }));
