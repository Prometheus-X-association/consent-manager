import { expect } from "chai";
import supertest from "supertest";
import crypto from "crypto";
import { Application } from "express";
import mongoose from "mongoose";
import * as http from "http";
import { IncomingMessage, ServerResponse } from "http";
import { startServer } from "../server";
import User from "../models/User/User.model";
import PendingConsentValidation from "../models/PendingConsentValidation/PendingConsentValidation.model";
import PdiTicket from "../models/PdiTicket/PdiTicket.model";
import Participant from "../models/Participant/Participant.model";
import Consent from "../models/Consent/Consent.model";
import PrivacyNotice from "../models/PrivacyNotice/PrivacyNotice.model";
import UserIdentifier from "../models/UserIdentifier/UserIdentifier.model";
import { redactSensitiveQuery } from "../libs/loggers/morganLogs";
import jwt from "jsonwebtoken";
import nock from "nock";
import path from "path";
import { readFileSync } from "fs";

/**
 * Builds a participant registration payload with unique credentials.
 */
const makeParticipant = (name: string) => ({
  legalName: name,
  did: `https://security.test/participants/${name}`,
  selfDescriptionURL: `https://security.test/participants/${name}`,
  email: `${name}@security.test`,
  endpoints: {
    dataExport: "https://security.test/data/export",
    dataImport: "https://security.test/data/import",
    consentImport: "https://security.test/consent/import",
    consentExport: "https://security.test/consent/export",
  },
  clientID: crypto.randomBytes(32).toString("hex"),
  clientSecret: crypto.randomBytes(32).toString("hex"),
});

/**
 * Hashes a validation token the same way the controller does.
 */
const sha256 = (value: string) =>
  crypto.createHash("sha256").update(value).digest("hex");

/**
 * Computes the audience value of a connector from its clientID.
 */
const sha256Url = (value: string) =>
  crypto.createHash("sha256").update(value).digest("base64url");

