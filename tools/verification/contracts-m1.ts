// Live OpenAPI validation of every customer, linking and operator operation on the M1 stack,
// using real Kratos sessions and captured mail. Run it through `make m1-contracts`.
import { SQL } from 'bun';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { ajv, contract } from './openapi.ts';

function required(name: string): string {
  const value = process.env[name];
  assert.ok(value, `${name} is required; run make m1-contracts`);
  return value;
}
const api = required('CF_CONTRACT_BASE_URL');
const kratos = required('CF_CONTRACT_KRATOS_URL');
const mailpit = required('CF_CONTRACT_MAILPIT_URL');
const browserOrigin = required('CF_CONTRACT_BROWSER_ORIGIN');
const operatorToken = required('CF_DEV_OPERATOR_TOKEN');
const sourceTokens = JSON.parse(required('CF_DEV_TOKENS'));
const issuerToken = JSON.parse(required('CF_DEV_LINKING_ISSUERS')).importer;
const database = new SQL(required('CF_CONTRACT_DATABASE_URL'));

type Headers = Record<string, string>;
type Options = {headers?: Headers; body?: unknown; raw?: string};

const inScope = (path: string) => /^\/v1\/(customer|linking|operator)\//.test(path) || path === '/v1/source-consent-decisions' || path.startsWith('/v1/source-consent-verifications');
const operations = new Map<string, {route: RegExp; path: string; operations: Record<string, any>}>();
for (const [path, item] of Object.entries<any>(contract.paths)) {
  if (!inScope(path)) continue;
  const route = new RegExp('^' + path.replace(/\{[^}]+\}/g, '[^/]+') + '$');
  operations.set(path, {route, path, operations: item});
  for (const method of ['get', 'put', 'post', 'delete', 'patch']) {
    const responses = item[method]?.responses;
    if (!responses) continue;
    assert.ok(!responses.default, `${method} ${path}: list each status explicitly instead of a default`);
    for (const status of Object.keys(responses)) assert.match(status, /^[1-5][0-9]{2}$/, `${method} ${path}: ${status}`);
  }
}

const exercised = new Map<string, Set<number>>();

function operationFor(method: string, url: string) {
  const path = url.split('?')[0];
  for (const entry of operations.values()) {
    const operation = entry.operations[method.toLowerCase()];
    if (operation && entry.route.test(path)) return operation;
  }
  throw new Error(`${method} ${path}: no documented operation`);
}

// When each request was sent, to leave the development API's request window as it was found.
const requestTimes: number[] = [];

// Sends one request and holds the response to the documented status, media type, schema and cache policy.
async function call(method: string, url: string, expected: number, options: Options = {}) {
  const operation = operationFor(method, url);
  const label = `${method} ${operation.operationId} → ${expected}`;
  const headers: Headers = {...options.headers};
  let body: string | undefined = options.raw;
  if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['Content-Type'] ??= 'application/json';
  }
  requestTimes.push(Date.now());
  let response = await fetch(api + url, {method, headers, body, redirect: 'error'});
  // The development API limits all requests to 600 a minute; this run makes more. An unexpected 429 waits
  // out the window it names and repeats the request, which the limiter refused before handling it.
  while (response.status === 429 && expected !== 429) {
    await response.arrayBuffer();
    await new Promise(resolve => setTimeout(resolve, Math.max(1, Number(response.headers.get('retry-after') ?? '60')) * 1000));
    // The wait matches the API's 60-second idle timeout, so a pooled connection may be closing just as it
    // is reused (ECONNRESET). The repeat always opens a fresh connection.
    response = await fetch(api + url, {method, headers, body, redirect: 'error', keepalive: false});
  }
  assert.equal(response.status, expected, `${label}: got ${response.status}`);
  const documented = operation.responses[String(response.status)];
  assert.ok(documented, `${label}: status is not documented`);
  assert.equal(response.headers.get('cache-control'), 'no-store', `${label}: cache policy`);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff', `${label}: nosniff`);
  for (const name of Object.keys(documented.headers ?? {})) assert.ok(response.headers.get(name), `${label}: missing ${name}`);
  let parsed: any;
  if (documented.content) {
    const [media] = Object.keys(documented.content);
    assert.equal(response.headers.get('content-type')?.split(';')[0], media, `${label}: media type`);
    parsed = await response.json();
    const validate = ajv.compile(documented.content[media].schema);
    assert.ok(validate(parsed), `${label}: ${ajv.errorsText(validate.errors)}`);
  } else {
    assert.equal(await response.text(), '', `${label}: expected an empty body`);
  }
  const seen = exercised.get(operation.operationId) ?? new Set<number>();
  exercised.set(operation.operationId, seen.add(expected));
  console.log(`PASS: ${label}`);
  return parsed;
}

// Identity-provider and test-data traffic is outside the contract, so it is not validated here.
async function plain(base: string, method: string, url: string, expected: number, options: Options = {}) {
  const headers: Headers = {Accept: 'application/json', ...options.headers};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const send = (keepalive = true) => fetch(base + url, {method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body), redirect: 'manual', keepalive});
  let response = await send();
  // The API's rate limit refuses a request before handling it, so waiting out the window and repeating it
  // is safe, as in call().
  while (base === api && response.status === 429 && expected !== 429) {
    // The refused response is read first, so its connection is not reused half-read.
    await response.arrayBuffer();
    await new Promise(resolve => setTimeout(resolve, Math.max(1, Number(response.headers.get('retry-after') ?? '60')) * 1000));
    // A fresh connection, as in call(): the idle one may be closing after the API's 60-second idle timeout.
    response = await send(false);
  }
  assert.equal(response.status, expected, `${method} ${url.split('?')[0]}: got ${response.status}`);
  return response;
}
const plainJSON = async (base: string, method: string, url: string, expected: number, options: Options = {}) =>
  (await plain(base, method, url, expected, options)).json() as Promise<any>;

async function verificationCode(email: string, flow: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const inbox = await plainJSON(mailpit, 'GET', '/api/v1/messages?limit=50', 200);
    for (const message of inbox.messages ?? []) {
      if (!message.To.some((to: any) => to.Address === email)) continue;
      const detail = await plainJSON(mailpit, 'GET', `/api/v1/message/${encodeURIComponent(message.ID)}`, 200);
      for (const link of detail.Text.match(/https?:\/\/\S+/g) ?? []) {
        const url = new URL(link);
        if (url.pathname === '/self-service/verification' && url.searchParams.get('flow') === flow && url.searchParams.get('code')) {
          return url.searchParams.get('code')!;
        }
      }
    }
    await Bun.sleep(500);
  }
  throw new Error('Timed out waiting for the synthetic verification mail');
}

const nativeFlow = async (kind: string) => (await plainJSON(kratos, 'GET', `/self-service/${kind}/api`, 200)).id as string;

// Registers and verifies a synthetic account through real Kratos, returning its credentials and native token.
async function verifiedCustomer() {
  const email = `contract-${crypto.randomUUID()}@example.test`;
  const password = crypto.randomUUID() + crypto.randomUUID();
  const registration = await plainJSON(kratos, 'POST', `/self-service/registration?flow=${await nativeFlow('registration')}`, 200,
    {body: {method: 'password', password, traits: {email}}});
  const login = {method: 'password', identifier: email, password};
  const blocked = await plainJSON(kratos, 'POST', `/self-service/login?flow=${await nativeFlow('login')}`, 403, {body: login});
  const flow = blocked.error.details.continue_with.find((step: any) => step.action === 'show_verification_ui').flow.id;
  await plainJSON(kratos, 'POST', `/self-service/verification?flow=${flow}`, 200, {body: {method: 'code', code: await verificationCode(email, flow)}});
  const authenticated = await plainJSON(kratos, 'POST', `/self-service/login?flow=${await nativeFlow('login')}`, 200, {body: login});
  return {email, password, subject: registration.identity.id as string, native: {'X-Session-Token': authenticated.session_token as string}};
}

function cookiePairs(response: Response) {
  return response.headers.getSetCookie().map(cookie => cookie.split(';')[0]);
}

// Logs in through the real Kratos browser flow and returns the session cookie the API must accept.
async function browserCookie(email: string, password: string) {
  const start = await plain(kratos, 'GET', '/self-service/login/browser', 200);
  const flow: any = await start.json();
  const csrf = flow.ui.nodes.find((node: any) => node.attributes.name === 'csrf_token').attributes.value;
  const submitted = await plain(kratos, 'POST', `/self-service/login?flow=${flow.id}`, 200, {
    headers: {Cookie: cookiePairs(start).join('; ')},
    body: {method: 'password', identifier: email, password, csrf_token: csrf},
  });
  const name = `cf_customer_${new URL(browserOrigin).port}`;
  const pair = cookiePairs(submitted).find(cookie => cookie.startsWith(name + '='));
  assert.ok(pair, 'Kratos did not issue the configured browser session cookie');
  return pair;
}

const uuid = () => crypto.randomUUID();
const hex = () => uuid().replaceAll('-', '');
const bearer = (token: string): Headers => ({Authorization: `Bearer ${token}`});
const invalidSession = {'X-Session-Token': 'ory_st_' + hex() + hex()};
const operator = bearer(operatorToken);
const issuer = bearer(issuerToken);
const importer = bearer(sourceTokens.importer);

const customer = await verifiedCustomer();
const other = await verifiedCustomer();
const cookie = await browserCookie(customer.email, customer.password);
const sameOrigin: Headers = {Cookie: cookie, Origin: browserOrigin, 'Sec-Fetch-Site': 'same-origin'};
const profilePath = '/v1/customer/profile';
const associationsPath = '/v1/customer/associations';
const grantsPath = '/v1/linking/grants';

await call('GET', profilePath, 401);
await call('GET', profilePath, 401, {headers: invalidSession});
await call('GET', profilePath, 401, {headers: importer});
await call('GET', profilePath, 401, {headers: {...customer.native, Cookie: cookie}});
await call('GET', profilePath, 401, {headers: {Cookie: `cf_customer_1=${hex()}`}});
await call('GET', profilePath, 404, {headers: customer.native});
await call('GET', `${profilePath}?id=${uuid()}`, 400, {headers: customer.native});
await call('PUT', profilePath, 401);
await call('PUT', profilePath, 403, {headers: {Cookie: cookie, Origin: 'https://attacker.example'}});
await call('PUT', profilePath, 403, {headers: {...sameOrigin, 'Sec-Fetch-Site': 'cross-site'}});
await call('PUT', profilePath, 415, {headers: {...sameOrigin, 'Content-Type': 'text/plain'}, raw: 'synthetic'});
await call('PUT', profilePath, 400, {headers: customer.native, body: {id: uuid()}});
const anchor = await call('PUT', profilePath, 200, {headers: sameOrigin});
assert.deepEqual(await call('GET', profilePath, 200, {headers: customer.native}), anchor);
assert.deepEqual(await call('GET', profilePath, 200, {headers: {Cookie: cookie}}), anchor);
const otherAnchor = await call('PUT', profilePath, 200, {headers: other.native});

// The unified view discloses only governed attributes, so this run defines and grants its own.
const viewAttribute = `contract_view_${hex().slice(0, 12)}`;
await call('POST', `/v1/operator/attributes/${viewAttribute}`, 201, {headers: operator, body: {type: 'string'}});
await call('POST', `/v1/operator/attributes/${viewAttribute}/access`, 201, {headers: operator, body: {readers: ['operator'], sources: ['importer']}});

async function sourceRecord(namespace: string) {
  const record = `contract-${hex()}`;
  const created = await plainJSON(api, 'POST', '/v1/profiles', 201, {
    headers: {...importer, 'Idempotency-Key': uuid()},
    body: {set: {display_name: 'Synthetic contract record', [viewAttribute]: 'synthetic'}, identifiers: [{namespace, value: record}]},
  });
  return {id: created.id as string, record};
}
const claim = (namespace: string, record: string, subject = customer.subject) =>
  ({namespace, record, customer_subject: subject, proof_method: 'synthetic_challenge', proof_reference: uuid()});

