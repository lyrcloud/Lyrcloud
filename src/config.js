// Everything the website needs to know about the AWS account it runs on, in one place.
// scripts/configure-account.mjs rewrites this file from the stack outputs of whichever account
// your AWS credentials point at: run it after deploying the stacks to a new account
// (see docs/new-account.md). Keep it free of browser globals: site/ imports it at build time too.

export const AWS_REGION = 'us-east-1';
// Cognito (stack lyrcloud-cognito): the Hosted UI domain and the website's app client.
export const COGNITO_DOMAIN = 'lyrcloud-login.auth.us-east-1.amazoncognito.com';
export const CLIENT_ID = '7pd4lvr3mk438ejf1k4i8o098e';
// Stack APIs.
export const ACCOUNT_API_BASE = 'https://50h9x6j9z2.execute-api.us-east-1.amazonaws.com'; // lyrcloud-account-api
export const PROJECTS_API_BASE = 'https://projects-api.invalid'; // lyrcloud-projects (not deployed yet)
export const FUNCTIONS_API_BASE = 'https://3pqp2ikf11.execute-api.us-east-1.amazonaws.com'; // lyrcloud-functions
export const CHALLENGE_URL = 'https://d2h5lrq5vx7ndf.cloudfront.net'; // lyrcloud-functions ChallengeUrl output
export const DOMAINS_API_BASE = 'https://3bskzl1wmg.execute-api.us-east-1.amazonaws.com'; // lyrcloud-domains
export const CLOUD_API_BASE = 'https://hylyak31z9.execute-api.us-east-1.amazonaws.com'; // lyrcloud-cloud
export const VPN_API_BASE = 'https://pao6z13ebc.execute-api.us-east-1.amazonaws.com'; // lyrcloud-vpn (not deployed yet)
// Lyrsoft's work API (Lyrsoft repo, infra/aws/lyrsoft-work-api.yml): the website's contact and newsletter forms.
export const LYRSOFT_API = 'https://eru2utewpk.execute-api.us-east-1.amazonaws.com';

export const SITES_DOMAIN = 'lyrcloud.app';
// Lyrcloud's DNS-over-HTTPS resolver for .lyr names (also written into dist/lyr.mobileconfig at build).
export const LYR_RESOLVER = `${DOMAINS_API_BASE}/dns-query`;