describe("Security regressions (CM-003, CM-004, CM-005, CM-006, CM-007, CM-008)", () => {
  let serverInstance: {
    app: Application;
    server: http.Server<typeof IncomingMessage, typeof ServerResponse>;
  };
  const owner = makeParticipant("sec-owner");
  const attacker = makeParticipant("sec-attacker");
  let ownerJWT: string;
  let attackerJWT: string;

  before(async () => {
    if (mongoose.connection.readyState !== 1) {
      await mongoose.connect(process.env.MONGO_URI_TEST);
    }
    serverInstance = await startServer(9095);

    for (const p of [owner, attacker]) {
      await supertest(serverInstance.app).post(`/v1/participants`).send(p);
    }
    const ownerLogin = await supertest(serverInstance.app)
      .post(`/v1/participants/login`)
      .send({ clientID: owner.clientID, clientSecret: owner.clientSecret });
    ownerJWT = `Bearer ${ownerLogin.body.jwt}`;
    const attackerLogin = await supertest(serverInstance.app)
      .post(`/v1/participants/login`)
      .send({
        clientID: attacker.clientID,
        clientSecret: attacker.clientSecret,
      });
    attackerJWT = `Bearer ${attackerLogin.body.jwt}`;
  });

  after(async () => {
    serverInstance.server.close();
    await mongoose.connection.close();
  });

  describe("CM-003 participant endpoint update", () => {
    it("refuses an update of another participant's endpoints", async () => {
      await supertest(serverInstance.app)
        .put(`/v1/participants/clientId/${owner.clientID}`)
        .set("Authorization", attackerJWT)
        .send({ dataspaceEndpoint: "https://attacker.test/" })
        .expect(403);
    });

    it("refuses non-string endpoint values", async () => {
      await supertest(serverInstance.app)
        .put(`/v1/participants/clientId/${owner.clientID}`)
        .set("Authorization", ownerJWT)
        .send({ dataspaceEndpoint: { $gt: "" } })
        .expect(400);
    });

    it("lets a participant update its own endpoints", async () => {
      const response = await supertest(serverInstance.app)
        .put(`/v1/participants/clientId/${owner.clientID}`)
        .set("Authorization", ownerJWT)
        .send({ dataspaceEndpoint: "https://owner.test/" })
        .expect(200);
      expect(response.body.dataspaceEndpoint).to.equal("https://owner.test/");
    });
  });

  describe("CM-004 participant acting for a user (x-user-key)", () => {
    const victim = {
      firstName: "Vic",
      lastName: "Tim",
      email: `victim-${crypto.randomBytes(4).toString("hex")}@security.test`,
      password: crypto.randomBytes(12).toString("hex"),
    };
    let victimId: string;
    let ownerId: string;
    let attackerId: string;
    let ownerIdentifier: string;
    let attackerIdentifier: string;
    let ownerOnlyConsent: string;
    let sharedConsent: string;

    /**
     * Creates a granted consent of the victim between the given participants.
     */
    const createVictimConsent = async (
      provider: string,
      consumer: string,
      consumerUserIdentifier: string
    ) => {
      const consent = await Consent.create({
        contract: "https://contract.delegation.test/contracts/1",
        user: victimId,
        providerUserIdentifier: ownerIdentifier,
        consumerUserIdentifier,
        consented: true,
        dataProvider: provider,
        dataConsumer: consumer,
        recipients: [],
        purposes: [],
        data: [],
        status: "granted",
        privacyNotice: "65eed1cd59f9242b784f2494",
      });
      return String(consent._id);
    };

    /**
     * Registers an identifier of the victim's email for a participant.
     */
    const registerVictimIdentifier = async (
      auth: string,
      identifier: string
    ) => {
      const res = await supertest(serverInstance.app)
        .post(`/v1/users/register`)
        .set("Authorization", auth)
        .send({ email: victim.email, identifier })
        .expect(200);
      return String(res.body._id);
    };

    before(async () => {
      await supertest(serverInstance.app).post(`/v1/users/signup`).send(victim);
      victimId = String(
        (await User.findOne({ email: victim.email }).lean())._id
      );
      ownerId = String(
        (await Participant.findOne({ clientID: owner.clientID }).lean())._id
      );
      attackerId = String(
        (await Participant.findOne({ clientID: attacker.clientID }).lean())._id
      );
      ownerIdentifier = await registerVictimIdentifier(ownerJWT, "owner-made");
      attackerIdentifier = await registerVictimIdentifier(
        attackerJWT,
        "attacker-made"
      );
      ownerOnlyConsent = await createVictimConsent(
        ownerId,
        ownerId,
        ownerIdentifier
      );
      sharedConsent = await createVictimConsent(
        ownerId,
        attackerId,
        attackerIdentifier
      );
    });

    afterEach(() => {
      delete process.env.ALLOW_UNAUTHENTICATED_USER_KEY;
    });

    it("still links a participant-declared identifier to the user owning the email", async () => {
      const afterRegistration = await User.findById(victimId).lean();
      expect(afterRegistration.identifiers.map(String)).to.include(
        attackerIdentifier
      );

      await supertest(serverInstance.app)
        .get(`/v1/consents/me`)
        .set("Authorization", ownerJWT)
        .set("x-user-key", ownerIdentifier)
        .expect(200);
      const afterFirstUse = await User.findById(victimId).lean();
      expect(afterFirstUse.identifiers.map(String)).to.include.members([
        ownerIdentifier,
        attackerIdentifier,
      ]);
    });

    it("refuses x-user-key without the participant Authorization header", async () => {
      await supertest(serverInstance.app)
        .get(`/v1/consents/me`)
        .set("x-user-key", attackerIdentifier)
        .expect(401);
      await supertest(serverInstance.app)
        .get(`/v1/consents/privacy-notices/65eed1cd59f9242b784f2494`)
        .set("x-user-key", attackerIdentifier)
        .expect(401);
    });

    it("refuses an identifier attached to another participant", async () => {
      await supertest(serverInstance.app)
        .get(`/v1/consents/me`)
        .set("Authorization", attackerJWT)
        .set("x-user-key", ownerIdentifier)
        .expect(403);
      await supertest(serverInstance.app)
        .get(`/v1/consents/participants/${ownerIdentifier}`)
        .set("Authorization", attackerJWT)
        .expect(403);
    });

    it("only lists the consents the acting participant is a party to", async () => {
      const viaKey = await supertest(serverInstance.app)
        .get(`/v1/consents/me`)
        .query({ receipt: true })
        .set("Authorization", attackerJWT)
        .set("x-user-key", attackerIdentifier)
        .expect(200);
      expect(viaKey.body.consents.map((c: any) => String(c._id))).to.deep.equal(
        [sharedConsent]
      );
      expect(viaKey.body.totalCount).to.equal(1);

      const viaParticipantRoute = await supertest(serverInstance.app)
        .get(`/v1/consents/participants/${attackerIdentifier}`)
        .query({ receipt: true })
        .set("Authorization", attackerJWT)
        .expect(200);
      expect(
        viaParticipantRoute.body.consents.map((c: any) => String(c._id))
      ).to.deep.equal([sharedConsent]);

      const ownerView = await supertest(serverInstance.app)
        .get(`/v1/consents/me`)
        .query({ receipt: true })
        .set("Authorization", ownerJWT)
        .set("x-user-key", ownerIdentifier)
        .expect(200);
      expect(
        ownerView.body.consents.map((c: any) => String(c._id))
      ).to.have.members([ownerOnlyConsent, sharedConsent]);
    });

    it("refuses to read or act on a consent of other participants", async () => {
      const asAttacker = (req: supertest.Test) =>
        req
          .set("Authorization", attackerJWT)
          .set("x-user-key", attackerIdentifier);

      await asAttacker(
        supertest(serverInstance.app).get(`/v1/consents/me/${ownerOnlyConsent}`)
      ).expect(404);
      await asAttacker(
        supertest(serverInstance.app).get(
          `/v1/consents/participants/${attackerIdentifier}/${ownerOnlyConsent}`
        )
      ).expect(404);
      await asAttacker(
        supertest(serverInstance.app).delete(`/v1/consents/${ownerOnlyConsent}`)
      ).expect(404);
      for (const action of [
        "refuse",
        "terminate",
        "re-confirm",
        "data-exchange",
      ]) {
        await asAttacker(
          supertest(serverInstance.app).post(
            `/v1/consents/${ownerOnlyConsent}/${action}`
          )
        ).expect(404);
      }

      const untouched = await Consent.findById(ownerOnlyConsent).lean();
      expect(untouched.status).to.equal("granted");
    });

    it("refuses a consent on a privacy notice the acting participant is not a party to", async () => {
      const ownerSD = (await Participant.findById(ownerId).lean())
        .selfDescriptionURL;
      const notice = await PrivacyNotice.collection.insertOne({
        dataProvider: ownerSD,
        recipients: [ownerSD],
        data: [],
        purposes: [],
      });

      await supertest(serverInstance.app)
        .post(`/v1/consents/user`)
        .set("Authorization", attackerJWT)
        .set("x-user-key", attackerIdentifier)
        .send({
          privacyNoticeId: String(notice.insertedId),
          data: ["https://catalog.delegation.test/dataresources/1"],
        })
        .expect(403);
    });

    it("refuses the account routes to a participant acting for the user", async () => {
      const asAttacker = (req: supertest.Test) =>
        req
          .set("Authorization", attackerJWT)
          .set("x-user-key", attackerIdentifier);

      await asAttacker(
        supertest(serverInstance.app).get(`/v1/users/me`)
      ).expect(403);
      await asAttacker(
        supertest(serverInstance.app).get(`/v1/users/${victimId}`)
      ).expect(403);
      await asAttacker(
        supertest(serverInstance.app).get(`/v1/guardianship/children`)
      ).expect(403);
    });

    it("keeps the ALLOW_UNAUTHENTICATED_USER_KEY bridge bound to the identifier's participant", async () => {
      process.env.ALLOW_UNAUTHENTICATED_USER_KEY = "true";

      const response = await supertest(serverInstance.app)
        .get(`/v1/consents/me`)
        .query({ receipt: true })
        .set("x-user-key", attackerIdentifier)
        .expect(200);
      expect(
        response.body.consents.map((c: any) => String(c._id))
      ).to.deep.equal([sharedConsent]);

      await supertest(serverInstance.app)
        .get(`/v1/users/me`)
        .set("x-user-key", attackerIdentifier)
        .expect(403);
    });

    it("reaches the consents made with its own identifier whichever account holds them", async () => {
      const duplicate = await User.create({
        email: `duplicate-${crypto
          .randomBytes(4)
          .toString("hex")}@security.test`,
      });
      const consent = await Consent.create({
        contract: "https://contract.delegation.test/contracts/2",
        user: duplicate._id,
        providerUserIdentifier: ownerIdentifier,
        consumerUserIdentifier: ownerIdentifier,
        consented: true,
        dataProvider: ownerId,
        dataConsumer: ownerId,
        recipients: [],
        purposes: [],
        data: [],
        status: "granted",
        privacyNotice: "65eed1cd59f9242b784f2494",
      });

      await supertest(serverInstance.app)
        .get(`/v1/consents/me/${consent._id}`)
        .set("Authorization", ownerJWT)
        .set("x-user-key", ownerIdentifier)
        .expect(200);
      await supertest(serverInstance.app)
        .get(`/v1/consents/me/${consent._id}`)
        .set("Authorization", attackerJWT)
        .set("x-user-key", attackerIdentifier)
        .expect(404);
    });
  });

  describe("CM-005 user profile", () => {
    it("refuses anonymous access to a user profile", async () => {
      const someone = await User.findOne({}).lean();
      await supertest(serverInstance.app)
        .get(`/v1/users/${someone?._id}`)
        .expect(401);
    });
  });

  describe("CM-008 email verification link", () => {
    it("rejects the legacy query-string format", async () => {
      await supertest(serverInstance.app)
        .get(`/v1/consents/emailverification`)
        .query({
          privacyNotice: "65eed1cd59f9242b784f2494",
          dataProvider: "65eed1cd59f9242b784f2494",
          dataConsumer: "65eed1cd59f9242b784f2494",
        })
        .expect(400);
    });

    it("rejects an unknown token", async () => {
      await supertest(serverInstance.app)
        .get(`/v1/consents/emailverification`)
        .query({ token: crypto.randomBytes(32).toString("hex") })
        .expect(400);
    });

    it("rejects an expired token", async () => {
      const raw = crypto.randomBytes(32).toString("hex");
      await PendingConsentValidation.create({
        token: sha256(raw),
        context: {
          privacyNotice: "65eed1cd59f9242b784f2494",
          dataProvider: "65eed1cd59f9242b784f2494",
          dataConsumer: "65eed1cd59f9242b784f2494",
        },
        expiresAt: new Date(Date.now() - 1000),
      });
      await supertest(serverInstance.app)
        .get(`/v1/consents/emailverification`)
        .query({ token: raw })
        .expect(400);
    });

    it("consumes a valid token on first use", async () => {
      const raw = crypto.randomBytes(32).toString("hex");
      await PendingConsentValidation.create({
        token: sha256(raw),
        context: {
          privacyNotice: "65eed1cd59f9242b784f2494",
          dataProvider: "65eed1cd59f9242b784f2494",
          dataConsumer: "65eed1cd59f9242b784f2494",
        },
        expiresAt: new Date(Date.now() + 60_000),
      });
      const first = await supertest(serverInstance.app)
        .get(`/v1/consents/emailverification`)
        .query({ token: raw });
      expect(first.status).to.equal(404);

      await supertest(serverInstance.app)
        .get(`/v1/consents/emailverification`)
        .query({ token: raw })
        .expect(400);
    });
  });

  describe("CM-007 consent signature and validation", () => {
    const provider = makeParticipant("sig-provider");
    const consumer = makeParticipant("sig-consumer");
    provider.endpoints.consentExport =
      "https://provider.sig.test/consent/export";
    provider.endpoints.dataExport = "https://provider.sig.test/data/export";
    consumer.endpoints.consentImport =
      "https://consumer.sig.test/consent/import";
    consumer.endpoints.dataImport = "https://consumer.sig.test/data/import";
    const publicKey = readFileSync(
      path.join(__dirname, "..", "config", "keys", "consentSignaturePublic.pem")
    );
    let providerJWT: string;
    let consumerJWT: string;
    let providerId: string;
    let consumerId: string;
    let providerUserIdentifier: string;
    let consumerUserIdentifier: string;
    let consentId: string;
    const exchangeToken = crypto.randomUUID();

    /**
     * Opens an emitted consent the way any holder of the public key can.
     */
    const openConsent = (signedConsent: string, encrypted: any) => {
      const aesKey = crypto
        .publicDecrypt(
          { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
          Buffer.from(encrypted)
        )
        .toString()
        .trim();
      const [iv, content] = signedConsent.split(":");
      const decipher = crypto.createDecipheriv(
        "aes-256-cbc",
        aesKey,
        Buffer.from(iv, "hex")
      );
      return Buffer.concat([
        decipher.update(Buffer.from(content, "hex")),
        decipher.final(),
      ]).toString("utf-8");
    };

    /**
     * Checks the signature of an emitted consent against the consent manager public key.
     */
    const checkSignature = (body: any) => {
      const claims = jwt.verify(body.consentSignature, publicKey, {
        algorithms: ["RS256"],
      }) as jwt.JwtPayload;
      expect(claims.digest).to.equal(
        crypto
          .createHash("sha256")
          .update(body.signedConsent)
          .digest("base64url")
      );
      return claims;
    };

    before(async () => {
      nock.cleanAll();
      for (const p of [provider, consumer]) {
        await supertest(serverInstance.app).post(`/v1/participants`).send(p);
      }
      const login = async (p: typeof provider) => {
        const res = await supertest(serverInstance.app)
          .post(`/v1/participants/login`)
          .send({ clientID: p.clientID, clientSecret: p.clientSecret });
        return `Bearer ${res.body.jwt}`;
      };
      providerJWT = await login(provider);
      consumerJWT = await login(consumer);
      providerId = String(
        (await Participant.findOne({ clientID: provider.clientID }).lean())._id
      );
      consumerId = String(
        (await Participant.findOne({ clientID: consumer.clientID }).lean())._id
      );

      const registerIdentifier = async (auth: string, identifier: string) => {
        const res = await supertest(serverInstance.app)
          .post(`/v1/users/register`)
          .set("Authorization", auth)
          .send({ email: "sig-user@security.test", identifier });
        return res.body._id as string;
      };
      providerUserIdentifier = await registerIdentifier(
        providerJWT,
        "sig-provider-user"
      );
      consumerUserIdentifier = await registerIdentifier(
        consumerJWT,
        "sig-consumer-user"
      );

      // Registering the same email on both sides links the identifiers to one user.
      const user = await User.findOne({
        identifiers: { $all: [providerUserIdentifier, consumerUserIdentifier] },
      });
      const consent = await Consent.create({
        contract: "https://contract.sig.test/contracts/1",
        user: user._id,
        providerUserIdentifier,
        consumerUserIdentifier,
        consented: true,
        dataProvider: providerId,
        dataConsumer: consumerId,
        recipients: [],
        purposes: [
          {
            resource: "https://catalog.sig.test/softwareresources/1",
            serviceOffering: "https://catalog.sig.test/serviceofferings/2",
          },
        ],
        data: [
          {
            resource: "https://catalog.sig.test/dataresources/1",
            serviceOffering: "https://catalog.sig.test/serviceofferings/1",
          },
        ],
        status: "granted",
        privacyNotice: "65eed1cd59f9242b784f2494",
      });
      consentId = String(consent._id);
    });

    after(() => {
      nock.cleanAll();
    });

    it("signs the consent sent to the provider and keeps secrets out of it", async () => {
      let exported: any;
      nock("https://provider.sig.test")
        .post("/consent/export", (body) => {
          exported = body;
          return true;
        })
        .reply(200, {
          message: "OK",
          dataExchangeId: "5f6dd4e3495aebd3aca59529",
        });

      await supertest(serverInstance.app)
        .post(`/v1/consents/${consentId}/data-exchange`)
        .set("Authorization", providerJWT)
        .set("x-user-key", providerUserIdentifier)
        .expect(200);

      expect(exported).to.have.keys([
        "signedConsent",
        "encrypted",
        "consentSignature",
      ]);
      const header = JSON.parse(
        Buffer.from(
          exported.consentSignature.split(".")[0],
          "base64url"
        ).toString()
      );
      expect(header).to.include({ alg: "RS256", typ: "consent+jws" });

      const claims = checkSignature(exported);
      expect(claims.consentId).to.equal(consentId);
      expect(claims.exp - claims.iat).to.equal(3600);
      expect(claims.jti).to.be.a("string").and.not.empty;
      expect(claims.iss).to.be.a("string").and.not.empty;
      expect(claims.aud).to.have.members([
        sha256Url(provider.clientID),
        sha256Url(consumer.clientID),
      ]);

      const opened = openConsent(exported.signedConsent, exported.encrypted);
      expect(JSON.parse(opened)._id).to.equal(consentId);
      expect(opened).to.not.include("clientSecret");
      expect(opened).to.not.include(provider.clientSecret);
      expect(opened).to.not.include(provider.clientID);
      expect(opened).to.not.include(consumer.clientSecret);
    });

    it("keeps the provider secret out of the consent emitted after an email validation", async () => {
      const notice = await PrivacyNotice.create({
        contract: "https://contract.sig.test/contracts/2",
        dataProvider: provider.selfDescriptionURL,
        recipients: [],
        purposes: [],
        data: [],
      });
      const emailUserIdentifier = await UserIdentifier.create({
        attachedParticipant: consumerId,
        email: "sig-email-user@security.test",
        identifier: "sig-email-user",
      });
      const emailProviderUserIdentifier = await UserIdentifier.create({
        attachedParticipant: providerId,
        email: "sig-email-user@security.test",
        identifier: "sig-email-provider-user",
      });
      const raw = crypto.randomBytes(32).toString("hex");
      await PendingConsentValidation.create({
        token: sha256(raw),
        context: {
          privacyNotice: String(notice._id),
          dataProvider: providerId,
          dataConsumer: consumerId,
          providerUserIdentifier: String(emailProviderUserIdentifier._id),
          consumerUserIdentifier: String(emailUserIdentifier._id),
          triggerDataExchange: "true",
        },
        expiresAt: new Date(Date.now() + 60_000),
      });

      let exported: any;
      nock("https://provider.sig.test")
        .post("/consent/export", (body) => {
          exported = body;
          return true;
        })
        .reply(200, { message: "OK" });

      await supertest(serverInstance.app)
        .get(`/v1/consents/emailverification`)
        .query({ token: raw })
        .expect(200);

      checkSignature(exported);
      const opened = openConsent(exported.signedConsent, exported.encrypted);
      expect(opened).to.not.include("clientSecret");
      expect(opened).to.not.include(provider.clientSecret);
      expect(opened).to.not.include(provider.clientID);
    });

    it("only lets the data provider attach a token", async () => {
      await supertest(serverInstance.app)
        .post(`/v1/consents/${consentId}/token`)
        .set("Authorization", attackerJWT)
        .send({ token: "attacker-token", providerDataExchangeId: "x" })
        .expect(403);
      await supertest(serverInstance.app)
        .post(`/v1/consents/${consentId}/token`)
        .set("Authorization", consumerJWT)
        .send({ token: "consumer-token", providerDataExchangeId: "x" })
        .expect(403);
      const stored = await Consent.findById(consentId).lean();
      expect(stored.token).to.equal("");
    });

    it("signs the consent forwarded to the consumer once the token is attached", async () => {
      let imported: any;
      nock("https://consumer.sig.test")
        .post("/consent/import", (body) => {
          imported = body;
          return true;
        })
        .reply(200, { message: "OK" });

      await supertest(serverInstance.app)
        .post(`/v1/consents/${consentId}/token`)
        .set("Authorization", providerJWT)
        .send({
          token: exchangeToken,
          providerDataExchangeId: "5f6dd4e3495aebd3aca59529",
        })
        .expect(200);

      expect(imported.dataProviderEndpoint).to.equal(
        provider.endpoints.dataExport
      );
      const claims = checkSignature(imported);
      expect(claims.consentId).to.equal(consentId);
      const opened = JSON.parse(
        openConsent(imported.signedConsent, imported.encrypted)
      );
      expect(opened.token).to.equal(exchangeToken);
    });

    it("returns the authoritative consent to an entitled participant on validation", async () => {
      const response = await supertest(serverInstance.app)
        .post(`/v1/consents/${consentId}/validate`)
        .set("Authorization", providerJWT)
        .send({ token: exchangeToken })
        .expect(200);

      expect(response.body.verified).to.equal(true);
      expect(response.body.callerRoles).to.deep.equal(["provider"]);
      const { consent } = response.body;
      expect(consent._id).to.equal(consentId);
      expect(consent.status).to.equal("granted");
      expect(consent.contract).to.equal(
        "https://contract.sig.test/contracts/1"
      );
      expect(consent.dataProvider._id).to.equal(providerId);
      expect(consent.dataConsumer._id).to.equal(consumerId);
      expect(consent.dataConsumer.endpoints.dataImport).to.equal(
        consumer.endpoints.dataImport
      );
      expect(consent.providerUserIdentifier).to.deep.equal({
        _id: providerUserIdentifier,
        identifier: "sig-provider-user",
      });
      expect(consent.consumerUserIdentifier.identifier).to.equal(
        "sig-consumer-user"
      );
      expect(consent.data).to.deep.equal([
        {
          resource: "https://catalog.sig.test/dataresources/1",
          serviceOffering: "https://catalog.sig.test/serviceofferings/1",
        },
      ]);
      expect(JSON.stringify(response.body)).to.not.include("clientSecret");
      expect(JSON.stringify(response.body)).to.not.include(provider.clientID);
    });

    it("answers a token-less validation only to an entitled participant", async () => {
      const response = await supertest(serverInstance.app)
        .post(`/v1/consents/${consentId}/validate`)
        .set("Authorization", consumerJWT)
        .send({})
        .expect(200);
      expect(response.body.verified).to.equal(false);
      expect(response.body.callerRoles).to.deep.equal(["consumer"]);
      expect(response.body.consent._id).to.equal(consentId);

      await supertest(serverInstance.app)
        .post(`/v1/consents/${consentId}/validate`)
        .set("Authorization", attackerJWT)
        .send({})
        .expect(403);
    });

    it("does not disclose the consent to a participant that is not a party", async () => {
      const response = await supertest(serverInstance.app)
        .post(`/v1/consents/${consentId}/validate`)
        .set("Authorization", attackerJWT)
        .send({ token: exchangeToken })
        .expect(200);
      expect(response.body).to.not.have.property("consent");
      expect(response.body.callerRoles).to.deep.equal([]);
    });

    it("still refuses a wrong token", async () => {
      await supertest(serverInstance.app)
        .post(`/v1/consents/${consentId}/validate`)
        .set("Authorization", providerJWT)
        .send({ token: "not-the-token" })
        .expect(400);
      await supertest(serverInstance.app)
        .post(`/v1/consents/${consentId}/validate`)
        .set("Authorization", providerJWT)
        .send({ token: { $ne: "" } })
        .expect(400);
    });

    it("refuses to validate a revoked consent", async () => {
      await Consent.updateOne(
        { _id: consentId },
        { status: "revoked", consented: false }
      );
      const response = await supertest(serverInstance.app)
        .post(`/v1/consents/${consentId}/validate`)
        .set("Authorization", providerJWT)
        .send({ token: exchangeToken })
        .expect(403);
      expect(response.body.verified).to.equal(false);

      await supertest(serverInstance.app)
        .post(`/v1/consents/${consentId}/validate`)
        .set("Authorization", providerJWT)
        .send({})
        .expect(403);

      await supertest(serverInstance.app)
        .post(`/v1/consents/${consentId}/token`)
        .set("Authorization", providerJWT)
        .send({ token: "late-token", providerDataExchangeId: "x" })
        .expect(403);
    });
  });

  describe("CM-006 PDI ticket", () => {
    let ownerId: string;
    let ownerUserIdentifier: string;
    const rawOwnerJWT = () => ownerJWT.slice("Bearer ".length);

    /**
     * Requests a PDI ticket for the owner's user identifier.
     */
    const requestTicket = async () => {
      const response = await supertest(serverInstance.app)
        .post(`/v1/consents/pdi/ticket`)
        .set("Authorization", ownerJWT)
        .send({ userIdentifier: ownerUserIdentifier })
        .expect(201);
      return response.body.ticket as string;
    };

    before(async () => {
      process.env.PDI_ENDPOINT = "https://pdi.security.test/";
      delete process.env.ALLOW_PARTICIPANT_TOKEN_IN_QUERY;
      ownerId = String(
        (await Participant.findOne({ clientID: owner.clientID }).lean())._id
      );
      const registered = await supertest(serverInstance.app)
        .post(`/v1/users/register`)
        .set("Authorization", ownerJWT)
        .send({ email: "pdi-user@security.test", identifier: "pdi-user" });
      ownerUserIdentifier = registered.body._id;
    });

    afterEach(() => {
      delete process.env.ALLOW_PARTICIPANT_TOKEN_IN_QUERY;
    });

    it("requires participant header authentication to issue a ticket", async () => {
      await supertest(serverInstance.app)
        .post(`/v1/consents/pdi/ticket`)
        .send({ userIdentifier: ownerUserIdentifier })
        .expect(401);
      await supertest(serverInstance.app)
        .post(`/v1/consents/pdi/ticket`)
        .query({ participant: rawOwnerJWT() })
        .send({ userIdentifier: ownerUserIdentifier })
        .expect(401);
    });

    it("refuses a ticket for a user identifier of another participant", async () => {
      await supertest(serverInstance.app)
        .post(`/v1/consents/pdi/ticket`)
        .set("Authorization", attackerJWT)
        .send({ userIdentifier: ownerUserIdentifier })
        .expect(403);
      await supertest(serverInstance.app)
        .post(`/v1/consents/pdi/ticket`)
        .set("Authorization", ownerJWT)
        .send({ userIdentifier: { $ne: null } })
        .expect(400);
    });

    it("stores only the hash of the ticket with a short expiry", async () => {
      const ticket = await requestTicket();
      expect(ticket).to.match(/^[a-f0-9]{64}$/);
      expect(await PdiTicket.findOne({ token: ticket }).lean()).to.equal(null);
      const stored = await PdiTicket.findOne({ token: sha256(ticket) }).lean();
      expect(String(stored.participant)).to.equal(ownerId);
      expect(String(stored.userIdentifier)).to.equal(ownerUserIdentifier);
      expect(stored.expiresAt.getTime() - Date.now()).to.be.within(1, 60_000);
    });

    it("exchanges a ticket once, without any participant credential or session", async () => {
      const ticket = await requestTicket();
      const agent = supertest.agent(serverInstance.app);

      const response = await agent
        .get(`/v1/consents/pdi/iframe`)
        .query({ ticket })
        .expect(302);
      const location = new URL(response.headers.location);
      expect(location.origin).to.equal("https://pdi.security.test");
      expect(location.searchParams.get("userIdentifier")).to.equal(
        ownerUserIdentifier
      );
      expect(location.searchParams.get("participant")).to.equal(ownerId);
      expect(response.headers.location).to.not.include(rawOwnerJWT());
      expect(response.headers.location).to.not.include(ticket);
      expect(response.headers["set-cookie"]).to.equal(undefined);

      await agent.get(`/v1/participants/me`).expect(401);
      await agent.get(`/v1/consents/exchanges/provider`).expect(401);
      await agent
        .get(`/v1/consents/participants/${ownerUserIdentifier}/`)
        .expect(401);

      await agent.get(`/v1/consents/pdi/iframe`).query({ ticket }).expect(401);
    });

    it("ignores a user identifier passed next to the ticket", async () => {
      const ticket = await requestTicket();
      const response = await supertest(serverInstance.app)
        .get(`/v1/consents/pdi/iframe`)
        .query({ ticket, userIdentifier: "65eed1cd59f9242b784f2494" })
        .expect(302);
      expect(
        new URL(response.headers.location).searchParams.get("userIdentifier")
      ).to.equal(ownerUserIdentifier);
    });

    it("rejects an expired, unknown or malformed ticket", async () => {
      const raw = crypto.randomBytes(32).toString("hex");
      await PdiTicket.create({
        token: sha256(raw),
        participant: ownerId,
        userIdentifier: ownerUserIdentifier,
        expiresAt: new Date(Date.now() - 1000),
      });
      await supertest(serverInstance.app)
        .get(`/v1/consents/pdi/iframe`)
        .query({ ticket: raw })
        .expect(401);
      await supertest(serverInstance.app)
        .get(`/v1/consents/pdi/iframe`)
        .query({ ticket: crypto.randomBytes(32).toString("hex") })
        .expect(401);
      await supertest(serverInstance.app)
        .get(`/v1/consents/pdi/iframe?ticket[$ne]=x`)
        .expect(401);
    });

    it("rejects a participant JWT in the query string by default", async () => {
      await supertest(serverInstance.app)
        .get(`/v1/consents/pdi/iframe`)
        .query({
          participant: rawOwnerJWT(),
          userIdentifier: ownerUserIdentifier,
        })
        .expect(401);
      await supertest(serverInstance.app)
        .get(`/v1/participants/me`)
        .query({ participant: rawOwnerJWT() })
        .expect(401);
    });

    it("limits the ALLOW_PARTICIPANT_TOKEN_IN_QUERY bridge to the PDI entry route, without session", async () => {
      process.env.ALLOW_PARTICIPANT_TOKEN_IN_QUERY = "true";
      const agent = supertest.agent(serverInstance.app);
      const response = await agent
        .get(`/v1/consents/pdi/iframe`)
        .query({
          participant: rawOwnerJWT(),
          userIdentifier: ownerUserIdentifier,
        })
        .expect(302);
      expect(response.headers["set-cookie"]).to.equal(undefined);
      await agent.get(`/v1/participants/me`).expect(401);
      await agent
        .get(`/v1/participants/me`)
        .query({ participant: rawOwnerJWT() })
        .expect(401);
    });

    it("does not turn a header-authenticated call into a participant session", async () => {
      const agent = supertest.agent(serverInstance.app);
      const first = await agent
        .get(`/v1/participants/me`)
        .set("Authorization", ownerJWT)
        .expect(200);
      expect(first.headers["set-cookie"]).to.equal(undefined);
      expect(first.body).to.not.have.property("clientSecret");
      await agent.get(`/v1/participants/me`).expect(401);
    });

    it("redacts the ticket and participant query params from access logs", () => {
      expect(
        redactSensitiveQuery(
          "/v1/consents/pdi/iframe?ticket=abc123&privacyNoticeId=42&participant=e.y.j"
        )
      ).to.equal(
        "/v1/consents/pdi/iframe?ticket=[REDACTED]&privacyNoticeId=42&participant=[REDACTED]"
      );
      expect(
        redactSensitiveQuery("/v1/consents/exchanges/user?participantId=42")
      ).to.equal("/v1/consents/exchanges/user?participantId=42");
    });
  });
});
