// Moves Cognito users to the new account's pools and writes the old-sub -> new-sub map the table copy needs.
//
//   node scripts/migrate/users.mjs --from old --to new [--pools lyrcloud-users,lyrtrip-users] [--write]
//
// Pools are matched by name. For each confirmed user the new pool gets a user with the same email and
// attributes, a random password nobody knows, and the same group memberships. Google and GitHub users get
// their identity linked (AdminLinkProviderForUser), so they sign in exactly as before. Password users have
// to use "Forgot password" once: passwords can't leave Cognito.
// Unconfirmed sign-ups are left behind (add --include-unconfirmed to bring them).
// Running it again is safe: users already in the new pool (same email) are reused.
// Output: migrate-out/user-map.json  { "<pool name>": { "<old sub>": "<new sub>" } }
import { randomBytes } from 'node:crypto';
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminLinkProviderForUserCommand,
  AdminListGroupsForUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  CreateGroupCommand,
  DescribeUserPoolCommand,
  ListGroupsCommand,
  ListIdentityProvidersCommand,
  ListUserPoolsCommand,
  ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { OUT_DIR, accounts, all, parseArgs, readJson, retry, writeJson } from './lib.mjs';

const USAGE = 'node scripts/migrate/users.mjs --from <profile> --to <profile> [--pools a,b] [--include-unconfirmed] [--write]';
const args = parseArgs();
const ctx = await accounts(args, USAGE);
const oldIdp = ctx.client(CognitoIdentityProviderClient, 'from');
const newIdp = ctx.client(CognitoIdentityProviderClient, 'to');
const MAP_FILE = `${OUT_DIR}/user-map.json`;
const map = readJson(MAP_FILE, {});

// Attributes Cognito sets itself, or that can't be written.
const SKIP_ATTRIBUTES = new Set(['sub', 'identities', 'cognito:user_status', 'cognito:mfa_enabled']);

const pools = async (idp) => all((t) => idp.send(new ListUserPoolsCommand({ MaxResults: 60, ...t })), (p) => p.UserPools, 'NextToken');
const [oldPools, newPools] = await Promise.all([pools(oldIdp), pools(newIdp)]);
const wanted = args.pools ? String(args.pools).split(',') : oldPools.map((p) => p.Name);
const strongPassword = () => `${randomBytes(24).toString('base64url')}aA1!`;

