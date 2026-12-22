import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from './zod-validation.pipe';

describe('ZodValidationPipe', () => {
  const schema = z.object({
    name: z.string(),
    age: z.number().int().positive(),
  });

  it('returns the parsed value for valid input', () => {
    const pipe = new ZodValidationPipe(schema);
    const result = pipe.transform({ name: 'Ada', age: 36 });
    expect(result).toEqual({ name: 'Ada', age: 36 });
  });

  it('throws a 400 BadRequestException with a string message for invalid input', () => {
    const pipe = new ZodValidationPipe(schema);
    let caught: unknown;
    try {
      pipe.transform({ name: 'Ada', age: -1 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    const response = (caught as BadRequestException).getResponse();
    expect(typeof response).toBe('object');
    expect(typeof (response as { message?: unknown }).message).toBe('string');
    expect((response as { message: string }).message).toContain('age');
  });
});
