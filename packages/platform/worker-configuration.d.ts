interface Env {
  RELEASES: R2Bucket;
  DISTRIBUTION: R2Bucket;
  DISPATCHER: DispatchNamespace;
  COMPUTE: Fetcher;
  COMPUTE_TEMPLATE_SCRIPT: string;
  COMPUTE_SANDBOX_HOSTNAME: string;
  COMPUTE_MAX_MACHINES: string | number;
  COMPUTE_MAX_IMAGE_DEPLOYMENTS: string | number;
  CREDITS: DurableObjectNamespace<import('./src/index').CreditLedgerDO>;
  DEPLOYMENTS: DurableObjectNamespace<import('./src/index').TenantDeploymentsDO>;
  TENANT_CONTROL: DurableObjectNamespace<import('./src/index').TenantControlDO>;
  /** The install's domains (`@gitspace/protocol-environment/domains`); unset, GitSpace's own. */
  ACCOUNT_DOMAIN?: string;
  SERVICE_DOMAIN?: string;
  /** The zone whose Email Routing hands every message to this Worker (`tenant-mail.ts`); unset, teams have no mail. */
  MAIL_DOMAIN?: string;
  PLATFORM_URL: string;
  PLATFORM_SERVICE_NAME: string;
  PUBLIC_ASSETS_SERVICE: string;
  RELEASE_CHANNEL_SERVICE: string;
  CF_ACCOUNT_ID: string;
  /** The AI Gateway that bills GitSpace credits; unset, `/state` offers no credits. */
  AI_GATEWAY_ID?: string;
  /** Cloudflare API token with "AI Gateway Read", for reconciliation's Logs API reads; unset, reconciliation does nothing. */
  CF_AI_GATEWAY_LOGS_TOKEN?: string;
  /** `apply` makes reconciliation's adjustments; anything else (default `report`) only records them. */
  GATEWAY_RECONCILE_MODE?: string;
  /** Default per-account credit caps in micros; unset or empty, no default cap. */
  CREDIT_CAP_MONTH_MICROS?: string | number;
  CREDIT_CAP_WEEK_MICROS?: string | number;
  CREDIT_CAP_CHAT_DAY_MICROS?: string | number;
  /** The free allowance in micros a month that bootstrap sets on a new tenant; unset or 0, none. */
  CREDIT_DEFAULT_ALLOWANCE_MICROS?: string | number;
  CF_API_TOKEN: string;
  CF_ANALYTICS_TOKEN: string;
  USAGE_REPORT_SCRIPTS: string;
  WATCHDOG_EMAIL: SendEmail;
  WATCHDOG_EMAIL_FROM: string;
  WATCHDOG_EMAIL_TO: string;
  SPEND_DIGEST_TIMEZONE: string;
  SPEND_DIGEST_HOURS: string;
  R2_API_TOKEN: string;
  R2_PARENT_ACCESS_KEY_ID: string;
  PLATFORM_BOOTSTRAP_TOKEN: string;
  ADMIN_PUBLIC_KEY: string;
  DISPATCH_NAMESPACE: string;
  DEFAULT_CPU_MS: string | number;
  DEFAULT_SUBREQUESTS: string | number;
  ADMIN_AUTH_MAX_SKEW_MS: string | number;
  DISPATCH_SETTLEMENT_MICROS: string | number;
  DEPLOY_SETTLEMENT_MICROS: string | number;
  DEPLOY_PROBE_DELAY_MS: string | number;
}
