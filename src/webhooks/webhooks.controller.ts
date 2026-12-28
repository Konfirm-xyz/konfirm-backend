import { Body, Controller, Delete, Get, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBody, ApiCookieAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { ZodValidationPipe } from '../zod-validation.pipe';
import { AuthedRequest, AuthGuard } from '../auth/auth.guard';
import { zodBody } from '../common/zod-to-openapi';
import { WebhooksService } from './webhooks.service';
import { assertAccountOwner } from '../auth/auth.service';
import { checkWebhookUrlSyntax } from '../common/ssrf-guard';

// https only: a webhook body carries payment amounts and payer addresses, and
// the HMAC secret is replayed on every delivery — over plain http both are
// readable by anyone on the path. Private, loopback and metadata addresses
// are refused (the server must not be usable to reach its own network);
// localhost is allowed only in development/test so a merchant can develop
// against a local receiver.
export const webhookUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .url()
  .superRefine((value, ctx) => {
    const problem = checkWebhookUrlSyntax(value);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });

const configureWebhookSchema = z.object({
  url: webhookUrlSchema,
  // Omitted on first configure: the server generates one and returns it once.
  secret: z.string().min(16).max(256).optional(),
  enabled: z.boolean().optional(),
  rotate_secret: z.boolean().optional(),
});

@ApiTags('Webhooks')
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Get()
  @UseGuards(AuthGuard)
  @ApiCookieAuth('merchant-session')
  @ApiOperation({
    summary: "Get the authenticated merchant's webhook configuration",
    description: 'Returns the configured endpoint, or null. The signing secret is never returned by reads.',
  })
  @ApiResponse({ status: 200, description: 'Webhook configuration or null.' })
  @ApiResponse({ status: 401, description: 'Not authenticated.' })
  @ApiResponse({ status: 403, description: 'Team members other than the owner cannot manage webhooks.' })
  get(@Req() req: AuthedRequest) {
    // Webhook config controls where payment data and the signing secret go:
    // account-owner only, not staff.
    assertAccountOwner(req.merchant);
    return this.webhooks.get(req.merchant.id);
  }

  @Post()
  @HttpCode(200)
  @UseGuards(AuthGuard)
  @ApiCookieAuth('merchant-session')
  @ApiOperation({
    summary: 'Configure the webhook endpoint',
    description:
      'Creates or replaces the merchant\'s single webhook endpoint. ' +
      'Omit `secret` to have one generated. The secret is returned in this response only — ' +
      'store it to verify the `x-konfirm-signature` header on deliveries. ' +
      'Events fired: payment.paid, payment.held, payment.disputed.',
  })
  @ApiBody(zodBody(configureWebhookSchema, 'Configure webhook'))
  @ApiResponse({ status: 200, description: 'Saved configuration, including the signing secret.' })
  @ApiResponse({ status: 400, description: 'Invalid request body.' })
  @ApiResponse({ status: 401, description: 'Not authenticated.' })
  @ApiResponse({ status: 403, description: 'Team members other than the owner cannot manage webhooks.' })
  configure(
    @Body(new ZodValidationPipe(configureWebhookSchema)) body: z.infer<typeof configureWebhookSchema>,
    @Req() req: AuthedRequest,
  ) {
    assertAccountOwner(req.merchant);
    return this.webhooks.upsert(req.merchant.id, body);
  }

  @Post('rotate-secret')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  @ApiCookieAuth('merchant-session')
  @ApiOperation({
    summary: 'Rotate the webhook signing secret',
    description: 'Generates and stores a new signing secret, returning it once in the response.',
  })
  @ApiResponse({ status: 200, description: 'Updated configuration with the new signing secret.' })
  @ApiResponse({ status: 401, description: 'Not authenticated.' })
  @ApiResponse({ status: 403, description: 'Team members other than the owner cannot manage webhooks.' })
  @ApiResponse({ status: 404, description: 'No webhook configured.' })
  rotateSecret(@Req() req: AuthedRequest) {
    assertAccountOwner(req.merchant);
    return this.webhooks.rotateSecret(req.merchant.id);
  }

  @Delete()
  @UseGuards(AuthGuard)
  @ApiCookieAuth('merchant-session')
  @ApiOperation({ summary: 'Remove the webhook endpoint', description: 'Stops all future deliveries.' })
  @ApiResponse({ status: 200, description: 'Removed. Returns { ok: true }.' })
  @ApiResponse({ status: 401, description: 'Not authenticated.' })
  @ApiResponse({ status: 403, description: 'Team members other than the owner cannot manage webhooks.' })
  @ApiResponse({ status: 404, description: 'No webhook configured.' })
  async remove(@Req() req: AuthedRequest) {
    assertAccountOwner(req.merchant);
    await this.webhooks.remove(req.merchant.id);
    return { ok: true };
  }
}
