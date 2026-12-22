# Note to maintainers: #441 (confirm-email token in request logs)

`GET /auth/confirm-email?token=...` is logged with its full URL by pino-http
(`src/app.module.ts` only redacts cookie/authorization headers).

Open PR #567 already adds `serializeReq` / `redactTokenFromUrl`
(`src/observability/pino-serializers.ts`), which masks any `token=` query
parameter in `req.url` and `req.query` and is wired in as
`pinoHttp.serializers.req`. That covers `/auth/confirm-email?token=...`
generically, so no second serializer is added here to avoid a conflicting
change in `app.module.ts`.

Once #567 merges, verify with a request to `/auth/confirm-email?token=abc`
that the log shows `token=[redacted]`, and add a spec case for that route in
`src/observability/pino-serializers.spec.ts`. If #567 is not merged, #441
remains open.
