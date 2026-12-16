import { approvedContentRouter } from './routes/approvedContent.js';
import { adminContentReviewRouter } from './routes/contentReview.js';
import { creatorContentRouter } from './routes/creatorContent.js';
import { organizerGeographyRouter } from './routes/organizerGeography.js';
import { organizerLocalTemplatesRouter, huntLocalTemplateRouter } from './routes/organizerLocalTemplates.js';
import { localityProposalsRouter, adminLocalityProposalsRouter } from './routes/localityProposals.js';
import { geographyRouter } from './routes/geography.js';
import { creatorUniversalLibraryRouter } from './routes/creatorUniversalLibrary.js';
import cors from 'cors';
import express, { type ErrorRequestHandler } from 'express';
import swaggerUi from 'swagger-ui-express';
import { environment } from './config/environment.js';
import { swaggerSpec } from './lib/swagger.js';
import { healthRouter } from './routes/health.js';
import { authRouter } from './routes/auth.js';
import { organizationsRouter } from './routes/organizations.js';
import { huntsRouter } from './routes/hunts.js';
import { huntTemplatesRouter } from './routes/huntTemplates.js';
import { huntOptionsRouter } from './routes/huntOptions.js';
import { participantAccessRouter } from './routes/participantAccess.js';
import { huntAccessRouter } from './routes/huntAccess.js';
import { rewardOptionsRouter } from './routes/rewardOptions.js';
import { huntRewardsRouter } from './routes/huntRewards.js';
import { adminPrizesRouter, huntResultsRouter, prizesRouter } from './routes/prizes.js';
import { organizerApplicationsRouter } from './routes/organizerApplications.js';
import { creatorApplicationsRouter } from './routes/creatorApplications.js';
import { adminUsersRouter } from './routes/adminUsers.js';
import { meRouter } from './routes/me.js';
import { creatorTemplatesRouter } from './routes/creatorTemplates.js';
import { creatorImagesRouter, imagesRouter } from './routes/templateImages.js';
import { adminTemplateEligibilityRouter } from './routes/adminTemplateEligibility.js';
import { adminTemplateReviewsRouter } from './routes/adminTemplateReviews.js';
import { huntOperationsRouter } from './routes/huntOperations.js';
import { adminOperationsRouter } from './routes/adminOperations.js';
import { adminHuntsRouter } from './routes/adminHunts.js';
import { adminCustomHuntRequestsRouter, creatorCustomHuntRequestsRouter, customHuntRequestsRouter } from './routes/customHuntRequests.js';
import { independentOrganizerRouter } from './routes/independentOrganizer.js';
import { auditTrail } from './middleware/auditTrail.js';

import { readAbuseProtectionConfig, type AbuseProtectionConfig } from './config/abuseProtection.js';
import { createAbuseProtection } from './middleware/abuseProtection.js';

interface CreateAppOptions {
  abuseProtection?: AbuseProtectionConfig;
  abuseClock?: () => number;
  includeErrorProbe?: boolean;
}

