// Points the website (src/config.js) and the CLI (cli/lib/config.mjs) at the AWS account your
// credentials use, from its CloudFormation stack outputs. Run it after deploying the stacks to a new
// account (docs/new-account.md), then rebuild and redeploy the site and publish a new CLI version.
//
//   node scripts/configure-account.mjs           show what would change
//   node scripts/configure-account.mjs --write   change the files
//
// A stack that doesn't exist (yet) leaves its value as it is. LYRSOFT_API comes from the Lyrsoft
// account: set LYRSOFT_API=https://... to change it.
import { readFileSync, writeFileSync } from 'node:fs';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';

const region = process.env.AWS_REGION || 'us-east-1';
const write = process.argv.includes('--write');
const cfn = new CloudFormationClient({ region });

async function stack(name) {
  try {
    const [found] = (await cfn.send(new DescribeStacksCommand({ StackName: name }))).Stacks;
    const pick = (list, key, value) => Object.fromEntries((list || []).map((item) => [item[key], item[value]]));
    return { outputs: pick(found.Outputs, 'OutputKey', 'OutputValue'), params: pick(found.Parameters, 'ParameterKey', 'ParameterValue') };
  } catch (error) {
    if (/does not exist/.test(error.message)) return { outputs: {}, params: {} };
    throw error;
  }
}

const [cognito, account, functions, domains, cloud, projects, vpn] = await Promise.all(
  ['lyrcloud-cognito', 'lyrcloud-account-api', 'lyrcloud-functions', 'lyrcloud-domains', 'lyrcloud-cloud', 'lyrcloud-projects', 'lyrcloud-vpn'].map(stack),
);
const trim = (url) => url?.replace(/\/$/, '');

// The APIs authorize the app client they were deployed with, so that one wins over the Cognito stack's.
const values = {
  AWS_REGION: region,
  COGNITO_DOMAIN: cognito.outputs.HostedUiDomain,
  CLIENT_ID: account.params.UserPoolClientId || cognito.outputs.UserPoolClientId,
  ACCOUNT_API_BASE: trim(account.outputs.AccountApiBaseUrl),
  PROJECTS_API_BASE: trim(projects.outputs.ProjectsApiBaseUrl),
  FUNCTIONS_API_BASE: trim(functions.outputs.FunctionsApiBaseUrl),
  DOMAINS_API_BASE: trim(domains.outputs.DomainsApiBaseUrl),
  CLOUD_API_BASE: trim(cloud.outputs.CloudApiBaseUrl),
  VPN_API_BASE: trim(vpn.outputs.VpnApiBaseUrl),
  LYRSOFT_API: trim(process.env.LYRSOFT_API),
  SITES_DOMAIN: projects.params.SitesDomain,
};

// Replaces `export const NAME = '...'` values in a file; returns the lines that change.
function update(file, names) {
  let text = readFileSync(file, 'utf8');
  const changes = [];
  for (const [name, configName] of Object.entries(names)) {
    const value = values[configName];
    if (!value) continue;
    const pattern = new RegExp(`(export const ${name} = ')([^']*)(')`);
    const match = text.match(pattern);
    if (!match) throw new Error(`${file}: no ${name} constant`);
    if (match[2] === value) continue;
    changes.push(`  ${name}: ${match[2]} -> ${value}`);
    text = text.replace(pattern, `$1${value}$3`);
  }
  if (write && changes.length) writeFileSync(file, text);
  return changes;
}

const files = {
  'src/config.js': Object.fromEntries(Object.keys(values).map((name) => [name, name])),
  'cli/lib/config.mjs': { DEFAULT_API: 'FUNCTIONS_API_BASE', COGNITO_DOMAIN: 'COGNITO_DOMAIN', COGNITO_REGION: 'AWS_REGION', CLIENT_ID: 'CLIENT_ID' },
};

let changed = 0;
for (const [file, names] of Object.entries(files)) {
  const changes = update(file, names);
  changed += changes.length;
  console.log(changes.length ? `${file}:\n${changes.join('\n')}` : `${file}: up to date`);
}
const missing = Object.entries(values).filter(([, value]) => !value).map(([name]) => name);
if (missing.length) console.log(`Not found in this account (left as they are): ${missing.join(', ')}`);
if (changed && !write) console.log('\nRun again with --write to change the files.');
if (changed && write) {
  console.log('\nNext: npm run check, scripts/deploy-live.sh, and publish a new CLI version (cli/) so `lyrcloud` uses the new account.');
}
