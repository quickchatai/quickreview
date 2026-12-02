/** The App credential file names under the secrets dir — the one declaration
 * the onboarding steps, the config reports and the runtime readers share. The
 * same three `deploy/collect-secrets.sh` writes. */
export const APP_SECRET_FILES = {
  appId: "app_id",
  pem: "app.pem",
  webhookSecret: "webhook_secret",
} as const;
