import crypto from "crypto";
import jwt from "jsonwebtoken";
import Participant from "../models/Participant/Participant.model";

export const CONSENT_SIGNATURE_TYP = "consent+jws";
export const CONSENT_SIGNATURE_DEFAULT_TTL_SECONDS = 3600;
export const CONSENT_PARTY_SELECTION =
  "_id selfDescriptionURL dataspaceEndpoint endpoints";
export const CONSENT_USER_IDENTIFIER_SELECTION = "_id identifier url";

export type ConsentCallerRole = "provider" | "consumer" | "thirdParty";

/**
 * Lifetime of a consent signature, CONSENT_SIGNATURE_TTL_SECONDS or one hour
 */
export const getConsentSignatureTtlSeconds = () => {
  const parsed = Number.parseInt(
    process.env.CONSENT_SIGNATURE_TTL_SECONDS || "",
    10
  );
  return Number.isInteger(parsed) && parsed > 0
    ? parsed
    : CONSENT_SIGNATURE_DEFAULT_TTL_SECONDS;
};

/**
 * Issuer claim, the public API URL of this consent manager
 */
export const getConsentSignatureIssuer = () =>
  `${process.env.APP_ENDPOINT || process.env.URL || "consent-manager"}${
    process.env.API_PREFIX || ""
  }/`;

/**
 * Audience value of a connector: base64url SHA-256 of its clientID (the connector serviceKey)
 */
export const consentAudienceOf = (clientID: string) =>
  crypto.createHash("sha256").update(clientID).digest("base64url");

/**
 * Digest claim: base64url SHA-256 of the exact signedConsent string
 */
export const consentDigestOf = (signedConsent: string) =>
  crypto.createHash("sha256").update(signedConsent).digest("base64url");

const refId = (ref: any) => (ref ? String(ref._id ?? ref) : "");

/**
 * Lists the catalog URLs of the third parties named in the consent service chain
 */
const thirdPartyURLsOf = (consent: any): string[] => {
  const chain = consent?.recipientThirdParties;
  const services = [
    ...(Array.isArray(chain?.infrastructureServices)
      ? chain.infrastructureServices
      : []),
    ...(Array.isArray(chain?.services) ? chain.services : []),
  ];
  return services
    .map((service: any) => service?.participant)
    .filter((url: unknown) => typeof url === "string" && url !== "");
};

/**
 * Finds the participants entitled to process a consent with their role: provider, consumer and service chain third parties
 */
export const getConsentParties = async (consent: any) => {
  const providerId = refId(consent?.dataProvider);
  const consumerId = refId(consent?.dataConsumer);
  const thirdPartyURLs = thirdPartyURLsOf(consent);

  const participants = await Participant.find({
    $or: [
      { _id: { $in: [providerId, consumerId].filter(Boolean) } },
      ...(thirdPartyURLs.length > 0
        ? [{ selfDescriptionURL: { $in: thirdPartyURLs } }]
        : []),
    ],
  })
    .select("clientID selfDescriptionURL")
    .lean();

  return participants.map((participant) => {
    const id = String(participant._id);
    const roles: ConsentCallerRole[] = [];
    if (id === providerId) roles.push("provider");
    if (id === consumerId) roles.push("consumer");
    if (thirdPartyURLs.includes(participant.selfDescriptionURL))
      roles.push("thirdParty");
    return { id, clientID: participant.clientID, roles };
  });
};

/**
 * Signs the envelope of an emitted consent as a compact RS256 JWS bound to its content, its id and its recipients
 */
export const signConsentEnvelope = (params: {
  signedConsent: string;
  consentId: string;
  audience: string[];
  privateKey: string | Buffer;
}) =>
  jwt.sign(
    {
      consentId: params.consentId,
      digest: consentDigestOf(params.signedConsent),
    },
    params.privateKey,
    {
      algorithm: "RS256",
      expiresIn: getConsentSignatureTtlSeconds(),
      jwtid: crypto.randomUUID(),
      issuer: getConsentSignatureIssuer(),
      audience: params.audience,
      header: { alg: "RS256", typ: CONSENT_SIGNATURE_TYP },
    }
  );

const partyView = (party: any) =>
  party && typeof party === "object" && party._id
    ? {
        _id: String(party._id),
        selfDescriptionURL: party.selfDescriptionURL,
        dataspaceEndpoint: party.dataspaceEndpoint,
        endpoints: party.endpoints,
      }
    : null;

const userIdentifierView = (userIdentifier: any) =>
  userIdentifier && typeof userIdentifier === "object" && userIdentifier._id
    ? {
        _id: String(userIdentifier._id),
        identifier: userIdentifier.identifier,
        url: userIdentifier.url,
      }
    : null;

const resourceView = (items: any) =>
  (Array.isArray(items) ? items : []).map((item: any) => ({
    resource: item?.resource,
    serviceOffering: item?.serviceOffering,
  }));

/**
 * Authoritative, secret-free view of a populated consent returned to connectors for cross-checking
 */
export const toAuthoritativeConsent = (consent: any) => ({
  _id: String(consent._id),
  status: consent.status,
  consented: consent.consented,
  contract: consent.contract,
  privacyNotice: consent.privacyNotice,
  dataProvider: partyView(consent.dataProvider),
  dataConsumer: partyView(consent.dataConsumer),
  providerUserIdentifier: userIdentifierView(consent.providerUserIdentifier),
  consumerUserIdentifier: userIdentifierView(consent.consumerUserIdentifier),
  data: resourceView(consent.data),
  purposes: resourceView(consent.purposes),
  recipientThirdParties: consent.recipientThirdParties ?? null,
});