let failures = 0;
for (const name of wanted) {
  const oldPool = oldPools.find((p) => p.Name === name);
  const newPool = newPools.find((p) => p.Name === name);
  if (!oldPool) { console.log(`${name}: not in the old account, skipped`); continue; }
  if (!newPool) { console.log(`${name}: no pool of that name in the new account yet: deploy it first. Skipped.`); failures++; continue; }

  const newSchema = (await newIdp.send(new DescribeUserPoolCommand({ UserPoolId: newPool.Id }))).UserPool;
  // Attributes the new pool knows (immutable ones can still be set when the user is created).
  const writable = new Set(newSchema.SchemaAttributes.map((a) => a.Name));
  const newProviders = new Set((await newIdp.send(new ListIdentityProvidersCommand({ UserPoolId: newPool.Id, MaxResults: 60 }))).Providers.map((p) => p.ProviderName));

  const users = await all((t) => oldIdp.send(new ListUsersCommand({ UserPoolId: oldPool.Id, ...t })), (p) => p.Users, 'PaginationToken');
  const existing = await all((t) => newIdp.send(new ListUsersCommand({ UserPoolId: newPool.Id, ...t })), (p) => p.Users, 'PaginationToken');
  const attrs = (user) => Object.fromEntries((user.Attributes || []).map((a) => [a.Name, a.Value]));
  // Users made by an earlier run (native, possibly with linked sign-ins already).
  const newByEmail = new Map(existing.filter((u) => u.UserStatus !== 'EXTERNAL_PROVIDER').map((u) => [attrs(u).email?.toLowerCase(), u]));

  // Groups first, so memberships can be added.
  const oldGroups = await all((t) => oldIdp.send(new ListGroupsCommand({ UserPoolId: oldPool.Id, ...t })), (p) => p.Groups, 'NextToken');
  const newGroups = new Set((await all((t) => newIdp.send(new ListGroupsCommand({ UserPoolId: newPool.Id, ...t })), (p) => p.Groups, 'NextToken')).map((g) => g.GroupName));
  // Cognito makes a group per identity provider (<pool id>_<provider>); those aren't ours to copy.
  for (const group of oldGroups.filter((g) => !g.GroupName.startsWith(`${oldPool.Id}_`) && !newGroups.has(g.GroupName))) {
    console.log(`${name}: + group ${group.GroupName}`);
    if (ctx.write) await newIdp.send(new CreateGroupCommand({ UserPoolId: newPool.Id, GroupName: group.GroupName, Description: group.Description, Precedence: group.Precedence }));
  }

  // A Google user and an email user with the same address become one user in the new pool, so group
  // federated users under their email.
  const byEmail = new Map();
  let skipped = 0;
  for (const user of users) {
    const a = attrs(user);
    if (user.UserStatus === 'UNCONFIRMED' && args['include-unconfirmed'] !== true) { skipped++; continue; }
    const email = a.email?.toLowerCase();
    if (!email) { console.log(`${name}: ${user.Username} has no email, skipped`); failures++; continue; }
    if (!byEmail.has(email)) byEmail.set(email, []);
    byEmail.get(email).push(user);
  }

  const poolMap = map[name] || {};
  let created = 0;
  let linked = 0;
  for (const [email, group] of byEmail) {
    // The native (email/password) user's attributes win; otherwise the oldest federated one's.
    group.sort((x, y) => (x.UserStatus === 'EXTERNAL_PROVIDER') - (y.UserStatus === 'EXTERNAL_PROVIDER') || new Date(x.UserCreateDate) - new Date(y.UserCreateDate));
    const main = attrs(group[0]);
    let target = newByEmail.get(email);
    try {
      if (!target) {
        const attributes = Object.entries(main)
          .filter(([key]) => !SKIP_ATTRIBUTES.has(key) && key !== 'email_verified' && writable.has(key))
          .map(([Name, Value]) => ({ Name, Value }));
        // Verified by Google/GitHub or by the old pool; "Forgot password" only works for verified emails.
        attributes.push({ Name: 'email_verified', Value: 'true' });
        console.log(`${name}: + ${email} (${group.map((u) => u.UserStatus === 'EXTERNAL_PROVIDER' ? JSON.parse(attrs(u).identities)[0].providerName : 'password').join(' + ')})`);
        if (ctx.write) {
          target = (await retry(() => newIdp.send(new AdminCreateUserCommand({
            UserPoolId: newPool.Id, Username: email, UserAttributes: attributes, MessageAction: 'SUPPRESS',
          })))).User;
          // A random permanent password makes the user CONFIRMED; they set their own with "Forgot password".
          await retry(() => newIdp.send(new AdminSetUserPasswordCommand({ UserPoolId: newPool.Id, Username: target.Username, Password: strongPassword(), Permanent: true })));
        }
        created++;
      }
      const newSub = target ? attrs(target).sub : `(new sub for ${email})`;

      for (const user of group) {
        poolMap[attrs(user).sub] = newSub;
        if (user.UserStatus === 'EXTERNAL_PROVIDER') {
          for (const identity of JSON.parse(attrs(user).identities || '[]')) {
            if (!newProviders.has(identity.providerName)) {
              console.log(`${name}: ! ${email}: the new pool has no ${identity.providerName} provider, so that sign-in isn't linked`);
              failures++;
              continue;
            }
            console.log(`${name}:   link ${email} <- ${identity.providerName}`);
            if (ctx.write) {
              try {
                await retry(() => newIdp.send(new AdminLinkProviderForUserCommand({
                  UserPoolId: newPool.Id,
                  DestinationUser: { ProviderName: 'Cognito', ProviderAttributeValue: target.Username },
                  SourceUser: { ProviderName: identity.providerName, ProviderAttributeName: 'Cognito_Subject', ProviderAttributeValue: identity.userId },
                })));
              } catch (error) {
                if (!/already linked|already exists/i.test(error.message)) throw error;
              }
            }
            linked++;
          }
        }
        // Group memberships.
        const groups = (await oldIdp.send(new AdminListGroupsForUserCommand({ UserPoolId: oldPool.Id, Username: user.Username }))).Groups || [];
        for (const g of groups.filter((g) => !g.GroupName.startsWith(`${oldPool.Id}_`))) {
          console.log(`${name}:   group ${email} -> ${g.GroupName}`);
          if (ctx.write) await newIdp.send(new AdminAddUserToGroupCommand({ UserPoolId: newPool.Id, Username: target.Username, GroupName: g.GroupName }));
        }
      }
    } catch (error) {
      console.log(`${name}: ! ${email}: ${error.name}: ${error.message}`);
      failures++;
    }
  }
  map[name] = poolMap;
  console.log(`${name}: ${created} to create, ${linked} sign-ins to link, ${byEmail.size} people, ${skipped} unconfirmed left behind.\n`);
}

if (ctx.write) {
  writeJson(MAP_FILE, map);
  console.log(`Wrote ${MAP_FILE}. Next: node scripts/migrate/tables.mjs`);
}
if (failures) {
  console.log(`${failures} problem(s) above.`);
  process.exitCode = 1;
}