const linked = await sourceRecord('salesforce');
const issued = claim('salesforce', linked.record);
await call('POST', grantsPath, 401, {headers: importer, body: issued});
await call('POST', grantsPath, 401, {headers: customer.native, body: issued});
await call('POST', grantsPath, 415, {headers: {...issuer, 'Content-Type': 'text/plain'}, raw: 'synthetic'});
await call('POST', grantsPath, 400, {headers: issuer, body: {...issued, unknown: true}});
await call('POST', grantsPath, 422, {headers: issuer, body: {...issued, proof_method: 'email_match'}});
const grant = await call('POST', grantsPath, 201, {headers: issuer, body: issued});
await call('POST', grantsPath, 409, {headers: issuer, body: issued});

await call('GET', associationsPath, 401);
await call('GET', `${associationsPath}?limit=0`, 400, {headers: customer.native});
await call('GET', associationsPath, 200, {headers: customer.native});
await call('POST', associationsPath, 401, {body: {grant: grant.grant}});
await call('POST', associationsPath, 403, {headers: {Cookie: cookie, Origin: 'https://attacker.example'}, body: {grant: grant.grant}});
await call('POST', associationsPath, 415, {headers: {...customer.native, 'Content-Type': 'text/plain'}, raw: 'synthetic'});
await call('POST', associationsPath, 400, {headers: customer.native, body: {grant: grant.grant, unknown: true}});
await call('POST', associationsPath, 409, {headers: other.native, body: {grant: grant.grant}});
const association = await call('POST', associationsPath, 201, {headers: sameOrigin, body: {grant: grant.grant}});
const associationPath = `${associationsPath}/${association.id}`;
await call('POST', associationsPath, 409, {headers: customer.native, body: {grant: grant.grant}});
await call('GET', associationPath, 401);
await call('GET', associationPath, 404, {headers: other.native});
await call('GET', `${associationPath}?x=1`, 400, {headers: customer.native});
await call('GET', associationPath, 200, {headers: {Cookie: cookie}});
await call('DELETE', associationPath, 401);
await call('DELETE', associationPath, 404, {headers: other.native});
await call('DELETE', `${associationPath}?x=1`, 400, {headers: customer.native});

const operatorProfiles = '/v1/operator/profiles';
await call('GET', operatorProfiles, 401, {headers: customer.native});
await call('GET', operatorProfiles, 401, {headers: importer});
await call('GET', `${operatorProfiles}?limit=0`, 400, {headers: operator});
await call('GET', `${operatorProfiles}?limit=1`, 200, {headers: operator});
await call('GET', `${operatorProfiles}/${linked.id}`, 401);
await call('GET', `${operatorProfiles}/${uuid()}`, 404, {headers: operator});
await call('GET', `${operatorProfiles}/${linked.id}`, 200, {headers: operator});

const unifiedView = (id: string) => `/v1/operator/customers/${id}/unified-view`;
await call('GET', unifiedView(anchor.id), 401);
await call('GET', unifiedView(anchor.id), 401, {headers: customer.native});
await call('GET', unifiedView(anchor.id), 401, {headers: importer});
await call('GET', unifiedView(anchor.id), 401, {headers: issuer});
await call('GET', `${unifiedView(anchor.id)}?subject=${uuid()}`, 400, {headers: operator});
await call('GET', unifiedView(linked.id), 404, {headers: operator});
const view = await call('GET', unifiedView(anchor.id), 200, {headers: operator});
assert.equal(view.records[0].association_id, association.id);
assert.equal(view.attributes[0].path, viewAttribute);
assert.equal(view.attributes[0].values[0].record_profile_id, linked.id);
assert.deepEqual(await call('GET', unifiedView(otherAnchor.id), 200, {headers: operator}), {anchor_profile_id: otherAnchor.id, logic: view.logic, reader: 'operator', attributes: [], records: []});
assert.deepEqual(await call('GET', profilePath, 200, {headers: customer.native}), anchor);

const consent = '/v1/operator/consent';
const purposes = `${consent}/purposes`;
const purposeName = `contract_${hex()}`;
await call('POST', purposes, 401, {headers: customer.native, body: {name: purposeName}});
await call('POST', purposes, 415, {headers: {...operator, 'Content-Type': 'text/plain'}, raw: 'synthetic'});
await call('POST', purposes, 400, {headers: operator, body: {name: purposeName, unknown: true}});
await call('POST', purposes, 422, {headers: operator, body: {name: 'Not Valid'}});
const purpose = await call('POST', purposes, 201, {headers: operator, body: {name: purposeName}});
await call('POST', purposes, 409, {headers: operator, body: {name: purposeName}});

const draftBody = {
  lawful_basis: 'consent', notice_reference: 'contract-notice', explanation: 'Synthetic contract explanation.', jurisdiction: 'DE', locale: 'de-DE',
  channel: 'email', retention_reference: 'contract-retention',
};
const policies = `${consent}/policies/${purpose.id}`;
await call('GET', policies, 401);
await call('GET', `${consent}/policies/${uuid()}`, 404, {headers: operator});
await call('POST', policies, 401, {body: draftBody});
await call('POST', `${consent}/policies/${uuid()}`, 404, {headers: operator, body: draftBody});
await call('POST', policies, 415, {headers: {...operator, 'Content-Type': 'text/plain'}, raw: 'synthetic'});
await call('POST', policies, 400, {headers: operator, body: {...draftBody, unknown: true}});
await call('POST', policies, 422, {headers: operator, body: {...draftBody, jurisdiction: 'germany'}});
const draft = await call('POST', policies, 201, {headers: operator, body: draftBody});
await call('GET', policies, 200, {headers: operator});

const state = (id: string) => `${consent}/policy-versions/${id}/state`;
await call('POST', state(draft.id), 401, {body: {state: 'active'}});
await call('POST', state(uuid()), 404, {headers: operator, body: {state: 'active'}});
await call('POST', state(draft.id), 415, {headers: {...operator, 'Content-Type': 'text/plain'}, raw: 'synthetic'});
await call('POST', state(draft.id), 400, {headers: operator, body: {state: 'active', unknown: true}});
await call('POST', state(draft.id), 422, {headers: operator, body: {state: 'draft'}});
await call('POST', state(draft.id), 409, {headers: operator, body: {state: 'retired'}});
await call('POST', state(draft.id), 200, {headers: operator, body: {state: 'active'}});

const evidence = (decision = 'withdraw') => ({
  policy_version_id: draft.id, decision, occurred_at: new Date().toISOString(),
  proof_channel: 'contract_test', proof_reference: 'contract-proof',
});
const [{record_epoch: recordEpoch}] = await database`SELECT record_epoch FROM external_identifiers WHERE value = ${linked.record}`;
for (const [path, missing] of [
  [`${consent}/evidence/customer/${anchor.id}`, `${consent}/evidence/customer/${uuid()}`],
  [`${consent}/evidence/record/${recordEpoch}`, `${consent}/evidence/record/${uuid()}`],
]) {
  const key = uuid();
  const body = evidence();
  await call('POST', path, 401, {headers: {'Idempotency-Key': key}, body});
  await call('POST', missing, 404, {headers: {...operator, 'Idempotency-Key': key}, body});
  await call('POST', path, 415, {headers: {...operator, 'Idempotency-Key': key, 'Content-Type': 'text/plain'}, raw: 'synthetic'});
  await call('POST', path, 400, {headers: {...operator, 'Idempotency-Key': key}, body: {...body, unknown: true}});
  await call('POST', path, 422, {headers: {...operator, 'Idempotency-Key': key}, body: {...body, decision: 'maybe'}});
  await call('POST', path, 201, {headers: {...operator, 'Idempotency-Key': key}, body});
  await call('POST', path, 200, {headers: {...operator, 'Idempotency-Key': key}, body});
  await call('POST', path, 409, {headers: {...operator, 'Idempotency-Key': key}, body: {...body, decision: 'deny'}});
}

const effective = `${consent}/effective/${anchor.id}/${purpose.id}`;
await call('GET', effective, 401);
await call('GET', `${consent}/effective/${uuid()}/${purpose.id}`, 404, {headers: operator});
await call('GET', effective, 200, {headers: operator});

await call('DELETE', associationPath, 204, {headers: sameOrigin});
await call('DELETE', associationPath, 204, {headers: customer.native});
await call('GET', associationPath, 404, {headers: customer.native});
const revocable = await sourceRecord('erp');
const pending = await call('POST', grantsPath, 201, {headers: issuer, body: claim('erp', revocable.record, other.subject)});
await call('DELETE', `${grantsPath}/${pending.id}`, 401, {headers: importer});
await call('DELETE', `${grantsPath}/${pending.id}?x=1`, 400, {headers: issuer});
await call('DELETE', `${grantsPath}/${uuid()}`, 404, {headers: issuer});
await call('DELETE', `${grantsPath}/${pending.id}`, 204, {headers: issuer});

const ownConsent = '/v1/customer/consent';
const ownHistory = `${ownConsent}/history`;
const decisions = `${ownConsent}/decisions`;
async function purposeState(headers: Headers, id: string) {
  for (let cursor = ''; ;) {
    const page = await call('GET', `${ownConsent}?limit=100${cursor && `&cursor=${cursor}`}`, 200, {headers});
    const item = page.items.find((candidate: any) => candidate.purpose_id === id);
    if (item) return item;
    assert.ok(page.next_cursor, 'The active purpose was missing from the customer consent state');
    cursor = page.next_cursor;
  }
}
const decide = (decision: string, policy = draft.id) => ({policy_version_id: policy, decision});
const write = (key: string, revision?: number): Headers => ({
  ...other.native, 'Idempotency-Key': key, ...(revision === undefined ? {} : {'If-Match': `"${revision}"`}),
});
const unprovisioned = await verifiedCustomer();
await call('GET', ownConsent, 404, {headers: unprovisioned.native});
await call('GET', ownHistory, 404, {headers: unprovisioned.native});
await call('POST', decisions, 409, {headers: {...unprovisioned.native, 'Idempotency-Key': uuid(), 'If-Match': '"1"'}, body: decide('grant')});
await call('GET', ownConsent, 401);
await call('GET', ownConsent, 401, {headers: importer});
await call('GET', ownConsent, 401, {headers: operator});
await call('GET', `${ownConsent}?limit=0`, 400, {headers: other.native});
await call('GET', ownHistory, 401);
await call('GET', `${ownHistory}?limit=0`, 400, {headers: other.native});
const before = await purposeState(other.native, purpose.id);
assert.equal(before.policy.explanation, 'Synthetic contract explanation.');
assert.equal(before.policy.version, draft.version);
await call('POST', decisions, 401, {headers: {'Idempotency-Key': uuid()}, body: decide('grant')});
await call('POST', decisions, 401, {headers: {...operator, 'Idempotency-Key': uuid()}, body: decide('grant')});
await call('POST', decisions, 401, {headers: {...importer, 'Idempotency-Key': uuid()}, body: decide('grant')});
await call('POST', decisions, 403, {headers: {Cookie: cookie, Origin: 'https://attacker.example', 'Idempotency-Key': uuid()}, body: decide('grant')});
await call('POST', decisions, 415, {headers: {...write(uuid()), 'Content-Type': 'text/plain'}, raw: 'synthetic'});
await call('POST', decisions, 400, {headers: write(uuid()), body: {...decide('grant'), actor_kind: 'operator'}});
await call('POST', decisions, 422, {headers: write(uuid()), body: decide('object')});
await call('POST', decisions, 422, {headers: write(uuid()), body: decide('grant', 'not-a-policy')});
await call('POST', decisions, 422, {headers: write(uuid(), before.revision), body: decide('grant', uuid())});
await call('POST', decisions, 422, {headers: other.native, body: decide('grant')});
await call('POST', decisions, 428, {headers: write(uuid()), body: decide('grant')});
await call('POST', decisions, 400, {headers: {...write(uuid()), 'If-Match': 'stale'}, body: decide('grant')});
await call('POST', decisions, 412, {headers: write(uuid(), before.revision + 1), body: decide('grant')});
const unpublished = await call('POST', policies, 201, {headers: operator, body: draftBody});
await call('POST', decisions, 409, {headers: write(uuid(), before.revision), body: decide('grant', unpublished.id)});
const key = uuid();
const receipt = await call('POST', decisions, 201, {headers: write(key, before.revision), body: decide('grant')});
assert.deepEqual({...await call('POST', decisions, 200, {headers: write(key, before.revision), body: decide('grant')}), created: true}, receipt);
await call('POST', decisions, 409, {headers: write(key), body: decide('withdraw')});
const permission = (profile: string) => `${consent}/effective/${profile}/${purpose.id}`;
assert.equal((await call('GET', permission(otherAnchor.id), 200, {headers: operator})).outcome, 'permitted');
await call('POST', decisions, 201, {headers: write(uuid()), body: decide('withdraw')});
assert.equal((await call('GET', permission(otherAnchor.id), 200, {headers: operator})).outcome, 'blocked');
const history = await call('GET', `${ownHistory}?limit=2`, 200, {headers: other.native});
assert.deepEqual(history.items.map((item: any) => [item.decision, item.actor_kind]), [['withdraw', 'customer'], ['grant', 'customer']]);
const browserState = await purposeState({Cookie: cookie}, purpose.id);
await call('POST', decisions, 201, {headers: {...sameOrigin, 'Idempotency-Key': uuid(), 'If-Match': `"${browserState.revision}"`}, body: decide('grant')});
await call('GET', ownHistory, 200, {headers: {Cookie: cookie}});