export const createApp = (options: CreateAppOptions = {}) => {
  const app = express();

  const abuseConfig = options.abuseProtection ?? readAbuseProtectionConfig();
  app.set('trust proxy', abuseConfig.trustedProxies.length ? abuseConfig.trustedProxies : false);
  const abuse = createAbuseProtection(abuseConfig, options.abuseClock);
  app.locals.stopAbuseProtection = abuse.stop;
  if (environment.webOrigin) {
    app.use(cors({ origin: environment.webOrigin }));
  }

  app.use(abuse.middleware);
  app.use(express.json());
  app.use(abuse.accountMiddleware);
  app.use(auditTrail);

  app.get('/', (_request, response) => {
    response.status(200).json({
      name: 'Tedix Hunt API',
      status: 'ok',
      docs: '/api/docs',
    });
  });

  app.use('/health', healthRouter);
  app.use('/api/health', healthRouter);

  app.get('/api/ping', (_request, response) => {
    response.status(200).json({ pong: true, timestamp: new Date().toISOString() });
  });

  app.use('/api/geography/locality-proposals', localityProposalsRouter);
  app.use('/api/admin/locality-proposals', adminLocalityProposalsRouter);
  app.use('/api/geography', geographyRouter);
  app.use('/api/auth/independent-organizer', independentOrganizerRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/me', meRouter);
  app.use('/api/admin/users', adminUsersRouter);
  app.use('/api/admin/custom-hunt-requests', adminCustomHuntRequestsRouter);
  app.use('/api/admin/hunts', adminHuntsRouter);
  app.use('/api/admin', adminPrizesRouter);
  app.use('/api/admin', adminOperationsRouter);
  app.use('/api/admin/templates/review', adminTemplateReviewsRouter);
  app.use('/api/admin/templates', adminTemplateEligibilityRouter);
  app.use('/api/organizer-applications', organizerApplicationsRouter);
  app.use('/api/creator-applications', creatorApplicationsRouter);
  app.use('/api/creator/content/approved', approvedContentRouter);
  app.use('/api/creator/content', creatorContentRouter);
  app.use('/api/admin/content/review', adminContentReviewRouter);
  app.use('/api/creator/templates', creatorTemplatesRouter);
  app.use('/api/creator/images', creatorImagesRouter);
  app.use('/api/images', imagesRouter);
  app.use('/api/creator/custom-requests', creatorCustomHuntRequestsRouter);
  app.use('/api/creator/universal-library', creatorUniversalLibraryRouter);
  app.use('/api/organizations', organizationsRouter);
  app.use('/api/custom-hunt-requests', customHuntRequestsRouter);
  app.use('/api/hunt-templates', huntTemplatesRouter);
  app.use('/api/hunt-options', huntOptionsRouter);
  app.use('/api/hunt-access', huntAccessRouter);
  app.use('/api/reward-options', rewardOptionsRouter);
  app.use('/api/hunts/:id/rewards', huntRewardsRouter);
  app.use('/api/prizes', prizesRouter);
  app.use('/api/hunts/:id/results', huntResultsRouter);
  app.use('/api/organizer/geography', organizerGeographyRouter);
  app.use('/api/organizer/local-templates', organizerLocalTemplatesRouter);
  app.use('/api/hunts/:id/local-template', huntLocalTemplateRouter);
  app.use('/api/hunts/:id', huntOperationsRouter);
  app.use('/api/hunts', huntsRouter);
  app.use('/api/hunts/:id', participantAccessRouter);

  app.get('/api/docs.json', (_request, response) => {
    response.json(swaggerSpec);
  });
  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));

  if (options.includeErrorProbe) {
    app.get('/__error-probe', () => {
      throw new Error('sensitive internal detail');
    });
  }

  app.use((request, response) => {
    response.status(404).json({
      error: 'not_found',
      message: `Route ${request.method} ${request.path} was not found.`,
    });
  });

  const errorHandler: ErrorRequestHandler = (
    error,
    _request,
    response,
    _next,
  ) => {
    if ((abuseConfig.enabled || _request.path === '/api/creator/content' || _request.path.startsWith('/api/creator/content/')) && (error?.type === 'entity.parse.failed' || error?.type === 'entity.too.large')) {
      response.status(error.type === 'entity.too.large' ? 413 : 400).json({ error: 'invalid_input' });
      return;
    }
    const message = error instanceof Error ? error.message : 'Unexpected error';
    const isPostgresError =
      typeof error === 'object' && error !== null && 'code' in error &&
      typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code);

    response.status(500).json({
      error: 'internal_server_error',
      message: 'An unexpected error occurred.',
      // PostgreSQL diagnostics may contain schema or connection details and are never public.
      ...(process.env.NODE_ENV === 'production' || isPostgresError ? {} : { detail: message }),
    });
  };

  app.use(errorHandler);

  return app;
};
