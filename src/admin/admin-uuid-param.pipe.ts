import { ParseUUIDPipe } from '@nestjs/common';

/** Rejects a malformed UUID path param with 400 instead of letting Postgres 22P02 surface as a 500. */
export const uuidParamPipe = new ParseUUIDPipe();