const sourceEpoch = (source: string) => `/v1/operator/sources/${source}/epoch`;
await call('GET', sourceEpoch('console'), 401, {headers: importer});
await call('GET', sourceEpoch('no_such_source'), 404, {headers: operator});
const {epoch: currentEpoch} = await call('GET', sourceEpoch('console'), 200, {headers: operator});
const expectEpoch = {...operator, 'If-Match': `"${currentEpoch}"`};
await call('POST', sourceEpoch('console'), 401, {headers: customer.native});
await call('POST', sourceEpoch('console'), 401, {headers: importer});
await call('POST', sourceEpoch('no_such_source'), 404, {headers: expectEpoch});
await call('POST', sourceEpoch('console'), 400, {headers: expectEpoch, body: {}});
await call('POST', sourceEpoch('console'), 428, {headers: operator});
await call('POST', sourceEpoch('console'), 412, {headers: {...operator, 'If-Match': `"${currentEpoch + 1}"`}});
assert.equal((await call('POST', sourceEpoch('console'), 200, {headers: expectEpoch})).epoch, currentEpoch + 1);

// A fresh name per run, because definitions are immutable and the stack's database is reused.
const attributeDefinitions = '/v1/operator/attributes';
const attributePath = `${attributeDefinitions}/contract_${hex().slice(0, 12)}`;
await call('GET', attributeDefinitions, 401, {headers: importer});
await call('GET', attributePath, 404, {headers: operator});
await call('POST', attributePath, 401, {headers: importer, body: {type: 'enum', values: ['gold']}});
await call('POST', attributePath, 400, {headers: operator, body: {type: 'enum', values: ['gold'], unknown: true}});
await call('POST', attributePath, 422, {headers: operator, body: {type: 'enum'}});
assert.equal((await call('POST', attributePath, 201, {headers: operator, body: {type: 'enum', values: ['gold']}})).revision, 1);
await call('POST', attributePath, 428, {headers: operator, body: {type: 'enum', values: ['gold', 'silver']}});
await call('POST', attributePath, 412, {headers: {...operator, 'If-Match': '"2"'}, body: {type: 'enum', values: ['gold', 'silver']}});
await call('POST', attributePath, 409, {headers: {...operator, 'If-Match': '"1"'}, body: {type: 'string'}});
await call('POST', attributePath, 201, {headers: {...operator, 'If-Match': '"1"'}, body: {type: 'enum', values: ['gold', 'silver']}});
assert.equal((await call('GET', attributePath, 200, {headers: operator})).items.length, 2);
assert.ok((await call('GET', attributeDefinitions, 200, {headers: operator})).items.some((item: any) => attributePath.endsWith(item.path)));

// Bounded typed collections (ADR 0019): max_items makes the value an ordered array of the declared type.
// A revision may widen the bound but cannot change type or cardinality.
const collectionPath = `${attributeDefinitions}/contract_collection_${hex().slice(0, 8)}`;
await call('POST', collectionPath, 422, {headers: operator, body: {type: 'string', max_items: 0}});
await call('POST', collectionPath, 422, {headers: operator, body: {type: 'string', max_items: 101}});
const collection = await call('POST', collectionPath, 201, {headers: operator, body: {type: 'string', max_length: 12, max_items: 2}});
assert.equal(collection.max_items, 2);
assert.equal(collection.max_length, 12);
await call('POST', collectionPath, 409, {headers: {...operator, 'If-Match': '"1"'}, body: {type: 'string', max_items: 1}});
await call('POST', collectionPath, 409, {headers: {...operator, 'If-Match': '"1"'}, body: {type: 'string'}});
assert.equal((await call('POST', collectionPath, 201, {headers: {...operator, 'If-Match': '"1"'}, body: {type: 'string', max_length: 12, max_items: 3}})).max_items, 3);
const collectionRecord = await plainJSON(api, 'POST', '/v1/profiles', 201, {headers: {...importer, 'Idempotency-Key': uuid()},
  body: {set: {[collectionPath.split('/').pop()!]: ['café', '音楽']}, identifiers: [{namespace: 'contract', value: `collection-${hex()}`}]}});
assert.ok(collectionRecord.id);
// A collection is refused for an undefined attribute and for a value that breaks the bound or element type.
await plainJSON(api, 'POST', '/v1/profiles', 422, {headers: {...importer, 'Idempotency-Key': uuid()},
  body: {set: {contract_undefined_collection: ['a']}, identifiers: [{namespace: 'contract', value: `collection-${hex()}`}]}});
await plainJSON(api, 'PATCH', `/v1/profiles/${collectionRecord.id}`, 422, {headers: {...importer, 'Idempotency-Key': uuid(), 'If-Match': '"1"'},
  body: {set: {[collectionPath.split('/').pop()!]: ['a', 'b', 'c', 'd']}}});
await plainJSON(api, 'PATCH', `/v1/profiles/${collectionRecord.id}`, 422, {headers: {...importer, 'Idempotency-Key': uuid(), 'If-Match': '"1"'},
  body: {set: {[collectionPath.split('/').pop()!]: ['a', null]}}});
// Operator reads deny by default (ADR 0018): the profile_reader role alone discloses no attribute.
const collectionName = collectionPath.split('/').pop()!;
const ungoverned = await call('GET', `/v1/operator/profiles/${collectionRecord.id}`, 200, {headers: operator});
assert.equal(ungoverned.attributes[collectionName], undefined, 'an attribute without an access policy was disclosed');
assert.equal(ungoverned.records[0].attributes[collectionName], undefined, 'a record value without an access policy was disclosed');
await call('POST', `${collectionPath}/access`, 201, {headers: operator, body: {readers: ['operator'], sources: ['importer']}});
const collectionRead = await call('GET', `/v1/operator/profiles/${collectionRecord.id}`, 200, {headers: operator});
assert.deepEqual(collectionRead.attributes[collectionName], ['café', '音楽']);

const accessPath = `${attributePath}/access`;
const accessGrant = {readers: ['operator', 'segmentation'], sources: ['importer']};
await call('GET', `${attributeDefinitions}/contract_undefined_${hex().slice(0, 8)}/access`, 404, {headers: operator});
await call('POST', accessPath, 401, {headers: importer, body: accessGrant});
await call('POST', accessPath, 400, {headers: operator, body: {...accessGrant, unknown: true}});
await call('POST', accessPath, 422, {headers: operator, body: {readers: ['customer'], sources: ['importer']}});
assert.deepEqual((await call('GET', accessPath, 200, {headers: operator})).items, []);
assert.equal((await call('POST', accessPath, 201, {headers: operator, body: accessGrant})).revision, 1);
await call('POST', accessPath, 428, {headers: operator, body: accessGrant});
await call('POST', accessPath, 412, {headers: {...operator, 'If-Match': '"2"'}, body: accessGrant});
await call('POST', accessPath, 201, {headers: {...operator, 'If-Match': '"1"'}, body: {readers: [], sources: []}});
assert.equal((await call('GET', accessPath, 200, {headers: operator})).items.length, 2);

// Segments: a fresh rule per run over a segmentation-granted attribute, gated on the contract purpose.
const segmentAttribute = `contract_seg_${hex().slice(0, 8)}`;
await call('POST', `${attributeDefinitions}/${segmentAttribute}`, 201, {headers: operator, body: {type: 'integer'}});
await call('POST', `${attributeDefinitions}/${segmentAttribute}/access`, 201, {headers: operator, body: {readers: ['segmentation'], sources: ['importer']}});
const segments = '/v1/operator/segments';
const segmentPath = `${segments}/contract_${hex().slice(0, 12)}`;
const segmentRule = {purpose_id: purpose.id, match: 'all', conditions: [{attribute: segmentAttribute, operator: 'missing'}]};
await call('GET', segments, 401, {headers: importer});
await call('GET', segmentPath, 404, {headers: operator});
await call('GET', `${segmentPath}/preview`, 404, {headers: operator});
await call('POST', segmentPath, 401, {headers: importer, body: segmentRule});
await call('POST', segmentPath, 400, {headers: operator, body: {...segmentRule, sql: 'SELECT 1'}});
await call('POST', segmentPath, 422, {headers: operator, body: {...segmentRule, conditions: [{attribute: segmentAttribute, operator: 'gt', value: 'x'}]}});
assert.equal((await call('POST', segmentPath, 201, {headers: operator, body: segmentRule})).revision, 1);
await call('POST', segmentPath, 428, {headers: operator, body: segmentRule});
await call('POST', segmentPath, 412, {headers: {...operator, 'If-Match': '"2"'}, body: segmentRule});
await call('POST', segmentPath, 201, {headers: {...operator, 'If-Match': '"1"'}, body: {...segmentRule, match: 'any'}});
assert.equal((await call('GET', segmentPath, 200, {headers: operator})).items.length, 2);
assert.ok((await call('GET', segments, 200, {headers: operator})).items.some((item: any) => segmentPath.endsWith(item.name)));
await call('GET', `${segmentPath}/preview`, 401, {headers: customer.native});
await call('GET', `${segmentPath}/preview?limit=0`, 400, {headers: operator});
const segmentPreview = await call('GET', `${segmentPath}/preview?limit=100`, 200, {headers: operator});
assert.equal(segmentPreview.revision, 2);
// No source holds the new attribute, so membership follows consent: the browser grant counts, the withdrawal does not.
const sampled = segmentPreview.sample.map((member: any) => member.anchor_profile_id);
assert.ok(sampled.includes(anchor.id) && !sampled.includes(otherAnchor.id), 'segment membership must follow effective consent');

// Snapshots: two snapshots of the same segment compare to no change; another segment cannot be compared.
const snapshots = `${segmentPath}/snapshots`;
await call('POST', snapshots, 401, {headers: importer});
await call('POST', `${segments}/contract_unknown_${hex().slice(0, 8)}/snapshots`, 404, {headers: operator});
const firstSnapshot = await call('POST', snapshots, 201, {headers: operator});
const secondSnapshot = await call('POST', snapshots, 201, {headers: operator});
await call('GET', `${segments}/contract_unknown_${hex().slice(0, 8)}/snapshots`, 404, {headers: operator});
assert.ok((await call('GET', snapshots, 200, {headers: operator})).items.some((item: any) => item.id === firstSnapshot.id));
const snapshotChanges = (id: string, since: string) => `/v1/operator/segment-snapshots/${id}/changes?since=${since}`;
await call('GET', snapshotChanges(secondSnapshot.id, uuid()), 404, {headers: operator});
await call('GET', `/v1/operator/segment-snapshots/${secondSnapshot.id}/changes`, 400, {headers: operator});
const unchanged = await call('GET', snapshotChanges(secondSnapshot.id, firstSnapshot.id), 200, {headers: operator});
assert.deepEqual([unchanged.joined, unchanged.left], [[], []]);
await call('GET', `${snapshotChanges(secondSnapshot.id, firstSnapshot.id)}&limit=1&joined_cursor=${uuid()}&left_cursor=${uuid()}`, 200, {headers: operator});
await call('GET', `${snapshotChanges(secondSnapshot.id, firstSnapshot.id)}&limit=0`, 400, {headers: operator});
await call('GET', `${snapshotChanges(secondSnapshot.id, firstSnapshot.id)}&joined_cursor=not-a-uuid`, 400, {headers: operator});

