import { expect } from "chai";
import mongoose, { Types } from "mongoose";
import Consent from "../models/Consent/Consent.model";
import Participant from "../models/Participant/Participant.model";
import User from "../models/User/User.model";
import UserIdentifier from "../models/UserIdentifier/UserIdentifier.model";
import { reconcileUserIdentifiers } from "../utils/userIdentifierReconciliation";

describe("Reconciliation of existing user identifiers", () => {
  const id = () => new Types.ObjectId();
  const participantA = id();
  const participantB = id();
  const unknownParticipant = id();

  const sharedA = id();
  const sharedB = id();
  const ofExistingUser = id();
  const alone = id();
  const detached = id();
  const lost = id();
  const ambiguous = id();
  const ofGuardian = id();
  const childIdentifier = id();

  const existingUser = id();
  const twinOne = id();
  const twinTwo = id();
  const child = id();

  const ownedConsent = id();
  const foreignUserConsent = id();
  const wrongPartyConsent = id();
  const detachedConsent = id();

  /**
   * Returns the identifiers of a user as strings.
   */
  const identifiersOf = async (userId: Types.ObjectId) =>
    ((await User.findById(userId).lean())?.identifiers ?? []).map(String);

  before(async () => {
    if (mongoose.connection.readyState !== 1) {
      await mongoose.connect(process.env.MONGO_URI_TEST);
    }
    await mongoose.connection.db.dropDatabase();

    await Participant.collection.insertMany([
      { _id: participantA, legalName: "A", clientID: "a", clientSecret: "a" },
      { _id: participantB, legalName: "B", clientID: "b", clientSecret: "b" },
    ]);

    await UserIdentifier.collection.insertMany([
      {
        _id: sharedA,
        attachedParticipant: participantA,
        email: "shared@rec.test",
      },
      {
        _id: sharedB,
        attachedParticipant: participantB,
        email: "shared@rec.test",
      },
      {
        _id: ofExistingUser,
        attachedParticipant: participantA,
        email: "known@rec.test",
      },
      {
        _id: alone,
        attachedParticipant: participantA,
        email: "alone@rec.test",
      },
      {
        _id: detached,
        attachedParticipant: unknownParticipant,
        identifier: "legacy",
      },
      { _id: lost, identifier: "lost" },
      {
        _id: ambiguous,
        attachedParticipant: participantB,
        email: "twin@rec.test",
      },
      {
        _id: ofGuardian,
        attachedParticipant: participantA,
        email: "family@rec.test",
      },
      {
        _id: childIdentifier,
        attachedParticipant: participantB,
        email: "family@rec.test",
      },
    ]);

    await User.collection.insertMany([
      {
        _id: existingUser,
        email: "known@rec.test",
        password: "hash",
        identifiers: [],
        guardian: null,
      },
      {
        _id: twinOne,
        email: "twin@rec.test",
        password: "hash",
        identifiers: [],
        guardian: null,
      },
      {
        _id: twinTwo,
        email: "twin@rec.test",
        password: "hash",
        identifiers: [],
        guardian: null,
      },
      {
        _id: child,
        email: "family@rec.test",
        identifiers: [childIdentifier],
        guardian: existingUser,
      },
    ]);

    await Consent.collection.insertMany([
      {
        _id: ownedConsent,
        user: existingUser,
        providerUserIdentifier: ofExistingUser,
        dataProvider: participantA,
        dataConsumer: participantB,
      },
      {
        _id: foreignUserConsent,
        user: twinOne,
        providerUserIdentifier: alone,
        dataProvider: participantA,
        dataConsumer: participantB,
      },
      {
        _id: wrongPartyConsent,
        providerUserIdentifier: sharedB,
        dataProvider: participantA,
        dataConsumer: participantB,
      },
      {
        _id: detachedConsent,
        providerUserIdentifier: detached,
        dataProvider: participantA,
        dataConsumer: participantB,
      },
    ]);
  });

  it("reports what it would do without writing anything", async () => {
    const usersBefore = await User.countDocuments();

    const report = await reconcileUserIdentifiers();

    expect(report.applied).to.equal(false);
    expect(report.identifiers.total).to.equal(9);
    expect(report.identifiers.participantRestored.ids).to.deep.equal([
      String(detached),
    ]);
    expect(report.identifiers.participantUnresolved.ids).to.deep.equal([
      String(lost),
    ]);
    expect(report.identifiers.linkedToUser.ids).to.deep.equal([
      String(ofExistingUser),
    ]);
    expect(report.identifiers.groupedInNewUser.ids).to.have.members([
      String(sharedA),
      String(sharedB),
    ]);
    expect(report.usersCreated).to.equal(1);
    expect(report.identifiers.ambiguous.ids).to.have.members([
      String(ambiguous),
      String(ofGuardian),
    ]);
    expect(report.consents.userMismatch.ids).to.deep.equal([
      String(foreignUserConsent),
    ]);
    expect(report.consents.identifierNotParty.ids).to.deep.equal([
      String(wrongPartyConsent),
    ]);

    expect(await User.countDocuments()).to.equal(usersBefore);
    expect(await identifiersOf(existingUser)).to.deep.equal([]);
    const untouched = await UserIdentifier.findById(detached).lean();
    expect(String(untouched.attachedParticipant)).to.equal(
      String(unknownParticipant)
    );
  });

  it("re-attaches and links the existing identifiers when applied", async () => {
    const report = await reconcileUserIdentifiers({ apply: true });
    expect(report.applied).to.equal(true);

    const restored = await UserIdentifier.findById(detached).lean();
    expect(String(restored.attachedParticipant)).to.equal(String(participantA));

    expect(await identifiersOf(existingUser)).to.deep.equal([
      String(ofExistingUser),
    ]);

    const grouped = await User.find({ email: "shared@rec.test" }).lean();
    expect(grouped).to.have.length(1);
    expect(grouped[0].identifiers.map(String)).to.have.members([
      String(sharedA),
      String(sharedB),
    ]);
  });

  it("leaves alone what the live rules would not link", async () => {
    expect(await User.countDocuments({ email: "alone@rec.test" })).to.equal(0);
    expect(await identifiersOf(twinOne)).to.deep.equal([]);
    expect(await identifiersOf(twinTwo)).to.deep.equal([]);
    expect(await identifiersOf(child)).to.deep.equal([String(childIdentifier)]);
    expect(await User.countDocuments({ identifiers: ofGuardian })).to.equal(0);
    const stillLost = await UserIdentifier.findById(lost).lean();
    expect(stillLost.attachedParticipant).to.equal(undefined);
  });

  it("changes nothing more when run again", async () => {
    const usersBefore = await User.countDocuments();

    const report = await reconcileUserIdentifiers({ apply: true });

    expect(report.identifiers.participantRestored.count).to.equal(0);
    expect(report.identifiers.linkedToUser.count).to.equal(0);
    expect(report.identifiers.groupedInNewUser.count).to.equal(0);
    expect(report.usersCreated).to.equal(0);
    expect(await User.countDocuments()).to.equal(usersBefore);
  });
});
