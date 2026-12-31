import { assertNetworkReady, missingForNetwork, resolveStellarNetwork } from './stellar-network';

const ACCOUNT = 'GAEMG5TVLEIQYCY3XB4EJT742DIE3FQO53RSESSYJQUZIWZOJQIZATJS';
const CONTRACT = 'CCDMRUZ2JSP7LKGKE7MGOTLKM26IMX6OYJBD7XQHZPKFZMXKOZ32OZ7A';
const VALID: Record<string, string> = {
  USDC_ISSUER: ACCOUNT,
  EURC_ISSUER: ACCOUNT,
  USDC_SAC_ID: CONTRACT,
  X402_USDC_ADDRESS: CONTRACT,
  COMPLIANCE_CONTRACT_ID: CONTRACT,
  PAYMENT_CONTRACT_ID: CONTRACT,
  TREASURY_CONTRACT_ID: CONTRACT,
  CHANNEL_CONTRACT_ID: CONTRACT,
  DEPLOYER_ADDRESS: ACCOUNT,
  FACILITATOR_ADDRESS: ACCOUNT,
  TREASURY_SIGNERS: ACCOUNT,
  PLATFORM_FEE_ADDRESS: ACCOUNT,
};

describe('stellar network config', () => {
  it('defaults to testnet', () => {
    expect(resolveStellarNetwork({})).toBe('testnet');
  });

  it('accepts exactly testnet or mainnet', () => {
    expect(resolveStellarNetwork({ STELLAR_NETWORK: 'mainnet' })).toBe('mainnet');
    expect(() => resolveStellarNetwork({ STELLAR_NETWORK: 'futurenet' })).toThrow(/must be "testnet" or "mainnet"/);
  });

  it('refuses mainnet, naming every identifier that has no testnet default', () => {
    expect(() => assertNetworkReady('mainnet', {})).toThrow(/USDC_ISSUER.*COMPLIANCE_CONTRACT_ID.*DEPLOYER_ADDRESS/s);
  });

  it('allows mainnet once every identifier is set explicitly', () => {
    const env = Object.fromEntries(missingForNetwork('mainnet', {}).map((name) => [name, VALID[name] ?? 'X']));
    expect(missingForNetwork('mainnet', env)).toEqual([]);
    expect(() => assertNetworkReady('mainnet', env)).not.toThrow();
  });

  it('rejects a contract ID that is a G... account strkey, naming the variable', () => {
    expect(() => assertNetworkReady('testnet', { USDC_SAC_ID: ACCOUNT })).toThrow(/USDC_SAC_ID/);
  });

  it('rejects a garbage contract ID, naming the variable', () => {
    expect(() => assertNetworkReady('testnet', { PAYMENT_CONTRACT_ID: 'not-a-strkey' })).toThrow(/PAYMENT_CONTRACT_ID/);
  });

  it('rejects an account variable set to a C... contract strkey', () => {
    expect(() => assertNetworkReady('testnet', { USDC_ISSUER: CONTRACT })).toThrow(/USDC_ISSUER/);
  });

  it('rejects malformed testnet overrides for every checked identifier', () => {
    for (const name of [
      'USDC_ISSUER',
      'EURC_ISSUER',
      'USDC_SAC_ID',
      'X402_USDC_ADDRESS',
      'COMPLIANCE_CONTRACT_ID',
      'PAYMENT_CONTRACT_ID',
      'TREASURY_CONTRACT_ID',
      'CHANNEL_CONTRACT_ID',
    ]) {
      expect(() => assertNetworkReady('testnet', { [name]: 'garbage' })).toThrow(new RegExp(name));
    }
  });

  it('allows testnet with no extra configuration', () => {
    expect(() => assertNetworkReady('testnet', {})).not.toThrow();
  });

  it('rejects a malformed PLATFORM_FEE_ADDRESS, naming the variable', () => {
    expect(() => assertNetworkReady('testnet', { PLATFORM_FEE_ADDRESS: 'GABC' })).toThrow(/PLATFORM_FEE_ADDRESS/);
  });

  it('rejects a PLATFORM_FEE_ADDRESS that is a C... contract strkey', () => {
    expect(() => assertNetworkReady('testnet', { PLATFORM_FEE_ADDRESS: CONTRACT })).toThrow(/PLATFORM_FEE_ADDRESS/);
  });

  it('requires PLATFORM_FEE_ADDRESS on mainnet', () => {
    const env = Object.fromEntries(missingForNetwork('mainnet', {}).filter((n) => n !== 'PLATFORM_FEE_ADDRESS').map((name) => [name, VALID[name] ?? 'X']));
    expect(missingForNetwork('mainnet', env)).toEqual(['PLATFORM_FEE_ADDRESS']);
    expect(() => assertNetworkReady('mainnet', env)).toThrow(/PLATFORM_FEE_ADDRESS/);
  });

  it('rejects a malformed TREASURY_SIGNERS entry, naming the variable and value', () => {
    const bad = 'GBAD123';
    expect(() => assertNetworkReady('testnet', { TREASURY_SIGNERS: `${ACCOUNT},${bad}` })).toThrow(new RegExp(`TREASURY_SIGNERS="${bad}"`));
  });

  it('accepts a valid multi-entry TREASURY_SIGNERS list', () => {
    expect(() => assertNetworkReady('testnet', { TREASURY_SIGNERS: `${ACCOUNT}, ${ACCOUNT}` })).not.toThrow();
  });
});

describe('Horizon and RPC URLs from the environment', () => {
  const load = (env: Record<string, string>) => {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
      let mod: typeof import('./stellar-network') | undefined;
      jest.isolateModules(() => {
        mod = require('./stellar-network');
      });
      return mod!;
    } finally {
      process.env = saved;
    }
  };

  it('treats an empty HORIZON_URL / SOROBAN_RPC_URL (as copied from .env.example) as unset', () => {
    const mod = load({ STELLAR_NETWORK: 'testnet', HORIZON_URL: '', SOROBAN_RPC_URL: '' });
    expect(mod.HORIZON_URL).toBe('https://horizon-testnet.stellar.org');
    expect(mod.RPC_URL).toMatch(/^https:\/\//);
  });

  it('still honours an explicit override', () => {
    const mod = load({ STELLAR_NETWORK: 'testnet', HORIZON_URL: 'https://example.test', SOROBAN_RPC_URL: 'https://rpc.example.test' });
    expect(mod.HORIZON_URL).toBe('https://example.test');
    expect(mod.RPC_URL).toBe('https://rpc.example.test');
  });
});