// Activation: the preview's member is queued for the synthetic webhook and delivered by the dispatcher.
const destinations = '/v1/operator/destinations';
const destinationName = `contract_${hex().slice(0, 12)}`;
await call('GET', destinations, 401, {headers: importer});
await call('POST', `${destinations}/${destinationName}`, 401, {headers: importer, body: {url: 'http://webhook-sink:8090/hook/contract'}});
await call('POST', `${destinations}/${destinationName}`, 400, {headers: operator, body: {url: 'http://webhook-sink:8090/hook/contract', extra: true}});
await call('POST', `${destinations}/${destinationName}`, 422, {headers: operator, body: {url: 'http://169.254.169.254:80/latest'}});
const registered = await call('POST', `${destinations}/${destinationName}`, 201, {headers: operator, body: {url: 'http://webhook-sink:8090/hook/contract'}});
assert.match(registered.signing_secret, /^[0-9a-f]{64}$/);
await call('POST', `${destinations}/${destinationName}`, 409, {headers: operator, body: {url: 'http://webhook-sink:8090/hook/contract'}});
const listedDestinations = await call('GET', destinations, 200, {headers: operator});
assert.ok(listedDestinations.items.every((item: any) => item.signing_secret === undefined));
// Signing secrets are sealed at rest; the status reports which destinations can sign, never a secret.
const secretStatus = await call('GET', '/v1/operator/destination-secrets', 200, {headers: operator});
assert.equal(secretStatus.signing_available, true);
assert.ok(!secretStatus.unavailable.includes(destinationName));
assert.ok(!JSON.stringify(secretStatus).includes(registered.signing_secret));
await call('GET', '/v1/operator/destination-secrets', 401, {headers: importer});
const rotation = `${destinations}/${destinationName}/signing-secret`;
await call('POST', rotation, 401, {headers: importer, body: {overlap_seconds: 60}});
await call('POST', rotation, 422, {headers: operator, body: {overlap_seconds: 604801}});
await call('POST', `${destinations}/missing_${hex().slice(0, 8)}/signing-secret`, 404, {headers: operator, body: {overlap_seconds: 60}});
const rotated = await call('POST', rotation, 201, {headers: operator, body: {overlap_seconds: 3600}});
assert.equal(rotated.version, 2);
assert.notEqual(rotated.signing_secret, registered.signing_secret);
assert.ok(rotated.previous_valid_until);
const activations = `${segmentPath}/activations`;
await call('POST', activations, 401, {headers: importer, body: {destination: destinationName}});
await call('POST', `${segments}/contract_unknown_${hex().slice(0, 8)}/activations`, 404, {headers: operator, body: {destination: destinationName}});
await call('POST', activations, 422, {headers: operator, body: {destination: `missing_${hex().slice(0, 8)}`}});
const activation = await call('POST', activations, 201, {headers: operator, body: {destination: destinationName}});
assert.equal(activation.queued, segmentPreview.members);
const activationPath = `/v1/operator/activations/${activation.id}`;
await call('GET', `/v1/operator/activations/${uuid()}`, 404, {headers: operator});
await call('GET', activationPath, 401, {headers: customer.native});
let settled: any;
for (let tries = 0; tries < 30; tries++) {
  settled = await call('GET', activationPath, 200, {headers: operator});
  if (settled.deliveries.every((delivery: any) => delivery.state !== 'pending')) break;
  await new Promise(resolve => setTimeout(resolve, 1000));
}
const firstDelivery = await call('GET', `${activationPath}?limit=1`, 200, {headers: operator});
assert.ok(firstDelivery.deliveries.length <= 1 && (firstDelivery.next_cursor === undefined) === (activation.queued <= 1));
await call('GET', `${activationPath}?limit=0`, 400, {headers: operator});
await call('GET', `${activationPath}?cursor=not-a-uuid`, 400, {headers: operator});
const anchorDelivery = settled.deliveries.find((delivery: any) => delivery.anchor_profile_id === anchor.id);
assert.equal(anchorDelivery?.state, 'delivered', 'the consenting member must be delivered');
assert.equal(anchorDelivery.receipts.at(-1).status_code, 200);

await call('GET', '/v1/operator/activations', 401, {headers: importer});
assert.ok((await call('GET', '/v1/operator/activations', 200, {headers: operator})).items.some((item: any) => item.id === activation.id));
await call('GET', '/v1/operator/audience-metrics', 401, {headers: importer});
assert.ok((await call('GET', '/v1/operator/audience-metrics', 200, {headers: operator})).activations >= 1);
const redrive = `${activationPath}/redrive`;
await call('POST', redrive, 401, {headers: importer});
await call('POST', `/v1/operator/activations/${uuid()}/redrive`, 404, {headers: operator});
assert.equal((await call('POST', redrive, 200, {headers: operator})).requeued, settled.counts.failed);

// Notification subscriptions: the authorization behind external change notifications.
const subscriptions = '/v1/operator/notification-subscriptions';
const subscriptionName = `contract_${hex().slice(0, 12)}`;
const subscriptionBody = {destination: destinationName, purpose_id: purpose.id, recipient_role: 'processor',
  event_types: ['profile.created.v1', 'profile.updated.v1'], data_categories: ['record_reference'], sources: ['importer']};
await call('GET', subscriptions, 401, {headers: importer});
await call('POST', `${subscriptions}/${subscriptionName}`, 401, {headers: importer, body: subscriptionBody});
await call('POST', `${subscriptions}/${subscriptionName}`, 400, {headers: operator, body: {...subscriptionBody, extra: true}});
await call('POST', `${subscriptions}/${subscriptionName}`, 415, {headers: operator, raw: 'synthetic'});
await call('POST', `${subscriptions}/${subscriptionName}`, 422, {headers: operator, body: {...subscriptionBody, data_categories: ['attributes']}});
await call('POST', `${subscriptions}/${subscriptionName}`, 422, {headers: operator, body: {...subscriptionBody, purpose_id: uuid()}});
const subscribed = await call('POST', `${subscriptions}/${subscriptionName}`, 201, {headers: operator, body: subscriptionBody});
assert.deepEqual([subscribed.state, subscribed.recipient_role], ['active', 'processor']);
await call('POST', `${subscriptions}/${subscriptionName}`, 409, {headers: operator, body: subscriptionBody});
assert.ok((await call('GET', subscriptions, 200, {headers: operator})).items.some((item: any) => item.name === subscriptionName));
await call('POST', `${subscriptions}/${subscriptionName}/state`, 401, {headers: importer, body: {state: 'suspended'}});
await call('POST', `${subscriptions}/${subscriptionName}/state`, 422, {headers: operator, body: {state: 'paused'}});
await call('POST', `${subscriptions}/contract_unknown_${hex().slice(0, 8)}/state`, 404, {headers: operator, body: {state: 'active'}});
// A suspension that cannot complete behind a write in flight is accepted, not failed (ADR 0016): delivery has
// stopped, the subscription is returned as it is, and repeating the request completes it. The write in flight is
// a transaction that holds the commit fence, as an import chunk does; the API gives up waiting after its change wait.
let finishWrite!: () => void;
const writeFinished = new Promise<void>(resolve => { finishWrite = resolve; });
let writeEntered!: () => void;
const writeHoldsFence = new Promise<void>(resolve => { writeEntered = resolve; });
const writeInFlight = database.begin(async tx => {
  await tx`SELECT enter_commit_fence(60000, 60000)`;
  writeEntered();
  await writeFinished;
});
await writeHoldsFence;
const pendingSuspension = await call('POST', `${subscriptions}/${subscriptionName}/state`, 202, {headers: operator, body: {state: 'suspended'}});
assert.equal(pendingSuspension.state, 'active');
assert.ok(pendingSuspension.delivery_halted_at, 'the pending suspension already blocks delivery');
assert.equal((await call('GET', '/v1/operator/commit-fence', 200, {headers: operator})).pending_suspensions.count, 1);
finishWrite();
await writeInFlight;
assert.equal((await call('POST', `${subscriptions}/${subscriptionName}/state`, 200, {headers: operator, body: {state: 'suspended'}})).state, 'suspended');
await call('GET', `${subscriptions}/${subscriptionName}/deliveries`, 401, {headers: importer});
await call('GET', `${subscriptions}/contract_unknown_${hex().slice(0, 8)}/deliveries`, 404, {headers: operator});
assert.ok(Array.isArray((await call('GET', `${subscriptions}/${subscriptionName}/deliveries`, 200, {headers: operator})).items));
// Retention (ADR 0014): configured ages, oldest rows and purge receipts, for an audit reader.
await call('GET', '/v1/operator/retention', 401, {headers: importer});
const retention = await call('GET', '/v1/operator/retention', 200, {headers: operator});
assert.equal(retention.kafka_retention_days, 7);
assert.deepEqual(retention.categories.map((c: any) => c.category).sort(), ['notification_outcomes', 'notification_recoveries', 'outbox', 'withdrawal_notices']);
// Commit fence (ADR 0016): the waits writes and subscription changes had, and the limits in force.
await call('GET', '/v1/operator/commit-fence', 401, {headers: importer});
const fence = await call('GET', '/v1/operator/commit-fence', 200, {headers: operator});
assert.ok(fence.limits.change_wait_ms > 0 && fence.limits.transaction_timeout_ms > 0);
assert.equal(fence.pending_suspensions.count, 0);
// Withdrawal notices (ADR 0014): listed per subscription, failed ones redriven by a privacy admin.
await call('GET', `${subscriptions}/${subscriptionName}/withdrawals`, 401, {headers: importer});
await call('GET', `${subscriptions}/contract_unknown_${hex().slice(0, 8)}/withdrawals`, 404, {headers: operator});
assert.ok(Array.isArray((await call('GET', `${subscriptions}/${subscriptionName}/withdrawals`, 200, {headers: operator})).items));
await call('POST', `${subscriptions}/${subscriptionName}/withdrawals/redrive`, 401, {headers: importer});
await call('POST', `${subscriptions}/contract_unknown_${hex().slice(0, 8)}/withdrawals/redrive`, 404, {headers: operator});
assert.equal((await call('POST', `${subscriptions}/${subscriptionName}/withdrawals/redrive`, 200, {headers: operator})).requeued, 0);

// Source consent (ADR 0015, ADR 0017): a source grants only under a vetted authority, with proof and a
// receipt signed by a registered key; it can always withdraw.
const authorities = '/v1/operator/consent-authorities';
const authorityReviewBy = new Date(Date.now() + 180 * 86400_000).toISOString().slice(0, 10);
const authorityBody = {source: 'importer', purpose_id: purpose.id, controller: 'Synthetic Retail GmbH', collection_methods: ['double_opt_in'],
  arrangement_reference: 'DPA-CONTRACT-1', vetting_reference: 'VET-CONTRACT-1', review_by: authorityReviewBy, trust_policy: 'attestation'};
