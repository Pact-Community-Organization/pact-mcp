/**
 * Loads the built server, runs each of the six tools that build a
 * transaction with @kadena/client up to the network call, and prints which
 * third-party packages ended up in the process.
 *
 * Run as its own process by tests/security/unreachable-advisory.test.ts, so
 * that nothing a test runner loaded is counted.
 */
import Module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist');
const load = (file) => import(pathToFileURL(path.join(dist, file)).href);

// ESM resolutions, where this Node can report them (22.15+). CommonJS
// packages are read from the module cache below, on every version.
const resolved = [];
if (typeof Module.registerHooks === 'function') {
  Module.registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      resolved.push(result.url);
      return result;
    }
  });
}

const { buildMcpServerWithClient } = await load('server.js');
const { createChainwebClient } = await load('client/fetch.js');

// Every tool that builds a transaction with @kadena/client — all six.
const builders = {
  local: (await load('tools/local.js')).createLocalTool,
  deployModule: (await load('tools/deploy-module.js')).createDeployModuleTool,
  continuePact: (await load('tools/continue-pact.js')).createContinuePactTool,
  readTable: (await load('tools/read-table.js')).createReadTableTool,
  keys: (await load('tools/keys.js')).createKeysTool,
  principalNamespace: (await load('tools/principal-namespace.js'))
    .createPrincipalNamespaceTool
};

// Nothing listens on port 9: each call builds its transaction, then fails
// to connect. Building is the part that could pull in signing code.
const client = createChainwebClient({
  baseUrl: 'http://localhost:9',
  networkId: 'development',
  allowedOrigins: ['http://localhost:9']
});
buildMcpServerWithClient(client);
const key = 'a'.repeat(64);
const calls = {
  local: {
    chainId: '0',
    code: '(+ 1 2)',
    preflight: true,
    signers: [{ publicKey: key, capabilities: [{ name: 'coin.GAS', args: [] }] }]
  },
  deployModule: {
    chainId: '0',
    module: { code: '(module m G (defcap G () true))' },
    signerKey: key
  },
  continuePact: { pactId: 'p', step: 1, targetChainId: '1', signerKey: key },
  readTable: { chainId: '0', module: 'coin', table: 'coin-table', key: 'k' },
  keys: { chainId: '0', module: 'coin', table: 'coin-table' },
  principalNamespace: { chainId: '0', keyset: { keys: [key] } }
};

// A call must get as far as the network. One that stops earlier — refused
// input, a renamed export — built nothing, and a probe that built nothing
// proves nothing.
const reached = [];
for (const [name, args] of Object.entries(calls)) {
  try {
    await builders[name]({ client })(args);
    throw new Error(`${name}: expected a connection failure, got a result`);
  } catch (error) {
    if (error?.code !== 'NETWORK_REQUEST_FAILED') {
      process.stderr.write(`${name} did not reach the network: ${error?.message ?? error}\n`);
      process.exit(2);
    }
    reached.push(name);
  }
}

const files = [
  ...Object.keys(Module._cache),
  ...resolved.filter((u) => u.startsWith('file:')).map((u) => fileURLToPath(u))
];
const packages = new Set();
for (const file of files) {
  const at = file.lastIndexOf('/node_modules/');
  if (at === -1) continue;
  const parts = file.slice(at + '/node_modules/'.length).split('/');
  packages.add(parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]);
}
process.stdout.write(JSON.stringify({ packages: [...packages].sort(), reached }));
