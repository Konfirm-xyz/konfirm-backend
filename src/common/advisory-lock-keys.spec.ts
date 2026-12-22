import * as keys from './advisory-lock-keys';

describe('advisory-lock-keys', () => {
  it('exports only distinct numeric keys', () => {
    const values = Object.values(keys);
    expect(values.length).toBeGreaterThan(0);
    values.forEach((v) => expect(typeof v).toBe('number'));
    expect(new Set(values).size).toBe(values.length);
  });
});