await call('GET', authorities, 401, {headers: importer});
await call('POST', authorities, 401, {headers: importer, body: authorityBody});
await call('POST', authorities, 400, {headers: operator, body: {...authorityBody, extra: true}});
await call('POST', authorities, 415, {headers: operator, raw: 'synthetic'});
await call('POST', authorities, 422, {headers: operator, body: {...authorityBody, collection_methods: ['crm_checkbox']}});
await call('POST', authorities, 422, {headers: operator, body: {...authorityBody, review_by: '2020-01-01'}});
const {epoch: importerEpoch} = await call('GET', '/v1/operator/sources/importer/epoch', 200, {headers: operator});
const {privateKey: receiptKey, publicKey: receiptPublic} = generateKeyPairSync('ed25519');
const receiptKeyId = `contract-${hex().slice(0, 8)}`;
const field = (value: string) => Buffer.from(value, 'utf8').toString('base64url');
const signed = (body: any, key: string) => {
  const parts = ['importer', body.record.namespace, body.record.value, body.policy_version_id, body.decision, body.collected_at, String(body.source_epoch),
    body.proof.method, body.proof.reference, body.proof.notice_reference ?? '', (body.proof.sha256 ?? '').toLowerCase(), key];
  const message = ['customer-fabric.consent-receipt.v1', ...parts.map(field)].join('.');
  return {...body, receipt: {key_id: receiptKeyId, signature: sign(null, Buffer.from(message), receiptKey).toString('base64')}};
};
const sourceConsent = '/v1/source-consent-decisions';
const sourceDecision = (decision: string) => ({record: {namespace: 'salesforce', value: linked.record}, policy_version_id: draft.id, decision,
  collected_at: new Date().toISOString(), source_epoch: importerEpoch,
  proof: {method: 'double_opt_in', reference: `contract-receipt-${hex().slice(0, 8)}`, notice_reference: 'contract-notice', sha256: hex().padEnd(64, '0').slice(0, 64)}});
const consentKey = () => `contract-consent-${hex().slice(0, 16)}`;
await call('POST', sourceConsent, 401, {headers: {...operator, 'Idempotency-Key': consentKey()}, body: sourceDecision('grant')});
await call('POST', sourceConsent, 400, {headers: importer, body: sourceDecision('grant')});
await call('POST', sourceConsent, 415, {headers: {...importer, 'Idempotency-Key': consentKey()}, raw: 'synthetic'});
await call('POST', sourceConsent, 422, {headers: {...importer, 'Idempotency-Key': consentKey()}, body: sourceDecision('grant')});
const noAuthorityKey = consentKey();
await call('POST', sourceConsent, 403, {headers: {...importer, 'Idempotency-Key': noAuthorityKey}, body: signed(sourceDecision('grant'), noAuthorityKey)});
await call('POST', sourceConsent, 404, {headers: {...importer, 'Idempotency-Key': consentKey()},
  body: {...sourceDecision('withdraw'), record: {namespace: 'salesforce', value: `contract-missing-${hex()}`}}});
const staleKey = consentKey();
await call('POST', sourceConsent, 409, {headers: {...importer, 'Idempotency-Key': staleKey}, body: signed({...sourceDecision('grant'), source_epoch: importerEpoch + 1}, staleKey)});
const authority = await call('POST', authorities, 201, {headers: operator, body: authorityBody});
assert.ok((await call('GET', authorities, 200, {headers: operator})).items.some((item: any) => item.id === authority.id));
await call('POST', authorities, 409, {headers: operator, body: authorityBody});
const authorityPath = `${authorities}/${authority.id}`;
const publicKey = Buffer.from(receiptPublic.export({format: 'jwk'}).x as string, 'base64url').toString('base64');
await call('POST', `${authorityPath}/keys`, 401, {headers: importer, body: {key_id: receiptKeyId, public_key: publicKey}});
await call('POST', `${authorityPath}/keys`, 422, {headers: operator, body: {key_id: receiptKeyId, public_key: 'AAAA'}});
await call('POST', `${authorities}/${uuid()}/keys`, 404, {headers: operator, body: {key_id: receiptKeyId, public_key: publicKey}});
assert.equal((await call('POST', `${authorityPath}/keys`, 201, {headers: operator, body: {key_id: receiptKeyId, public_key: publicKey}})).state, 'active');
await call('POST', `${authorityPath}/keys`, 409, {headers: operator, body: {key_id: receiptKeyId, public_key: publicKey}});
await call('GET', `${authorityPath}/keys`, 401, {headers: importer});
await call('GET', `${authorities}/${uuid()}/keys`, 404, {headers: operator});
assert.equal((await call('GET', `${authorityPath}/keys`, 200, {headers: operator})).items[0].key_id, receiptKeyId);
const forgedKey = consentKey();
const forged = signed(sourceDecision('grant'), forgedKey);
await call('POST', sourceConsent, 403, {headers: {...importer, 'Idempotency-Key': forgedKey}, body: {...forged, proof: {...forged.proof, reference: 'contract-moved'}}});
const noticeKey = consentKey();
await call('POST', sourceConsent, 422, {headers: {...importer, 'Idempotency-Key': noticeKey},
  body: signed({...sourceDecision('grant'), proof: {...sourceDecision('grant').proof, notice_reference: 'another-notice'}}, noticeKey)});
const grantKey = consentKey();
const sourceGrant = signed(sourceDecision('grant'), grantKey);
const granted = await call('POST', sourceConsent, 201, {headers: {...importer, 'Idempotency-Key': grantKey}, body: sourceGrant});
assert.deepEqual([granted.created, granted.trust], [true, 'source_attested']);
assert.equal((await call('POST', sourceConsent, 200, {headers: {...importer, 'Idempotency-Key': grantKey}, body: sourceGrant})).created, false);
await call('POST', `${authorityPath}/suspend`, 401, {headers: importer, body: {reference: 'INC-CONTRACT-1'}});
await call('POST', `${authorityPath}/suspend`, 422, {headers: operator, body: {reference: ''}});
await call('POST', `${authorities}/${uuid()}/suspend`, 404, {headers: operator, body: {reference: 'INC-CONTRACT-1'}});
assert.equal((await call('POST', `${authorityPath}/suspend`, 200, {headers: operator, body: {reference: 'INC-CONTRACT-1'}})).state, 'suspended');
await call('POST', `${authorityPath}/suspend`, 409, {headers: operator, body: {reference: 'INC-CONTRACT-1'}});
const review = {arrangement_reference: 'DPA-CONTRACT-1', vetting_reference: 'VET-CONTRACT-2', review_by: authorityReviewBy, trust_policy: 'attestation'};
await call('POST', `${authorityPath}/renew`, 401, {headers: importer, body: review});
await call('POST', `${authorityPath}/renew`, 422, {headers: operator, body: {...review, review_by: 'soon'}});
await call('POST', `${authorities}/${uuid()}/renew`, 404, {headers: operator, body: review});
assert.equal((await call('POST', `${authorityPath}/renew`, 200, {headers: operator, body: review})).state, 'active');
// Verification (ADR 0017 part 2): the source answers with its proof document, checked and discarded.
const verifications = `/v1/operator/consent-evidence/${granted.evidence_id}/verifications`;
await call('POST', verifications, 401, {headers: importer, body: {reason: 'dispute'}});
await call('POST', verifications, 422, {headers: operator, body: {reason: 'curiosity'}});
await call('POST', verifications, 400, {headers: operator, body: {reason: 'dispute', extra: true}});
await call('POST', verifications, 415, {headers: operator, raw: 'synthetic'});
await call('POST', `/v1/operator/consent-evidence/${uuid()}/verifications`, 404, {headers: operator, body: {reason: 'dispute'}});
const verification = await call('POST', verifications, 201, {headers: operator, body: {reason: 'dispute'}});
await call('POST', verifications, 409, {headers: operator, body: {reason: 'dispute'}});
await call('GET', verifications, 401, {headers: importer});
await call('GET', `/v1/operator/consent-evidence/${uuid()}/verifications`, 404, {headers: operator});
assert.equal((await call('GET', verifications, 200, {headers: operator})).items[0].state, 'requested');
await call('GET', '/v1/source-consent-verifications', 401, {headers: operator});
assert.ok((await call('GET', '/v1/source-consent-verifications', 200, {headers: importer})).items.some((item: any) => item.id === verification.id));
// A grant whose digest is that of a proof document the source can produce: checked, then reviewed.
const provenKey = consentKey();
const provenBase = sourceDecision('grant');
const provenProof = JSON.stringify({schema: 'customer-fabric.consent-proof.v1', record: provenBase.record, policy_version_id: draft.id,
  notice_reference: 'contract-notice', method: 'double_opt_in', collected_at: provenBase.collected_at, controller: 'Synthetic Retail GmbH',
  reference: provenBase.proof.reference, evidence: {confirmed_at: provenBase.collected_at}});
const provenDigest = createHash('sha256').update(provenProof).digest('hex');
const proven = await call('POST', sourceConsent, 201, {headers: {...importer, 'Idempotency-Key': provenKey},
  body: signed({...provenBase, proof: {...provenBase.proof, sha256: provenDigest}}, provenKey)});
const provenVerifications = `/v1/operator/consent-evidence/${proven.evidence_id}/verifications`;
const provenCheck = await call('POST', provenVerifications, 201, {headers: operator, body: {reason: 'audit'}});
const checked = await call('POST', `/v1/source-consent-verifications/${provenCheck.id}/proof`, 200, {headers: {...importer, 'Content-Type': 'application/json'}, raw: provenProof});
assert.deepEqual([checked.state, checked.result], ['checked', 'proof_consistent']);
const reviewPath = `${provenVerifications}/${provenCheck.id}/review`;
await call('POST', reviewPath, 401, {headers: importer, body: {decision: 'verified', reference: 'REVIEW-CONTRACT-1'}});
await call('POST', reviewPath, 422, {headers: operator, body: {decision: 'maybe', reference: 'REVIEW-CONTRACT-1'}});
await call('POST', reviewPath, 400, {headers: operator, body: {decision: 'verified', reference: 'REVIEW-CONTRACT-1', extra: true}});
await call('POST', reviewPath, 415, {headers: operator, raw: 'synthetic'});
assert.equal((await call('POST', reviewPath, 200, {headers: operator, body: {decision: 'verified', reference: 'REVIEW-CONTRACT-1'}})).state, 'verified');
await call('POST', reviewPath, 409, {headers: operator, body: {decision: 'verified', reference: 'REVIEW-CONTRACT-1'}});
const proofPath = `/v1/source-consent-verifications/${verification.id}/proof`;
const proof = JSON.stringify({schema: 'customer-fabric.consent-proof.v1', record: sourceGrant.record, policy_version_id: draft.id,
  notice_reference: 'contract-notice', method: 'double_opt_in', collected_at: sourceGrant.collected_at, controller: 'Synthetic Retail GmbH',
  reference: sourceGrant.proof.reference, evidence: {confirmed_at: sourceGrant.collected_at}});
