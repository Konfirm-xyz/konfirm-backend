import { execFileSync } from 'node:child_process';
import { StrKey } from '@stellar/stellar-sdk';

// Tripwire: no valid Stellar secret seed may be committed, testnet or not.
// Invalid look-alike fixtures (bad checksum) are allowed.
describe('repository hygiene', () => {
  it('contains no valid Stellar secret seeds in tracked files', () => {
    let out = '';
    try {
      out = execFileSync('git', ['grep', '-nIoE', 'S[A-Z2-7]{55}', '--', '.'], { cwd: `${__dirname}/..`, encoding: 'utf8' });
    } catch (err) {
      // git grep exits 1 when nothing matches.
      if ((err as { status?: number }).status !== 1) throw err;
    }
    const offenders = out
      .split('\n')
      .filter(Boolean)
      .filter((line) => StrKey.isValidEd25519SecretSeed(line.slice(line.lastIndexOf(':') + 1)))
      .map((line) => line.slice(0, line.lastIndexOf(':'))); // location only, never the value
    expect(offenders).toEqual([]);
  });
});
