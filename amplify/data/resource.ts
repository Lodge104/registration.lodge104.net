import { type ClientSchema, a, defineData } from '@aws-amplify/backend';
import { registrationApi } from '../functions/registration-api/resource';

/**
 * Data / API layer (AWS AppSync).
 *
 * No Amplify-managed tables: both operations are custom queries/mutations
 * resolved by the registration-api Lambda, which reads the existing
 * lodge104-member_data and lodge104-keys DynamoDB tables.
 *
 * The app has no authentication, so every operation uses `allow.publicApiKey()`.
 */
const schema = a.schema({
  LookupStatus: a.enum(['FOUND', 'NOT_FOUND', 'AMBIGUOUS']),
  PortalAction: a.enum([
    'ACCOUNT_ACTIVE',
    'CREATE_ACCOUNT',
    'RESEND_INVITE',
    'UNDER_AGE',
    'UNKNOWN_AGE',
    'UNKNOWN',
  ]),

  LookupResult: a.customType({
    status: a.ref('LookupStatus').required(),
    action: a.ref('PortalAction'),
    firstName: a.string(),
    email: a.string(),
    lookupToken: a.string(),
    duesCurrent: a.boolean(),
  }),

  InviteResult: a.customType({
    success: a.boolean().required(),
    message: a.string().required(),
    email: a.string(),
    expiresAt: a.string(),
  }),

  RegistrationEvent: a.customType({
    id: a.string().required(),
    name: a.string().required(),
    location: a.string(),
    startDateTime: a.string().required(),
    endDateTime: a.string(),
    /** The member already has a registration for this event. */
    alreadyRegistered: a.boolean().required(),
    /** YYYY-MM-DD online registration opens; set only while not yet open. */
    registrationOpens: a.string(),
    /** A chapter event (shown in the member's chapter table). */
    chapterEvent: a.boolean(),
  }),

  ActiveOrdeal: a.customType({
    id: a.string().required(),
    name: a.string().required(),
    startDateTime: a.string(),
    endDateTime: a.string(),
  }),

  EventListResult: a.customType({
    success: a.boolean().required(),
    message: a.string().required(),
    /** True when only Ordeal inductions are offered (the member is a candidate). */
    candidate: a.boolean().required(),
    events: a.ref('RegistrationEvent').array().required(),
    /** Candidates only: the unfinished Ordeal they're already registered for. */
    activeOrdeal: a.ref('ActiveOrdeal'),
    /** The member's chapter, used to title the chapter-events table. */
    chapterName: a.string(),
  }),

  EventLinkResult: a.customType({
    success: a.boolean().required(),
    message: a.string().required(),
    link: a.string(),
  }),

  WalletLinkResult: a.customType({
    success: a.boolean().required(),
    message: a.string().required(),
    url: a.string(),
  }),

  WalletAvailabilityResult: a.customType({
    apple: a.boolean().required(),
    google: a.boolean().required(),
    samsung: a.boolean().required(),
  }),

  WalletRequestResult: a.customType({
    success: a.boolean().required(),
    message: a.string().required(),
    requestJson: a.string(),
    nonce: a.string(),
  }),

  /** Which wallet mobile-ID buttons are turned on (per-wallet feature flags). */
  walletAvailability: a
    .query()
    .returns(a.ref('WalletAvailabilityResult'))
    .handler(a.handler.function(registrationApi))
    .authorization((allow) => [allow.publicApiKey()]),

  /** Builds a mobile-ID (mDL) request for the Digital Credentials API. */
  createWalletRequest: a
    .query()
    .arguments({ platform: a.string().required() })
    .returns(a.ref('WalletRequestResult'))
    .handler(a.handler.function(registrationApi))
    .authorization((allow) => [allow.publicApiKey()]),

  /** Verifies a wallet mobile-ID response and looks the member up by its name + birth date. */
  verifyWalletCredential: a
    .query()
    .arguments({
      platform: a.string().required(),
      nonce: a.string().required(),
      response: a.string().required(),
    })
    .returns(a.ref('LookupResult'))
    .handler(a.handler.function(registrationApi))
    .authorization((allow) => [allow.publicApiKey()]),

  /** Find a member by BSA ID, or by first + last name and birthdate (YYYY-MM-DD). */
  lookupMember: a
    .query()
    .arguments({
      bsaId: a.string(),
      firstName: a.string(),
      lastName: a.string(),
      birthDate: a.string(),
    })
    .returns(a.ref('LookupResult'))
    .handler(a.handler.function(registrationApi))
    .authorization((allow) => [allow.publicApiKey()]),

  /** Create a LodgeMaster portal account, or resend its invitation, for a looked-up member. */
  sendPortalInvite: a
    .mutation()
    .arguments({
      lookupToken: a.string().required(),
      email: a.string().required(),
    })
    .returns(a.ref('InviteResult'))
    .handler(a.handler.function(registrationApi))
    .authorization((allow) => [allow.publicApiKey()]),

  /** A short-lived link that adds the membership card to Apple or Google Wallet (dues must be current). */
  requestWalletLink: a
    .query()
    .arguments({ lookupToken: a.string().required(), wallet: a.string().required() })
    .returns(a.ref('WalletLinkResult'))
    .handler(a.handler.function(registrationApi))
    .authorization((allow) => [allow.publicApiKey()]),

  /** Upcoming events a looked-up member can register for online. */
  listEvents: a
    .query()
    .arguments({ lookupToken: a.string().required() })
    .returns(a.ref('EventListResult'))
    .handler(a.handler.function(registrationApi))
    .authorization((allow) => [allow.publicApiKey()]),

  /** The member's LodgeMaster registration link for one event from listEvents. */
  requestEventRegistrationLink: a
    .query()
    .arguments({ lookupToken: a.string().required(), eventId: a.string().required() })
    .returns(a.ref('EventLinkResult'))
    .handler(a.handler.function(registrationApi))
    .authorization((allow) => [allow.publicApiKey()]),
});

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: 'apiKey',
    apiKeyAuthorizationMode: {
      // Max is 365. Redeploying the backend rotates/renews the key.
      expiresInDays: 365,
    },
  },
});