await call('POST', proofPath, 401, {headers: {...operator, 'Content-Type': 'application/json'}, raw: proof});
await call('POST', proofPath, 415, {headers: {...importer, 'Content-Type': 'text/plain'}, raw: proof});
await call('POST', `/v1/source-consent-verifications/${uuid()}/proof`, 404, {headers: {...importer, 'Content-Type': 'application/json'}, raw: proof});
// The grant recorded a random digest, so this document does not match it: the grant is void and the authority suspended.
const decided = await call('POST', proofPath, 200, {headers: {...importer, 'Content-Type': 'application/json'}, raw: proof});
assert.deepEqual([decided.state, decided.result], ['failed', 'digest_mismatch']);
await call('POST', proofPath, 404, {headers: {...importer, 'Content-Type': 'application/json'}, raw: proof});
await call('POST', `${authorityPath}/audits`, 401, {headers: importer, body: {sample: 1}});
await call('POST', `${authorityPath}/audits`, 422, {headers: operator, body: {sample: 0}});
await call('POST', `${authorities}/${uuid()}/audits`, 404, {headers: operator, body: {sample: 1}});
assert.ok(Array.isArray((await call('POST', `${authorityPath}/audits`, 201, {headers: operator, body: {sample: 1}})).items));
const keyAction = (action: string) => `${authorityPath}/keys/${receiptKeyId}/${action}`;
await call('POST', keyAction('retire'), 401, {headers: importer, body: {reference: 'ROT-CONTRACT-1'}});
await call('POST', keyAction('retire'), 422, {headers: operator, body: {reference: ''}});
await call('POST', `${authorityPath}/keys/contract-unknown/retire`, 404, {headers: operator, body: {reference: 'ROT-CONTRACT-1'}});
assert.equal((await call('POST', keyAction('retire'), 200, {headers: operator, body: {reference: 'ROT-CONTRACT-1'}})).state, 'retired');
await call('POST', keyAction('retire'), 409, {headers: operator, body: {reference: 'ROT-CONTRACT-1'}});
await call('POST', keyAction('compromise'), 401, {headers: importer, body: {reference: 'INC-CONTRACT-2'}});
await call('POST', `${authorityPath}/keys/contract-unknown/compromise`, 404, {headers: operator, body: {reference: 'INC-CONTRACT-2'}});
assert.equal((await call('POST', keyAction('compromise'), 200, {headers: operator, body: {reference: 'INC-CONTRACT-2'}})).state, 'compromised');
await call('POST', keyAction('compromise'), 409, {headers: operator, body: {reference: 'INC-CONTRACT-2'}});
await call('GET', `${authorityPath}/audit`, 401, {headers: importer});
await call('GET', `${authorities}/${uuid()}/audit`, 404, {headers: operator});
assert.deepEqual((await call('GET', `${authorityPath}/audit`, 200, {headers: operator})).items.map((item: any) => item.action),
  ['approved', 'key_added', 'suspended', 'resumed', 'suspended', 'audit_sampled', 'key_retired', 'key_compromised']);
await call('POST', `${authorities}/${uuid()}/revoke`, 404, {headers: operator, body: {reference: 'REV-CONTRACT-1'}});
await call('POST', `${authorityPath}/revoke`, 401, {headers: importer, body: {reference: 'REV-CONTRACT-1'}});
await call('POST', `${authorityPath}/revoke`, 422, {headers: operator, body: {reference: ''}});
assert.equal((await call('POST', `${authorityPath}/revoke`, 200, {headers: operator, body: {reference: 'REV-CONTRACT-1'}})).state, 'revoked');
await call('POST', `${authorityPath}/revoke`, 409, {headers: operator, body: {reference: 'REV-CONTRACT-1'}});
await call('POST', `${authorityPath}/renew`, 409, {headers: operator, body: review});

// Policy changes (ADR 0016): retiring a version interrupts its subscriptions only once acknowledged;
// reapproval and recovery are explicit. Its own purpose, so the shared one stays active.
const syncPurpose = await call('POST', purposes, 201, {headers: operator, body: {name: `contract_sync_${hex().slice(0, 12)}`}});
const syncDraft = {...draftBody, lawful_basis: 'legitimate_interests'};
const syncVersion = await call('POST', `${consent}/policies/${syncPurpose.id}`, 201, {headers: operator, body: syncDraft});
await call('POST', state(syncVersion.id), 200, {headers: operator, body: {state: 'active'}});
const syncName = `contract_sync_${hex().slice(0, 12)}`;
await call('POST', `${subscriptions}/${syncName}`, 201, {headers: operator,
  body: {...subscriptionBody, purpose_id: syncPurpose.id, basis_assessment: 'LIA-CONTRACT-1'}});
const impactPath = (id: string) => `${consent}/policy-versions/${id}/impact`;
await call('GET', impactPath(syncVersion.id), 401, {headers: importer});
await call('GET', impactPath(uuid()), 404, {headers: operator});
const impact = await call('GET', impactPath(syncVersion.id), 200, {headers: operator});
assert.deepEqual([impact.transition, impact.subscriptions.map((item: any) => item.name)], ['retire', [syncName]]);
await call('POST', state(syncVersion.id), 409, {headers: operator, body: {state: 'retired'}});
await call('POST', state(syncVersion.id), 200, {headers: operator, body: {state: 'retired', acknowledged_impact: impact.acknowledgment}});
await call('GET', impactPath(syncVersion.id), 409, {headers: operator});
const syncNext = await call('POST', `${consent}/policies/${syncPurpose.id}`, 201, {headers: operator, body: syncDraft});
assert.equal((await call('GET', impactPath(syncNext.id), 200, {headers: operator})).subscriptions[0].effect, 'remains_interrupted');
await call('POST', state(syncNext.id), 200, {headers: operator, body: {state: 'active'}});
const interrupted = (await call('GET', subscriptions, 200, {headers: operator})).items.find((item: any) => item.name === syncName);
assert.equal(interrupted.state, 'needs_reapproval');
await call('POST', `${subscriptions}/${syncName}/state`, 409, {headers: operator, body: {state: 'active'}});
const reapprove = `${subscriptions}/${syncName}/reapprove`;
const syncV2 = `${syncName}_v2`;
await call('POST', reapprove, 401, {headers: importer, body: {name: syncV2}});
await call('POST', reapprove, 400, {headers: operator, body: {name: syncV2, extra: true}});
await call('POST', reapprove, 415, {headers: operator, raw: 'synthetic'});
await call('POST', reapprove, 422, {headers: operator, body: {name: syncV2}});
await call('POST', `${subscriptions}/contract_unknown_${hex().slice(0, 8)}/reapprove`, 404, {headers: operator, body: {name: syncV2, basis_assessment: 'LIA-CONTRACT-2'}});
assert.equal((await call('POST', reapprove, 201, {headers: operator, body: {name: syncV2, basis_assessment: 'LIA-CONTRACT-2'}})).replaces, syncName);
await call('POST', reapprove, 409, {headers: operator, body: {name: `${syncName}_v3`, basis_assessment: 'LIA-CONTRACT-2'}});
await call('GET', `${subscriptions}/${syncName}/audit`, 401, {headers: importer});
await call('GET', `${subscriptions}/contract_unknown_${hex().slice(0, 8)}/audit`, 404, {headers: operator});
assert.deepEqual((await call('GET', `${subscriptions}/${syncName}/audit`, 200, {headers: operator})).items.map((item: any) => item.action), ['interrupted', 'superseded']);
const recoveries = `${subscriptions}/${syncV2}/recoveries`;
const recoveryKey = `contract-recovery-${hex().slice(0, 16)}`;
await call('POST', recoveries, 401, {headers: {...importer, 'Idempotency-Key': recoveryKey}});
await call('POST', recoveries, 400, {headers: operator});
await call('POST', `${subscriptions}/${syncName}/recoveries`, 409, {headers: {...operator, 'Idempotency-Key': recoveryKey}});
await call('POST', `${subscriptions}/contract_unknown_${hex().slice(0, 8)}/recoveries`, 404, {headers: {...operator, 'Idempotency-Key': recoveryKey}});
const recovery = await call('POST', recoveries, 201, {headers: {...operator, 'Idempotency-Key': recoveryKey}});
assert.equal((await call('POST', recoveries, 200, {headers: {...operator, 'Idempotency-Key': recoveryKey}})).id, recovery.id);
await call('GET', `${recoveries}/${recovery.id}`, 401, {headers: importer});
await call('GET', `${recoveries}/${uuid()}`, 404, {headers: operator});
assert.equal((await call('GET', `${recoveries}/${recovery.id}`, 200, {headers: operator})).id, recovery.id);
await call('GET', `${recoveries}/${recovery.id}/items?limit=0`, 400, {headers: operator});
await call('GET', `${recoveries}/${recovery.id}/items`, 401, {headers: importer});
await call('GET', `${recoveries}/${uuid()}/items`, 404, {headers: operator});
assert.ok(Array.isArray((await call('GET', `${recoveries}/${recovery.id}/items?limit=10`, 200, {headers: operator})).items));

