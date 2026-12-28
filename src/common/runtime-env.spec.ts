import { isDevOrTest } from './runtime-env';

describe('isDevOrTest', () => {
  it.each(['development', 'test'])('%s is a dev/test runtime', (v) => expect(isDevOrTest({ NODE_ENV: v } as NodeJS.ProcessEnv)).toBe(true));
  it.each([undefined, '', 'production', 'staging', 'Development', ' development', 'dev'])('%p is treated as production', (v) =>
    expect(isDevOrTest((v === undefined ? {} : { NODE_ENV: v }) as NodeJS.ProcessEnv)).toBe(false),
  );
});
