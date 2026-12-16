import { exerciseSchema, mechanics, personalMechanics, teamMechanics } from '../domain/customExerciseSchemas.js';
import { checkpointGameplayTypes } from '../domain/checkpointGameplay.js';
import { NAVIGATION_CLUE_LIMITS } from '../domain/creatorTemplates.js';
import swaggerJsdoc from 'swagger-jsdoc';
import { environment } from '../config/environment.js';

// The canonical validator accepts an empty required list; OpenAPI 3.0 does not.
// Normalize only the documentation projection, without changing exercise schemas.
const libraryOpenApiSchema = (value: unknown): any => {
  if (Array.isArray(value)) return value.map(libraryOpenApiSchema);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key,v]) => !(key === 'required' && Array.isArray(v) && v.length === 0))
    .map(([key,v]) => [key,libraryOpenApiSchema(v)]));
  return value;
};

const options: swaggerJsdoc.Options = {
  definition: {
    openapi: '3.0.3',
    info: {
      title: 'TedixHunt API',
      version: environment.version,
      description:
        'API for TedixHunt, an outdoor location-based treasure-hunt / escape-room competition engine.',
    },
    servers: [{ url: '/', description: 'Current host' }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
      schemas: {
        LibraryExercise: {
          description: 'Canonical exercise data without Template id/owner. Exact strings and structures are preserved.',
          oneOf: Object.keys(mechanics).map(type => {
            const schema = exerciseSchema(type as keyof typeof mechanics);
            const { id: _id, owner: _owner, ...properties } = schema.properties!;
            return libraryOpenApiSchema({ ...schema, properties });
          }),
        },
        CustomExercise: {
          description: 'Template-version-owned data-only snapshot. Omit id and owner together for a new instance. A save may echo the latest source version instance at its same checkpoint/classification slot; the server allocates a fresh id and destination owner for every new immutable version. Never pass IDs from another Template/version/slot. Assignment is containment in checkpoints[].customExercises. Plain text only; strings retain exact whitespace. Payload limit 100 KiB, maximum depth 12 and 12000 values. Collections have bounded sizes and unique IDs; relational membership/completeness rules apply. See docs/Custom_Exercise_Persistence.md.',
          oneOf: Object.keys(mechanics).map(type => exerciseSchema(type as keyof typeof mechanics)),
        },
        CustomPersonalExercise: { oneOf: Object.keys(personalMechanics).map(type => exerciseSchema(type as keyof typeof mechanics)) },
        CustomTeamExercise: { oneOf: Object.keys(teamMechanics).map(type => exerciseSchema(type as keyof typeof mechanics)) },
        CheckpointCustomExercises: {
          type: 'object', additionalProperties: false, minProperties: 1,
          description: 'At most one custom Personal and one custom Team instance. Omit the object for predefined-only behavior. Custom content takes precedence for its slot in future gameplay integration; all original predefined fields remain intact. No custom gameplay is currently delivered and Hunts containing custom exercises cannot be published.',
          properties: {
            personal: { $ref: '#/components/schemas/CustomPersonalExercise' },
            team: { $ref: '#/components/schemas/CustomTeamExercise' },
          },
        },
        Error: {
          type: 'object',
          properties: {
            error: { type: 'string' },
            details: { type: 'array', items: { type: 'object' } },
          },
          required: ['error'],
        },
        AuthTokens: {
          type: 'object',
          properties: {
            accessToken: { type: 'string' },
            refreshToken: { type: 'string' },
          },
        },
        User: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            email: { type: 'string', format: 'email' },
            name: { type: 'string' },
            role: { type: 'string', enum: ['creator', 'participant', 'guest'] },
            roles: {
              type: 'array',
              items: { type: 'string', enum: ['participant', 'organizer', 'creator', 'admin'] },
            },
            isGuest: { type: 'boolean' },
            tedixUserId: { type: 'string' },
            accountStatus: { type: 'string', enum: ['active', 'blocked', 'retired'] },
            organizations: { type: 'array', items: { type: 'string' } },
          },
        },
        AdminUser: {
          type: 'object',
          required: ['id', 'email', 'roles', 'isGuest', 'accountStatus', 'createdAt', 'activationState'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            email: { type: 'string', format: 'email' },
            name: { type: 'string', nullable: true },
            roles: {
              type: 'array',
              items: { type: 'string', enum: ['participant', 'organizer', 'creator', 'admin'] },
            },
            isGuest: { type: 'boolean' },
            accountStatus: { type: 'string', enum: ['active', 'blocked', 'retired'] },
            createdAt: { type: 'string', format: 'date-time' },
            activationState: { type: 'string', enum: ['not_required', 'pending', 'expired'] },
          },
        },
        Organization: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            description: { type: 'string' },
            owner: { type: 'string' },
            members: { type: 'array', items: { type: 'string' } },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
        OrganizerApplication: {
          type: 'object',
          required: ['id', 'name', 'email', 'organizationName', 'organizationType', 'reason', 'phone', 'status', 'createdAt'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            email: { type: 'string', format: 'email' },
            organizationName: { type: 'string' },
            organizationType: { type: 'string', enum: ['school', 'ngo', 'community', 'other'] },
            reason: { type: 'string' },
            phone: { type: 'string', nullable: true },
            status: { type: 'string', enum: ['pending'] },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
        CreatorApplication: {
          type: 'object',
          required: ['id', 'userId', 'name', 'email', 'status', 'createdAt'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            userId: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            email: { type: 'string', format: 'email' },
            status: { type: 'string', enum: ['pending', 'approved', 'rejected'] },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
            reviewedAt: { type: 'string', format: 'date-time', nullable: true },
            reviewedBy: { type: 'string', format: 'uuid', nullable: true },
          },
        },
        Hunt: {
          type: 'object',
          required: ['id', 'organizationId', 'createdByUserId', 'name', 'status', 'createdAt', 'updatedAt'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            organizationId: { type: 'string', format: 'uuid' },
            createdByUserId: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            status: { type: 'string', enum: ['draft', 'published', 'active', 'paused', 'cancelled', 'finished'] },
            country: { type: 'string', nullable: true },
            region: { type: 'string', nullable: true },
            city: { type: 'string', nullable: true },
            startDate: { type: 'string', format: 'date', nullable: true },
            startTime: { type: 'string', example: '10:00:00', nullable: true },
            timezone: { type: 'string', example: 'Europe/Bucharest', nullable: true },
            durationMinutes: { type: 'integer', minimum: 1, nullable: true },
            capacity: { type: 'integer', minimum: 1, nullable: true },
            contactName: { type: 'string', nullable: true },
            templateKey: { type: 'string', nullable: true },
            templateVersion: { type: 'integer', minimum: 1, nullable: true },
            checkpointRadiusConfiguration: { type: 'object', nullable: true, description: 'Pinned effective execution radii. Null for historical Hunts; read templateSnapshot radii without defaulting history.', properties: { checkpointPositions: { type: 'array', items: { type: 'object', properties: { checkpointNumber: { type: 'integer' }, radiusMeters: { type: 'number' } } } }, finishPoint: { type: 'object', properties: { radiusMeters: { type: 'integer' } } } } },
            templateSnapshot: {
              type: 'object',
              nullable: true,
              properties: {
                key: { type: 'string' },
                version: { type: 'integer' },
                displayName: { type: 'string' },
                theme: { type: 'string' },
                checkpointNames: { type: 'array', items: { type: 'string' } },
              },
            },
            format: { type: 'string', enum: ['solo', 'team'], nullable: true, description: 'Saved participation mode; publication is capability gated' },
            teamSize: { type: 'integer', minimum: 1, maximum: 2147483647, nullable: true, description: 'Positive PostgreSQL integer for Team; null for Solo. Configuration does not grant live size compatibility.' },
            accessMode: { type: 'string', enum: ['invitation_only'], nullable: true, description: 'Currently supported pilot access mode' },
            difficulty: { type: 'string', enum: ['easy'], nullable: true, description: 'Currently supported pilot difficulty' },
            checkpointOrder: { type: 'string', enum: ['recommended'], nullable: true, description: 'Currently supported pilot route ordering mode' },
            accessCode: { type: 'string', pattern: '^[A-HJ-NP-Z2-9]{8}$', nullable: true },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        HuntListItem: {
          allOf: [
            { $ref: '#/components/schemas/Hunt' },
            {
              type: 'object',
              required: ['huntRoles'],
              properties: {
                huntRoles: {
                  type: 'array',
                  items: { type: 'string', enum: ['organizer', 'supervisor'] },
                },
              },
            },
          ],
        },
        HuntContext: {
          type: 'object',
          required: ['huntId', 'huntName', 'huntStatus', 'participant', 'supervisor'],
          properties: {
            huntId: { type: 'string', format: 'uuid' },
            huntName: { type: 'string' },
            huntStatus: { type: 'string', enum: ['active', 'paused', 'published', 'draft', 'finished', 'cancelled'] },
            participant: { type: 'boolean', description: 'True when the user is enrolled in this Hunt.' },
            supervisor: { type: 'boolean', description: 'True when the user has this Hunt-specific supervisor role.' },
          },
        },
        HuntAccess: {
          type: 'object',
          required: ['huntId', 'code', 'enabled'],
          properties: {
            enabled: { type: 'boolean' },
            huntId: { type: 'string', format: 'uuid' },
            code: { type: 'string', pattern: '^[A-HJ-NP-Z2-9]{8}$', example: '7KPM4XQ2' },
          },
        },
        HuntAccessResolution: {
          type: 'object',
          required: ['huntId', 'code', 'name', 'status'],
          properties: {
            huntId: { type: 'string', format: 'uuid' },
            code: { type: 'string', pattern: '^[A-HJ-NP-Z2-9]{8}$', example: '7KPM4XQ2' },
            name: { type: 'string' },
            status: { type: 'string', enum: ['published', 'active', 'paused', 'cancelled', 'finished'] },
          },
        },
        HuntTemplateMetadata: {
          type: 'object',
          required: ['key', 'version', 'displayName', 'theme'],
          properties: {
            key: { type: 'string' },
            version: { type: 'integer', minimum: 1 },
            displayName: { type: 'string' },
            theme: { type: 'string' },
          },
        },
        HuntTemplateGeographicPoint: {
          type: 'object', additionalProperties: false,
          description: 'Only saved fields; missing legacy fields are omitted. Values are not normalized or constrained to current authoring ranges.',
          properties: {
            name: { type: 'string' },
            latitude: { type: 'number' },
            longitude: { type: 'number' },
            radiusMeters: { type: 'number' },
          },
        },
        HuntTemplateCheckpointPosition: {
          type: 'object', additionalProperties: false,
          properties: {
            checkpointNumber: { type: 'number', description: 'Stored number, without renumbering.' },
            name: { type: 'string' },
            latitude: { type: 'number' },
            longitude: { type: 'number' },
            radiusMeters: { type: 'number' },
          },
        },
        HuntTemplateGeography: {
          type: 'object', additionalProperties: false,
          required: ['key', 'version', 'configuration'],
          properties: {
            key: { type: 'string' },
            version: { type: 'integer', minimum: 1, description: 'Currently authoritative approved version, resolved by the same query as catalog and Hunt selection.' },
            configuration: {
              type: 'object', additionalProperties: false,
              description: 'Missing geographic fields are omitted; no saved geography yields {}. Partial/empty positions stay partial/empty. Malformed present fields return 409.',
              properties: {
                normalCheckpointCount: { type: 'integer' },
                checkpointPositions: {
                  type: 'array', description: 'Saved order, numbers and values; no sorting, repairs or inferred positions.',
                  items: { $ref: '#/components/schemas/HuntTemplateCheckpointPosition' },
                },
                finishPoint: { $ref: '#/components/schemas/HuntTemplateGeographicPoint' },
              },
            },
          },
        },
        TemplateLibraryAllocation: {
          type: 'object', additionalProperties: false, required: ['mode'],
          oneOf: [
            { required: ['contentId','revisionId'], properties: { mode: { enum: ['specific'] } }, not: { required: ['filters'] } },
            { properties: { mode: { enum: ['random'] } }, not: { anyOf: ['contentId','revisionId','version','classification','type'].map(key => ({ required: [key] })) } },
            { required: ['contentId','revisionId'], properties: { mode: { enum: ['random'] } } },
          ],
          description: 'Specific requires exact Content and Revision UUIDs. New Random omits IDs and resolves once during this immutable version save. Echo a saved Random allocation unchanged at the same checkpoint/slot to retain it on a new version. Frozen payload is in customExercises; no runtime Library lookup. Full contract: docs/Template_Content_Allocation.md.',
          properties: {
            mode: { type: 'string', enum: ['specific', 'random'] },
            contentId: { type: 'string', format: 'uuid' },
            revisionId: { type: 'string', format: 'uuid' },
            version: { type: 'integer', minimum: 1, description: 'Approved source version, returned by save. Must match if echoed.' },
            classification: { type: 'string', enum: ['personal','team'] },
            type: { type: 'string', description: 'Canonical source mechanic; returned by save.' },
            filters: {
              type: 'object', additionalProperties: false,
              description: 'Random only; narrows authoritative Template context. Geography derives from the persisted locality mapping. Latest approved revision per Content identity is selected before filtering.',
              properties: {
                classification: { type: 'string', enum: ['personal','team'] },
                type: { type: 'string', description: 'Canonical Personal or Team mechanic, matching the slot.' },
                category: { type: 'string', enum: ['Mathematics','History','Science','Mixed'] },
                grade: { type: 'string', enum: ['unspecified','5','6','7','8','9','10','11','12'] },
              },
            },
          },
        },
        CheckpointLibraryAllocations: {
          type: 'object', additionalProperties: false, minProperties: 1,
          description: 'One allocation per classification slot, including the existing terminal FinishPoint. Personal uniqueness is by Content ID across all checkpoints; Team repetition remains supported. Save errors include incorrect_revision_identity, unapproved_revision, allocation_classification_mismatch, allocation_geography_mismatch, allocation_category_mismatch, allocation_grade_mismatch, empty_random_pool, duplicate_personal_exercise, insufficient_distinct_exercises and invalid_checkpoint_assignment, with actionable details paths.',
          properties: {
            personal: { $ref: '#/components/schemas/TemplateLibraryAllocation' },
            team: { $ref: '#/components/schemas/TemplateLibraryAllocation' },
          },
        },
        CreatorTemplateContent: {
          type: 'object',
          required: ['key', 'version', 'displayName', 'theme', 'mission', 'configuration', 'scoring', 'checkpoints'],
          properties: {
            key: { type: 'string' },
            version: { type: 'integer', minimum: 1 },
            displayName: { type: 'string', minLength: 1 },
            theme: { type: 'string', minLength: 1 },
            mission: { type: 'object', minProperties: 1, additionalProperties: true },
            configuration: {
              type: 'object', minProperties: 1, additionalProperties: true,
              properties: {
                category: { type: 'string', enum: ['Mathematics','History','Science','Mixed'], description: 'Authoritative academic category; required for Library allocation. Mixed matches Mixed Content exactly; no cross-category policy is inferred.' },
                curriculum: { type: 'string', enum: ['mixed','math'] },
                grade: { type: 'string', enum: ['mixed','9','10','11','12'], description: 'Specific Template grades require explicit equal Content grade. Omitted or mixed does not restrict grade.' },
                normalCheckpointCount: {
                  type: 'integer', minimum: 1, maximum: 20,
                  description: 'Number of normal route checkpoints; FinishPoint is separate Feature 6.',
                },
                finishPoint: {
                  type: 'object', additionalProperties: false,
                  description: 'Exactly one FinishPoint, separate from checkpointPositions and normalCheckpointCount, with no checkpointNumber. Optional in drafts and Universal submissions; required for Local and legacy geographic submissions. Supplied objects must be complete. Legacy content without geographic normal checkpoints remains submittable. Explicit values are preserved; omitted radii inherit the previous checkpoint radius on revision, otherwise default to 25 m at new-version persistence. Existing immutable versions are never rewritten.',
                  required: ['name', 'latitude', 'longitude'],
                  properties: {
                    name: { type: 'string', minLength: 1, maxLength: 100, description: 'Must contain a non-whitespace character.' },
                    latitude: { type: 'number', minimum: -90, maximum: 90, description: 'Finite number.' },
                    longitude: { type: 'number', minimum: -180, maximum: 180, description: 'Finite number.' },
                    radiusMeters: { type: 'integer', minimum: 5, maximum: 500 },
                  },
                },
                checkpointPositions: {
                  type: 'array',
                  description: 'Geographic positions for normal checkpoints only; complete at Local and legacy geographic submission; optional for Universal.',
                  items: {
                    type: 'object', additionalProperties: false,
                    required: ['checkpointNumber', 'name', 'latitude', 'longitude'],
                    properties: {
                      checkpointNumber: { type: 'integer', minimum: 1, maximum: 20 },
                      name: { type: 'string', minLength: 1, maxLength: 100 },
                      latitude: { type: 'number', minimum: -90, maximum: 90 },
                      longitude: { type: 'number', minimum: -180, maximum: 180 },
                      radiusMeters: {
                        type: 'number', minimum: 5, maximum: 500,
                        description: 'Configured discovery target in meters; not a guarantee of GPS precision.',
                      },
                    },
                  },
                },
              },
            },
            scoring: { type: 'object', minProperties: 1, additionalProperties: true },
            checkpoints: {
              type: 'array', minItems: 1,
              description: 'Shared flat gameplay entries. New geographic submissions require N normal gameplay entries numbered exactly 1..normalCheckpointCount using checkpoint (matching geographic checkpointNumber), plus exactly one role=terminal entry for FinishPoint; drafts may omit it. Terminal entries have no checkpoint number and never enter checkpointPositions or normalCheckpointCount. Role omission preserves historical content; no role or scoring defaults are inserted. Challenge and navigation fields remain optional. Scoring uses the existing top-level scoring object, including finishPointPuzzle; approval and snapshots preserve exact content.',
              items: {
                type: 'object', additionalProperties: true,
                properties: {
                  customExercises: { $ref: '#/components/schemas/CheckpointCustomExercises' },
                  libraryAllocations: { $ref: '#/components/schemas/CheckpointLibraryAllocations' },
                  role: { type: 'string', enum: ['normal', 'terminal'] },
                  checkpoint: { type: 'integer', description: 'Existing normal gameplay number; required at geographic submission, unique and in 1..normalCheckpointCount. Matches geographic checkpointNumber; forbidden on terminal entries.' },
                  kind: { type: 'string', enum: [...checkpointGameplayTypes.kind] },
                  teamKind: { type: 'string', enum: [...checkpointGameplayTypes.teamKind] },
                  navigationMode: { type: 'string', enum: [...checkpointGameplayTypes.navigationMode] },
                  nextLocation: { type: 'string', maxLength: NAVIGATION_CLUE_LIMITS.nextLocation, description: 'Navigation clue toward the next checkpoint: story destination name. Shown to participants after this checkpoint is completed.' },
                  direction: { type: 'string', maxLength: NAVIGATION_CLUE_LIMITS.direction, description: 'Navigation clue: story direction, e.g. NW (drives the live compass).' },
                  distance: { type: 'string', maxLength: NAVIGATION_CLUE_LIMITS.distance, description: 'Navigation clue: story distance, e.g. 80 m.' },
                  navigationClue: { type: 'string', maxLength: NAVIGATION_CLUE_LIMITS.navigationClue, description: 'Navigation clue text shown above the participant map instead of the next checkpoint marker.' },
                  landmarkImageId: { type: 'string', format: 'uuid', description: 'Landmark reference image (from POST /api/creator/images) shown with this navigation clue.' },
                },
              },
            },
          },
          description: 'Complete framework snapshot. Category, ownership and source provenance are authoritative metadata and forbidden as top-level content fields. Existing typed gameplay validation applies when count, positions or explicit gameplay roles are supplied. Universal may omit route geography; counted gameplay still requires complete numbered entries and one terminal at submission. Local submission requires count, all positions, FinishPoint and matching gameplay. Legacy behavior remains unchanged.',
          additionalProperties: true,
        },
        TemplateLocalitySnapshot: {
          type: 'object', nullable: true, additionalProperties: false,
          description: 'Immutable server snapshot from this exact version, never refreshed on reads.',
          required: ['id', 'countryCode', 'countryDisplayName', 'name', 'administrativeContext', 'latitude', 'longitude'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            countryCode: { type: 'string', pattern: '^[A-Z]{2}$' },
            countryDisplayName: { type: 'string', minLength: 1, maxLength: 100 },
            name: { type: 'string', minLength: 1, maxLength: 200 },
            administrativeContext: { type: 'string', minLength: 1, maxLength: 200 },
            latitude: { type: 'number', minimum: -90, maximum: 90 },
            longitude: { type: 'number', minimum: -180, maximum: 180 },
          },
        },
        LocalApproval: {
          type: 'object', description: 'Local only. Exact retained authority, independent of candidate lifecycle.',
          properties: {
            version: { type: 'integer', nullable: true },
            authority: { type: 'string', enum: ['approved', 'historical', 'integrity_exception', 'none'] },
            independentEvidence: { type: 'boolean' }, localityBound: { type: 'boolean' },
          },
        },
        LocalSuspension: {
          type: 'object', nullable: true, description: 'Immutable one-time withdrawal; later approvals retain this tuple.',
          properties: {
            at: { type: 'string', format: 'date-time' }, byUserId: { type: 'string', format: 'uuid' },
            reason: { type: 'string', minLength: 1, maxLength: 1000 }, version: { type: 'integer', minimum: 1 },
          },
        },
        CreatorOwnedTemplate: {
          type: 'object',
          description: 'Private owner GET projection. Universal publishedVersion is always present (integer or null); Local and legacy omit it. Missing on an older server means unsupported/unavailable, not no publication.',
          required: ['key', 'version', 'status', 'origin', 'submittedVersion', 'content', 'localityId', 'localitySnapshot'],
          properties: {
            publishedVersion: {
              type: 'integer', minimum: 1, nullable: true, readOnly: true,
              description: 'Universal owner GETs only: exact persisted retained published_version, independent of candidate status/version/submittedVersion. Null means no publication; omitted means not applicable or unsupported by an older server. Never inferred from latest.',
            },
            localApprovedVersion: { type: 'integer', nullable: true, description: 'Local only. Never inferred from latest.' },
            localApproval: { $ref: '#/components/schemas/LocalApproval' },
            localSuspension: { $ref: '#/components/schemas/LocalSuspension' },
            key: { type: 'string' },
            version: { type: 'integer', minimum: 1 },
            status: { type: 'string', enum: ['draft', 'submitted', 'changes_requested', 'approved'] },
            origin: { type: 'string', enum: ['creator'] },
            category: { type: 'string', enum: ['universal', 'local'], description: 'Immutable category; omitted for legacy unclassified Templates.' },
            submittedVersion: {
              type: 'integer', minimum: 1, nullable: true,
              description: 'Exact immutable version currently submitted for review, or null.',
            },
            localityId: { type: 'string', format: 'uuid', nullable: true },
            localitySnapshot: { $ref: '#/components/schemas/TemplateLocalitySnapshot' },
            content: { $ref: '#/components/schemas/CreatorTemplateContent' },
          },
        },
        AdminTemplateReview: {
          type: 'object',
          required: ['key', 'version', 'status', 'origin', 'creator', 'content', 'localityId', 'localitySnapshot'],
          description: 'Default: exact submitted artifact. view=approved: exact retained Local authority, with candidateVersion/candidateStatus separate. Integrity exceptions return null version/content; no latest fallback.',
          properties: {
            localApprovedVersion: { type: 'integer', nullable: true, description: 'Local only. Never inferred from latest.' },
            localApproval: { $ref: '#/components/schemas/LocalApproval' },
            localSuspension: { $ref: '#/components/schemas/LocalSuspension' },
            key: { type: 'string' },
            version: { type: 'integer', nullable: true, minimum: 1, description: 'Exact submitted or retained approved version according to view.' },
            candidateVersion: { type: 'integer', nullable: true, description: 'Present in view=approved.' },
            candidateStatus: { type: 'string', enum: ['draft', 'submitted', 'changes_requested', 'approved'] },
            currentLocality: { type: 'object', nullable: true, description: 'Current registry facts including active; separate from the saved immutable snapshot.' },
            status: { type: 'string', enum: ['draft', 'submitted', 'approved', 'changes_requested'] },
            origin: { type: 'string', enum: ['creator'] },
            category: { type: 'string', enum: ['universal', 'local'], description: 'Immutable category; omitted for legacy unclassified Templates.' },
            creator: {
              type: 'object', required: ['id', 'name', 'email'],
              properties: {
                id: { type: 'string', format: 'uuid' },
                name: { type: 'string', nullable: true },
                email: { type: 'string', format: 'email', nullable: true },
              },
            },
            localityId: { type: 'string', format: 'uuid', nullable: true },
            localitySnapshot: { $ref: '#/components/schemas/TemplateLocalitySnapshot' },
            content: { nullable: true, allOf: [{ $ref: '#/components/schemas/CreatorTemplateContent' }] },
          },
        },
        HuntOptions: {
          type: 'object',
          required: ['formats', 'teamSizes', 'accessModes', 'difficulties', 'checkpointOrders'],
          properties: {
            formats: { type: 'array', items: { type: 'object', required: ['key', 'label'], properties: { key: { type: 'string', enum: ['solo', 'team'] }, label: { type: 'string' } } } },
            teamSizes: { type: 'array', description: 'Historical pilot choices, not a variable-size allowlist. PATCH accepts positive PostgreSQL integers; live compatibility remains gated.', items: { type: 'integer', enum: [4] } },
            accessModes: { type: 'array', items: { type: 'object', required: ['key', 'label'], properties: { key: { type: 'string', enum: ['invitation_only'] }, label: { type: 'string' } } } },
            difficulties: { type: 'array', items: { type: 'object', required: ['key', 'label'], properties: { key: { type: 'string', enum: ['easy'] }, label: { type: 'string' } } } },
            checkpointOrders: { type: 'array', items: { type: 'object', required: ['key', 'label'], properties: { key: { type: 'string', enum: ['recommended'] }, label: { type: 'string' } } } },
          },
        },
        RewardDetails: {
          type: 'object',
          required: ['provider', 'kind', 'quantity'],
          properties: {
            provider: { type: 'string', enum: ['organizer', 'tedix_inventory'] },
            kind: { type: 'string', enum: ['physical', 'virtual'] },
            category: { type: 'string', nullable: true, enum: ['achievement', 'digital_certificate', 'profile_badge', 'hunt_passport_collectible', 'partner_digital_benefit'] },
            name: { type: 'string', nullable: true },
            description: { type: 'string', nullable: true },
            quantity: { type: 'integer', minimum: 1 },
          },
        },
        LeaderboardRewardInput: {
          allOf: [
            { $ref: '#/components/schemas/RewardDetails' },
            { type: 'object', required: ['place'], properties: { place: { type: 'integer', minimum: 1, maximum: 50 } } },
          ],
        },
        SpecialAwardInput: {
          allOf: [
            { $ref: '#/components/schemas/RewardDetails' },
            { type: 'object', required: ['definitionKey'], properties: { definitionKey: { type: 'string', description: 'Backend-controlled key from /api/reward-options' } } },
          ],
        },
        LeaderboardReward: {
          allOf: [
            { $ref: '#/components/schemas/LeaderboardRewardInput' },
            { type: 'object', required: ['id', 'huntId'], properties: { id: { type: 'string', format: 'uuid' }, huntId: { type: 'string', format: 'uuid' } } },
          ],
        },
        SpecialAward: {
          allOf: [
            { $ref: '#/components/schemas/SpecialAwardInput' },
            { type: 'object', required: ['id', 'huntId'], properties: { id: { type: 'string', format: 'uuid' }, huntId: { type: 'string', format: 'uuid' } } },
          ],
        },
        HuntRewards: {
          type: 'object', required: ['leaderboard', 'specialAwards'],
          properties: {
            leaderboard: { type: 'array', items: { $ref: '#/components/schemas/LeaderboardReward' } },
            specialAwards: { type: 'array', items: { $ref: '#/components/schemas/SpecialAward' } },
          },
        },
        RewardOptions: {
          type: 'object', required: ['providers', 'kinds', 'virtualCategories', 'specialAwardDefinitions'],
          properties: {
            providers: { type: 'array', items: { type: 'object', required: ['key', 'label'], properties: { key: { type: 'string', enum: ['organizer', 'tedix_inventory'] }, label: { type: 'string' } } } },
            kinds: { type: 'array', items: { type: 'object', required: ['key', 'label'], properties: { key: { type: 'string', enum: ['physical', 'virtual'] }, label: { type: 'string' } } } },
            virtualCategories: { type: 'array', items: { type: 'object', required: ['key', 'label'], properties: { key: { type: 'string', enum: ['achievement', 'digital_certificate', 'profile_badge', 'hunt_passport_collectible', 'partner_digital_benefit'] }, label: { type: 'string' } } } },
            specialAwardDefinitions: { type: 'array', items: { type: 'object', required: ['key', 'scope', 'name', 'rule', 'description', 'eligibility'], properties: { key: { type: 'string' }, scope: { type: 'string', enum: ['team', 'personal'] }, name: { type: 'string' }, rule: { type: 'string' }, description: { type: 'string' }, eligibility: { type: 'string' } } } },
          },
        },
      },
    },
  },
  apis: ['./src/routes/*.ts', './dist/routes/*.js'],
};

export const swaggerSpec = swaggerJsdoc(options);