// Audience jobs: the API's own workers snapshot and activate the same segment outside the request.
const jobKey = () => `contract-${hex()}`;
const snapshotJobs = `${segmentPath}/snapshot-jobs`;
const activationJobs = `${segmentPath}/activation-jobs`;
const audienceJob = (id: string) => `/v1/operator/audience-jobs/${id}`;
await call('POST', snapshotJobs, 401, {headers: {...importer, 'Idempotency-Key': jobKey()}});
await call('POST', snapshotJobs, 400, {headers: operator});
await call('POST', `${segments}/contract_unknown_${hex().slice(0, 8)}/snapshot-jobs`, 404, {headers: {...operator, 'Idempotency-Key': jobKey()}});
const snapshotJobHeaders = {...operator, 'Idempotency-Key': jobKey()};
const queuedSnapshotJob = await call('POST', snapshotJobs, 202, {headers: snapshotJobHeaders});
assert.equal((await call('POST', snapshotJobs, 200, {headers: snapshotJobHeaders})).id, queuedSnapshotJob.id);
await call('POST', activationJobs, 409, {headers: snapshotJobHeaders, body: {destination: destinationName}});
await call('POST', activationJobs, 401, {headers: {...importer, 'Idempotency-Key': jobKey()}, body: {destination: destinationName}});
await call('POST', activationJobs, 422, {headers: {...operator, 'Idempotency-Key': jobKey()}, body: {destination: `missing_${hex().slice(0, 8)}`}});
const activationJobHeaders = {...operator, 'Idempotency-Key': jobKey()};
const queuedActivationJob = await call('POST', activationJobs, 202, {headers: activationJobHeaders, body: {destination: destinationName}});
assert.equal((await call('POST', activationJobs, 200, {headers: activationJobHeaders, body: {destination: destinationName}})).id, queuedActivationJob.id);
const finishedJob = async (id: string) => {
  let job: any;
  for (let tries = 0; tries < 60; tries++) {
    job = await call('GET', audienceJob(id), 200, {headers: operator});
    if (job.state !== 'queued' && job.state !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  return job;
};
const snapshotJob = await finishedJob(queuedSnapshotJob.id);
const membersNow = (await call('GET', `${segmentPath}/preview`, 200, {headers: operator})).members;
assert.deepEqual([snapshotJob.state, snapshotJob.members, snapshotJob.attempts], ['completed', membersNow, 1]);
const snapshotMembers = `/v1/operator/segment-snapshots/${snapshotJob.snapshot_id}/members`;
const memberPage = await call('GET', `${snapshotMembers}?limit=1`, 200, {headers: operator});
assert.ok(memberPage.members.length <= 1 && memberPage.snapshot.members === membersNow);
await call('GET', `${snapshotMembers}?limit=0`, 400, {headers: operator});
await call('GET', snapshotMembers, 401, {headers: importer});
await call('GET', `/v1/operator/segment-snapshots/${uuid()}/members`, 404, {headers: operator});
const activationJob = await finishedJob(queuedActivationJob.id);
assert.equal(activationJob.state, 'completed');
assert.equal((await call('GET', `/v1/operator/activations/${activationJob.activation_id}`, 200, {headers: operator})).id, activationJob.activation_id);
await call('GET', audienceJob(uuid()), 404, {headers: operator});
await call('GET', audienceJob(snapshotJob.id), 401, {headers: importer});
await call('POST', `${audienceJob(snapshotJob.id)}/cancel`, 409, {headers: operator});
// The API's own workers may finish a new job before it can be cancelled, so a cancel that loses that race
// is retried with another job; call() records a status only once it matched.
let cancelled: any;
for (let tries = 0; tries < 5 && !cancelled; tries++) {
  const queued = await call('POST', snapshotJobs, 202, {headers: {...operator, 'Idempotency-Key': jobKey()}});
  try {
    cancelled = await call('POST', `${audienceJob(queued.id)}/cancel`, 200, {headers: operator});
  } catch {
    await finishedJob(queued.id);
  }
}
assert.deepEqual([cancelled?.state, cancelled?.reason], ['cancelled', 'cancelled_by_operator']);
await call('POST', `${audienceJob(uuid())}/cancel`, 404, {headers: operator});
await call('POST', `${audienceJob(snapshotJob.id)}/cancel`, 401, {headers: importer});
await call('GET', '/v1/operator/audience-jobs', 401, {headers: importer});
assert.ok((await call('GET', '/v1/operator/audience-jobs', 200, {headers: operator})).items.some((item: any) => item.id === snapshotJob.id));

// Match candidates: a source record is compared without disclosing values; anchors are not source records.
const matchCandidates = (id: string) => `/v1/operator/profiles/${id}/match-candidates`;
await call('GET', matchCandidates(linked.id), 401, {headers: importer});
await call('GET', matchCandidates(anchor.id), 404, {headers: operator});
await call('GET', `${matchCandidates(linked.id)}?x=1`, 400, {headers: operator});
const proposals = await call('GET', matchCandidates(linked.id), 200, {headers: operator});
assert.equal(proposals.source, 'importer');
// Grant matching, and operators who see the candidates, on two fixed signal paths (idempotently: the stack's
// database is reused) and review a real pair.
for (const path of ['email', 'family_name']) {
  if (!(await call('GET', attributeDefinitions, 200, {headers: operator})).items.some((item: any) => item.path === path)) {
    await call('POST', `${attributeDefinitions}/${path}`, 201, {headers: operator, body: {type: 'string'}});
  }
  // Merge into the current policy so other readers and sources keep their access.
  const policies = (await call('GET', `${attributeDefinitions}/${path}/access`, 200, {headers: operator})).items;
  const current = policies.at(-1) ?? {readers: [], sources: []};
  if (!current.readers.includes('matching') || !current.readers.includes('operator') || !current.sources.includes('importer')) {
    await call('POST', `${attributeDefinitions}/${path}/access`, 201, {headers: policies.length ? {...operator, 'If-Match': `"${policies.length}"`} : operator,
      body: {readers: [...new Set([...current.readers, 'matching', 'operator'])], sources: [...new Set([...current.sources, 'importer'])]}});
  }
}
const pairEmail = `pair-${hex().slice(0, 12)}@example.com`;
const pair: string[] = [];
for (const namespace of ['crm', 'erp']) {
  pair.push((await plainJSON(api, 'POST', '/v1/profiles', 201, {headers: {...importer, 'Idempotency-Key': uuid()},
    body: {set: {email: pairEmail, family_name: 'Contract'}, identifiers: [{namespace, value: `pair-${hex()}`}]}})).id as string);
}
const reviews = `/v1/operator/profiles/${pair[0]}/match-reviews`;
await call('POST', reviews, 401, {headers: importer, body: {candidate_profile_id: pair[1], decision: 'same_person'}});
await call('POST', reviews, 409, {headers: operator, body: {candidate_profile_id: linked.id, decision: 'same_person'}});
const recorded = await call('POST', reviews, 201, {headers: operator, body: {candidate_profile_id: pair[1], decision: 'same_person'}});
assert.equal(recorded.class, 'probable');
await call('GET', `/v1/operator/profiles/${pair[1]}/match-reviews`, 401, {headers: importer});
assert.equal((await call('GET', `/v1/operator/profiles/${pair[1]}/match-reviews`, 200, {headers: operator})).items[0].id, recorded.id);

// Unified customers (ADR 0018): each source keeps its own record, and a trusted identity key unites them,
// also when it is declared after the records arrive. Overlapping values are both kept and resolved per
// attribute. A profile ID alone grants another source nothing.
const consoleSource = bearer(sourceTokens.console);
const keyPath = '/v1/operator/identity-resolution-keys';
const keyValue = `C-${hex().slice(0, 12)}`;
const unified = (await plainJSON(api, 'POST', '/v1/profiles', 201, {headers: {...consoleSource, 'Idempotency-Key': uuid()},
  body: {set: {display_name: 'Synthetic unified'}, identifiers: [{namespace: 'crm', value: `u-${hex()}`}, {namespace: 'customer_number', value: keyValue}]}})).id as string;
await plainJSON(api, 'PATCH', `/v1/profiles/${unified}`, 403, {headers: {...importer, 'Idempotency-Key': uuid(), 'If-Match': '"1"'}, body: {set: {loyalty_points: '1'}}});
const shopRecord = (await plainJSON(api, 'POST', '/v1/profiles', 201, {headers: {...importer, 'Idempotency-Key': uuid()},
  body: {set: {display_name: 'Synthetic overlap', loyalty_points: '10'}, identifiers: [{namespace: 'shop', value: `s-${hex()}`}, {namespace: 'customer_number', value: keyValue}]}})).id as string;
assert.notEqual(shopRecord, unified);
await call('GET', keyPath, 401, {headers: importer});
await call('PUT', `${keyPath}/customer_number`, 401, {headers: importer, body: {sources: ['console', 'importer']}});
await call('PUT', `${keyPath}/customer_number`, 422, {headers: operator, body: {sources: ['console']}});
await call('PUT', `${keyPath}/customer_number`, 200, {headers: operator, body: {sources: ['console', 'importer']}});
assert.ok((await call('GET', keyPath, 200, {headers: operator})).items.some((k: any) => k.namespace === 'customer_number'));
// Operator reads disclose only governed attributes, so this scenario lets operators read both from both
// sources. The database persists between local runs, so existing definitions and policies are reused.
const discloseToOperator = async (path: string, sources: string[]) => {
  const definition = `${attributeDefinitions}/${path}`;
  const known = await fetch(api + definition, {headers: operator, redirect: 'error'});
  await known.arrayBuffer();
  if (known.status === 404) await call('POST', definition, 201, {headers: operator, body: {type: 'string'}});
  const revisions = (await call('GET', `${definition}/access`, 200, {headers: operator})).items;
  const latest = revisions.reduce((a: any, b: any) => (!a || b.revision > a.revision ? b : a), undefined);
  if (!latest) {
    await call('POST', `${definition}/access`, 201, {headers: operator, body: {readers: ['operator'], sources}});
  } else if (!latest.readers.includes('operator') || !sources.every(source => latest.sources.includes(source))) {
    await call('POST', `${definition}/access`, 201, {headers: {...operator, 'If-Match': `"${latest.revision}"`},
      body: {readers: [...new Set([...latest.readers, 'operator'])], sources: [...new Set([...latest.sources, ...sources])]}});
  }
};
await discloseToOperator('display_name', ['console', 'importer']);
await discloseToOperator('loyalty_points', ['console', 'importer']);
// The reconciler in the API process unites the existing records shortly after.
const customerOf = (id: string) => call('GET', `/v1/operator/profiles/${id}`, 200, {headers: operator});
let unifiedCustomer = await customerOf(shopRecord);
for (let attempt = 0; unifiedCustomer.id !== unified && attempt < 60; attempt++) {
  await Bun.sleep(500);
  unifiedCustomer = await customerOf(shopRecord);
}
assert.equal(unifiedCustomer.id, unified, 'the trusted key did not unite the records');
assert.deepEqual(unifiedCustomer.aliases, [shopRecord]);
assert.equal(unifiedCustomer.attributes.display_name, 'Synthetic unified');
assert.equal(unifiedCustomer.attributes.loyalty_points, '10');
assert.equal(unifiedCustomer.records.find((r: any) => r.id === shopRecord).attributes.display_name, 'Synthetic overlap');
assert.equal(unifiedCustomer.resolution.display_name.conflict, true);
assert.equal(unifiedCustomer.resolution.display_name.candidates[0].record, unified);
// A write to the unified ID reaches the source's own record.
const routed = await plainJSON(api, 'PATCH', `/v1/profiles/${unified}`, 200, {headers: {...importer, 'Idempotency-Key': uuid(), 'If-Match': '"1"'}, body: {set: {loyalty_points: '11'}}});
assert.equal(routed.id, shopRecord);
const resolutionPolicies = '/v1/operator/attribute-resolution-policies';
await call('GET', resolutionPolicies, 401, {headers: importer});
await call('PUT', `${resolutionPolicies}/display_name`, 401, {headers: importer, body: {strategy: 'most_recent'}});
await call('PUT', `${resolutionPolicies}/display_name`, 422, {headers: operator, body: {strategy: 'source_priority'}});
await call('PUT', `${resolutionPolicies}/display_name`, 200, {headers: operator, body: {strategy: 'source_priority', source_priority: ['importer', 'console']}});
assert.equal((await customerOf(unified)).attributes.display_name, 'Synthetic overlap');
assert.ok((await call('GET', resolutionPolicies, 200, {headers: operator})).items.some((p: any) => p.path === 'display_name'));
await call('DELETE', `${resolutionPolicies}/display_name`, 204, {headers: operator});
await call('DELETE', `${resolutionPolicies}/display_name`, 404, {headers: operator});
await call('GET', `/v1/operator/profiles/${unified}/identity`, 401, {headers: importer});
const identityHistory = await call('GET', `/v1/operator/profiles/${shopRecord}/identity`, 200, {headers: operator});
assert.equal(identityHistory.links.length, 1);
assert.ok(identityHistory.decisions.some((d: any) => d.action === 'canonical_changed' && d.profile_id === shopRecord));
// An identity reviewer's correction separates the records at once, for good.
const removal = `/v1/operator/profile-links/${identityHistory.links[0].id}/remove`;
await call('POST', removal, 401, {headers: importer, body: {reference: 'CONTRACT-1'}});
await call('POST', removal, 422, {headers: operator, body: {reference: 'not a reference'}});
assert.equal((await call('POST', removal, 200, {headers: operator, body: {reference: 'CONTRACT-1'}})).removal_reason, 'corrected');
await call('POST', removal, 409, {headers: operator, body: {reference: 'CONTRACT-1'}});
assert.equal((await customerOf(shopRecord)).id, shopRecord);
await call('DELETE', `${keyPath}/customer_number`, 401, {headers: importer});
await call('DELETE', `${keyPath}/customer_number`, 204, {headers: operator});
await call('DELETE', `${keyPath}/customer_number`, 404, {headers: operator});

// Processing restriction (GDPR Art. 18): reversible, audited, and enforced on source writes.
const restricted = pair[1];
const restriction = `/v1/operator/profiles/${restricted}/restriction`;
const reviewBy = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
await call('GET', restriction, 401, {headers: importer});
await call('GET', `/v1/operator/profiles/${uuid()}/restriction`, 404, {headers: operator});
assert.equal((await call('GET', restriction, 200, {headers: operator})).restricted, false);
await call('POST', restriction, 401, {headers: importer, body: {action: 'restrict', reason: 'legal_claims', review_by: reviewBy}});
await call('POST', restriction, 400, {headers: operator, body: {action: 'restrict', reason: 'legal_claims', review_by: reviewBy, note: 'x'}});
await call('POST', restriction, 415, {headers: operator, raw: 'action=restrict'});
await call('POST', restriction, 422, {headers: operator, body: {action: 'restrict', reason: 'because', review_by: reviewBy}});
await call('POST', restriction, 409, {headers: operator, body: {action: 'lift', reason: 'claim_resolved'}});
await call('POST', `/v1/operator/profiles/${uuid()}/restriction`, 404, {headers: operator, body: {action: 'restrict', reason: 'legal_claims', review_by: reviewBy}});
const restrictedNow = await call('POST', restriction, 200, {headers: operator, body: {action: 'restrict', reason: 'legal_claims', review_by: reviewBy}});
assert.equal(restrictedNow.restricted, true);
await plainJSON(api, 'PATCH', `/v1/profiles/${restricted}`, 409, {headers: {...importer, 'Idempotency-Key': uuid(), 'If-Match': '"1"'}, body: {set: {family_name: 'Changed'}}});
assert.equal((await call('POST', restriction, 200, {headers: operator, body: {action: 'lift', reason: 'claim_resolved'}})).decisions.length, 2);
await call('GET', '/v1/operator/restrictions/due', 401, {headers: importer});
// Legal holds (ADR 0003): read by privacy admins and audit readers, changed by privacy admins only.
await call('GET', '/v1/operator/legal-holds', 401, {headers: importer});
await call('POST', '/v1/operator/legal-holds', 401, {headers: importer, body: {scope: 'record'}});
await call('GET', '/v1/operator/legal-holds?x=1', 400, {headers: operator});
await call('GET', `/v1/operator/legal-holds/${uuid()}`, 404, {headers: operator});
assert.ok(Array.isArray((await call('GET', '/v1/operator/legal-holds?due=true', 200, {headers: operator})).items));
await call('POST', '/v1/operator/legal-holds', 422, {headers: operator, body: {scope: 'account', profile_id: uuid(), categories: ['eventing'],
  reason: 'litigation', legal_reference: 'CASE-1', review_by: '2099-01-01'}});
const heldRecord = await sourceRecord('crm');
const holdReview = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);
const hold = await call('POST', '/v1/operator/legal-holds', 201, {headers: operator, body: {scope: 'record', profile_id: heldRecord.id,
  categories: ['notifications', 'eventing'], reason: 'litigation', legal_reference: 'CASE-CONTRACT-1', review_by: holdReview}});
assert.equal(hold.status, 'requested');
// The development bearer is one actor, and a hold is approved by a different one: this run approves a
// request seeded under another requester.
await call('POST', `/v1/operator/legal-holds/${hold.id}/approve`, 403, {headers: operator});
const seeded = uuid();
await database`INSERT INTO legal_holds (id, scope, profile_id, categories, reason, legal_reference, review_by, requested_by)
  VALUES (${seeded}, 'record', ${heldRecord.id}, '{eventing}', 'litigation', 'CASE-CONTRACT-2', ${holdReview}, 'contract-requester')`;
assert.equal((await call('POST', `/v1/operator/legal-holds/${seeded}/approve`, 200, {headers: operator})).status, 'active');
await call('POST', `/v1/operator/legal-holds/${seeded}/approve`, 409, {headers: operator});
assert.equal((await call('GET', `/v1/operator/legal-holds/${hold.id}`, 200, {headers: operator})).legal_reference, 'CASE-CONTRACT-1');
await call('GET', `/v1/operator/legal-holds/${hold.id}`, 401, {headers: importer});
await call('POST', `/v1/operator/legal-holds/${hold.id}/release`, 422, {headers: operator, body: {reason: 'because'}});
for (const id of [hold.id, seeded]) {
  assert.equal((await call('POST', `/v1/operator/legal-holds/${id}/release`, 200, {headers: operator, body: {reason: 'request_withdrawn'}})).status, 'released');
}
await call('POST', `/v1/operator/legal-holds/${hold.id}/release`, 409, {headers: operator, body: {reason: 'request_withdrawn'}});
await call('GET', '/v1/operator/restrictions/due?x=1', 400, {headers: operator});
assert.ok(Array.isArray((await call('GET', '/v1/operator/restrictions/due', 200, {headers: operator})).items));

// Customer-owned preferences: versioned replacement by the session customer only.
const preferences = '/v1/customer/profile/preferences';
await call('GET', preferences, 401, {headers: operator});
const prefsBefore = await call('GET', preferences, 200, {headers: customer.native});
const firstWrite = prefsBefore.version === 0 ? {} : {'If-Match': `"${prefsBefore.version}"`};
await call('PUT', preferences, 422, {headers: {...customer.native, ...firstWrite}, body: {timezone: 'Mars/Olympus'}});
const prefsSaved = await call('PUT', preferences, 200, {headers: {...customer.native, ...firstWrite}, body: {display_name: 'Contract Customer', preferred_language: 'de-de', timezone: 'Europe/Berlin'}});
assert.equal(prefsSaved.preferred_language, 'de-DE');
await call('PUT', preferences, 428, {headers: customer.native, body: {timezone: 'UTC'}});
await call('PUT', preferences, 412, {headers: {...customer.native, 'If-Match': `"${prefsSaved.version + 1}"`}, body: {timezone: 'UTC'}});

// Source import reconciliation does not expose source payloads or mappings.
const operatorImports = '/v1/operator/imports';
const importedForReconciliation = await plainJSON(api, 'POST', '/v1/imports', 201, {headers: importer, body: {max_errors: 1}});
await call('GET', operatorImports, 401, {headers: importer});
const reconciledImports = await call('GET', operatorImports, 200, {headers: operator});
assert.ok(reconciledImports.items.some((item: any) => item.id === importedForReconciliation.id));
await call('GET', `${operatorImports}/${uuid()}`, 404, {headers: operator});
const reconciledImport = await call('GET', `${operatorImports}/${importedForReconciliation.id}`, 200, {headers: operator});
assert.equal(reconciledImport.resume_at, 1);
assert.deepEqual(reconciledImport.quarantine, []);

// Operator writes are audited without bodies; the development bearer is recorded as such.
await call('GET', '/v1/operator/audit', 401, {headers: importer});
const auditTrail = await call('GET', '/v1/operator/audit', 200, {headers: operator});
assert.ok(auditTrail.items.some((entry: any) => entry.actor === 'development-bearer' && entry.method === 'POST'));

// OAuth applications in Hydra (ADR 0012): registration policy, secret once, list without secrets, delete.
const applications = '/v1/operator/applications';
await call('GET', applications, 401, {headers: importer});
await call('POST', applications, 422, {headers: operator, body: {name: 'Bad', type: 'public', redirect_uris: ['http://example.test/cb'], scopes: ['openid']}});
const confidential = await call('POST', applications, 201, {headers: operator,
  body: {name: 'Contract App', type: 'confidential', redirect_uris: ['https://app.example.test/callback'], post_logout_redirect_uris: ['https://app.example.test/signed-out'], scopes: ['openid', 'profile.read']}});
assert.ok(confidential.client_secret, 'a confidential application receives its secret once');
assert.deepEqual(confidential.post_logout_redirect_uris, ['https://app.example.test/signed-out']);
const registeredApps = await call('GET', applications, 200, {headers: operator});
assert.ok(registeredApps.items.some((item: any) => item.client_id === confidential.client_id && item.client_secret === undefined));
// Which secret Hydra accepts, asked at its token endpoint with an unusable code: 401 invalid_client for a
// wrong secret, 400 invalid_grant once the client authenticated.
const hydraAccepts = async (secret: string) => {
  const response = await fetch('http://hydra:4444/oauth2/token', {method: 'POST', redirect: 'error', keepalive: false,
    headers: {'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${btoa(`${encodeURIComponent(confidential.client_id)}:${encodeURIComponent(secret)}`)}`},
    body: new URLSearchParams({grant_type: 'authorization_code', code: 'contract-unusable-code', redirect_uri: 'https://app.example.test/callback'})});
  await response.arrayBuffer();
  assert.ok(response.status === 400 || response.status === 401, `token endpoint answered ${response.status}`);
  return response.status === 400;
};
assert.ok(await hydraAccepts(confidential.client_secret), 'the registered secret authenticates');
assert.ok(!(await hydraAccepts('not-the-secret')), 'a wrong secret is refused');
// An update replaces the registration but keeps the secret; the type cannot change.
const appPath = `${applications}/${confidential.client_id}`;
const appUpdate = {name: 'Contract App EU', type: 'confidential', redirect_uris: ['https://app.example.test/callback', 'https://app.example.test/second'],
  post_logout_redirect_uris: ['https://app.example.test/goodbye'], scopes: ['openid', 'profile.read', 'offline_access'],
  access_token_lifetime: 900, refresh_token_lifetime: 86400};
await call('PUT', appPath, 401, {headers: importer, body: appUpdate});
await call('PUT', appPath, 422, {headers: operator, body: {...appUpdate, type: 'public'}});
await call('PUT', appPath, 422, {headers: operator, body: {...appUpdate, post_logout_redirect_uris: ['https://other.example.test/bye']}});
await call('PUT', `${applications}/contract-unknown-app`, 404, {headers: operator, body: appUpdate});
const updatedApp = await call('PUT', appPath, 200, {headers: operator, body: appUpdate});
assert.equal(updatedApp.name, 'Contract App EU');
assert.equal(updatedApp.client_secret, undefined);
assert.deepEqual(updatedApp.redirect_uris, appUpdate.redirect_uris);
assert.deepEqual(updatedApp.post_logout_redirect_uris, appUpdate.post_logout_redirect_uris);
assert.equal(updatedApp.access_token_lifetime, 900, 'Hydra stored the access token lifetime');
assert.equal(updatedApp.refresh_token_lifetime, 86400, 'Hydra stored the refresh token lifetime');
await call('PUT', appPath, 422, {headers: operator, body: {...appUpdate, access_token_lifetime: 7200}});
// Hydra stored the lifetimes, not only echoed them, and an update without them restores the defaults.
const storedApp = (await call('GET', applications, 200, {headers: operator})).items.find((item: any) => item.client_id === confidential.client_id);
assert.equal(storedApp.access_token_lifetime, 900);
assert.equal(storedApp.refresh_token_lifetime, 86400);
const {access_token_lifetime: _a, refresh_token_lifetime: _r, ...withoutLifetimes} = appUpdate;
await call('PUT', appPath, 200, {headers: operator, body: withoutLifetimes});
const defaultedApp = (await call('GET', applications, 200, {headers: operator})).items.find((item: any) => item.client_id === confidential.client_id);
assert.equal(defaultedApp.access_token_lifetime, undefined, 'an omitted access token lifetime was not reset');
assert.equal(defaultedApp.refresh_token_lifetime, undefined, 'an omitted refresh token lifetime was not reset');
await call('PUT', appPath, 200, {headers: operator, body: appUpdate});
assert.ok((await call('GET', applications, 200, {headers: operator})).items.some((item: any) =>
  item.client_id === confidential.client_id && item.post_logout_redirect_uris.includes('https://app.example.test/goodbye')), 'Hydra stored the post-logout URI');
assert.equal(updatedApp.created_at, confidential.created_at, 'an update keeps the registration time');
assert.ok(await hydraAccepts(confidential.client_secret), 'an update kept the secret');
// A rotation returns a new secret once; Hydra refuses the old one at once.
const rotatedApp = await call('POST', `${appPath}/secret`, 200, {headers: operator});
assert.ok(rotatedApp.client_secret && rotatedApp.client_secret !== confidential.client_secret);
assert.equal(rotatedApp.name, 'Contract App EU');
assert.deepEqual(rotatedApp.redirect_uris, appUpdate.redirect_uris, 'a rotation changes only the secret');
assert.equal(rotatedApp.created_at, confidential.created_at, 'a rotation keeps the registration time');
assert.ok(await hydraAccepts(rotatedApp.client_secret), 'the rotated secret authenticates');
assert.ok(!(await hydraAccepts(confidential.client_secret)), 'the old secret stopped working');
await call('POST', `${applications}/contract-unknown-app/secret`, 404, {headers: operator});
const publicApp = await call('POST', applications, 201, {headers: operator,
  body: {name: 'Contract SPA', type: 'public', redirect_uris: ['http://127.0.0.1:5173/callback'], scopes: ['openid']}});
await call('POST', `${applications}/${publicApp.client_id}/secret`, 409, {headers: operator});
await call('DELETE', `${applications}/${publicApp.client_id}`, 204, {headers: operator});
await call('DELETE', `${applications}/${confidential.client_id}`, 204, {headers: operator});
await call('DELETE', `${applications}/${confidential.client_id}`, 404, {headers: operator});

// Every operation must have every documented success and at least one documented error checked live.
for (const entry of operations.values()) {
  for (const method of ['get', 'put', 'post', 'delete', 'patch']) {
    const operation = entry.operations[method];
    if (!operation) continue;
    const seen = exercised.get(operation.operationId) ?? new Set<number>();
    for (const status of Object.keys(operation.responses).map(Number).filter(code => code < 400)) {
      assert.ok(seen.has(status), `${operation.operationId}: success ${status} was not exercised`);
    }
    assert.ok([...seen].some(code => code >= 400), `${operation.operationId}: no error response was exercised`);
  }
}
await database.close();
// The development API allows 600 requests a minute in all. Steps that follow on the same stack, such as
// the browser checks, must not inherit a window this run nearly used up, so a busy run waits it out.
if (requestTimes.filter(time => Date.now() - time < 60_000).length > 300) {
  await new Promise(resolve => setTimeout(resolve, 61_000));
}
console.log('PASS: every customer, linking and operator operation matched its live contract');
