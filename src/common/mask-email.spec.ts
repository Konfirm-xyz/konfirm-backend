import { maskEmail } from './mask-email';

describe('maskEmail', () => {
  it('keeps first char and domain', () => {
    expect(maskEmail('alice@example.com')).toBe('a***@example.com');
  });
  it('handles malformed and empty input', () => {
    expect(maskEmail('nope')).toBe('***');
    expect(maskEmail('')).toBe('');
    expect(maskEmail(null)).toBe('');
  });
});
