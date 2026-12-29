import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { logEvent } from '../logger.js';
import { runDailyPriceCheck } from '../services/priceCheckJob.js';

export const jobsRouter = Router();

const CheckPricesBodySchema = z
  .object({
    dryRun: z.boolean().optional().default(false),
    maxItems: z.number().int().min(0).max(500).optional(),
  })
  .strict();

function verifyCronSecret(req, res, next) {
  const configured = process.env.CRON_SECRET;
  if (!configured || configured.length < 16) {
    return res.status(503).json({
      error: 'Job runner is not configured.',
      code: 'CRON_NOT_CONFIGURED',
    });
  }
  const provided = req.headers['x-cron-secret'];
  if (typeof provided !== 'string' || !provided) {
    return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
  }
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(configured, 'utf8').digest();
  if (!crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
  }
  return next();
}

jobsRouter.post('/check-prices', verifyCronSecret, async (req, res) => {
  const parsed = CheckPricesBodySchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({
      error: parsed.error.issues[0]?.message || 'Invalid job options',
      code: 'VALIDATION_ERROR',
    });
  }
  try {
    const stats = await runDailyPriceCheck({
      dryRun: parsed.data.dryRun,
      maxItemsOverride: parsed.data.maxItems ?? null,
    });
    return res.json({ ok: true, stats });
  } catch (err) {
    logEvent('ERROR', 'check_prices_job_failed', {
      requestId: req.requestId,
      errorCode: err?.code || String(err?.message || 'unknown').slice(0, 48),
    });
    return res.status(500).json({ error: 'Price check job failed', code: 'JOB_FAILED' });
  }
});
