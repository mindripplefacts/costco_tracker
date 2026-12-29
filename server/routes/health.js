import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8'));

export function getProcessorDisclosure() {
  const mode = (process.env.RECEIPT_EXTRACTOR || 'gemini').toLowerCase();
  if (mode === 'openrouter') {
    return {
      extractor: 'openrouter',
      imageExtractorReady: Boolean(process.env.OPENROUTER_API_KEY),
      processorName: 'OpenRouter (zero-data-retention mode)',
      trainingNotice: 'Configured with no-training and zero-data-retention routing.',
    };
  }
  const hasPaidFlag = process.env.GEMINI_PAID_TIER === 'true';
  return {
    extractor: 'gemini',
    imageExtractorReady: Boolean(process.env.GEMINI_API_KEY),
    processorName: hasPaidFlag ? 'Google Gemini API (paid no-training tier)' : 'Google Gemini API',
    trainingNotice: hasPaidFlag
      ? 'Paid tier requests are not used to improve models.'
      : 'If using a free-tier key, avoid uploading unredacted private info — cover or crop out personal details first, or use Paste/Type mode.',
  };
}

export const healthRouter = Router();

healthRouter.get('/', (_req, res) => {
  const proc = getProcessorDisclosure();
  res.json({
    ok: true,
    version: pkg.version,
    extractor: proc.extractor,
    imageExtractorReady: proc.imageExtractorReady,
    processorName: proc.processorName,
    trainingNotice: proc.trainingNotice,
  });
});
