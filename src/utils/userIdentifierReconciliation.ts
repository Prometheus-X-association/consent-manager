import Consent from "../models/Consent/Consent.model";
import Participant from "../models/Participant/Participant.model";
import User from "../models/User/User.model";
import UserIdentifier from "../models/UserIdentifier/UserIdentifier.model";

const REPORTED_IDS_LIMIT = 100;

type IdList = { count: number; ids: string[] };

export type ReconciliationReport = {
  applied: boolean;
  identifiers: {
    total: number;
    /** Identifiers attached to no existing participant, re-attached from their consents */
    participantRestored: IdList;
    /** Identifiers attached to no existing participant that no consent can attribute */
    participantUnresolved: IdList;
    /** Identifiers linked to the existing user that has the same email */
    linkedToUser: IdList;
    /** Identifiers of several participants sharing an email, grouped in a new user */
    groupedInNewUser: IdList;
    /** Identifiers left as is: several users match their email */
    ambiguous: IdList;
    /** Identifiers linked to more than one user */
    linkedToSeveralUsers: IdList;
  };
  usersCreated: number;
  consents: {
    total: number;
    /** Consents whose user owns neither of their user identifiers */
    userMismatch: IdList;
    /** Consents whose user identifier belongs to a participant that is not the matching party */
    identifierNotParty: IdList;
  };
};

const emptyList = (): IdList => ({ count: 0, ids: [] });

const report = (list: IdList, id: unknown) => {
  list.count += 1;
  if (list.ids.length < REPORTED_IDS_LIMIT) list.ids.push(String(id));
};

type UserSummary = {
  _id: unknown;
  email?: string;
  identifiers: string[];
  /** A guardian-managed account not completed yet: never a target of the email link */
  incomplete: boolean;
};

/**
 * Finds the single participant a detached identifier belongs to, from the consents that use it
 */
const participantFromConsents = async (
  identifierId: unknown,
  participants: Set<string>
) => {
  const [asProvider, asConsumer] = await Promise.all([
    Consent.distinct("dataProvider", { providerUserIdentifier: identifierId }),
    Consent.distinct("dataConsumer", { consumerUserIdentifier: identifierId }),
  ]);
  const candidates = new Set(
    [...asProvider, ...asConsumer]
      .map(String)
      .filter((id) => participants.has(id))
  );
  return candidates.size === 1 ? [...candidates][0] : null;
};

/**
 * Brings the user identifiers created before the participant-bound x-user-key in line with it, so that
 * existing users keep working without any action from the participants:
 * re-attaches identifiers to their participant, links identifiers to the user that has the same email
 * (same rules as at registration and on first use: a new user is only created once two participants
 * declared the same email) and reports the consents these rules cannot reach.
 * Nothing is written unless `apply` is true; running it again changes nothing more.
 */
export const reconcileUserIdentifiers = async ({
  apply = false,
}: { apply?: boolean } = {}): Promise<ReconciliationReport> => {
  const result: ReconciliationReport = {
    applied: apply,
    identifiers: {
      total: 0,
      participantRestored: emptyList(),
      participantUnresolved: emptyList(),
      linkedToUser: emptyList(),
      groupedInNewUser: emptyList(),
      ambiguous: emptyList(),
      linkedToSeveralUsers: emptyList(),
    },
    usersCreated: 0,
    consents: {
      total: 0,
      userMismatch: emptyList(),
      identifierNotParty: emptyList(),
    },
  };

  const participants = new Set((await Participant.distinct("_id")).map(String));

  const identifiers: {
    _id: unknown;
    email?: string;
    attachedParticipant?: unknown;
  }[] = await UserIdentifier.find()
    .select("_id email attachedParticipant")
    .lean();
  result.identifiers.total = identifiers.length;

  const participantOf = new Map<string, string>();
  for (const identifier of identifiers) {
    const id = String(identifier._id);
    const attached = identifier.attachedParticipant
      ? String(identifier.attachedParticipant)
      : "";
    if (participants.has(attached)) {
      participantOf.set(id, attached);
      continue;
    }
    const restored = await participantFromConsents(
      identifier._id,
      participants
    );
    if (!restored) {
      report(result.identifiers.participantUnresolved, id);
      continue;
    }
    participantOf.set(id, restored);
    report(result.identifiers.participantRestored, id);
    if (apply) {
      await UserIdentifier.updateOne(
        { _id: identifier._id },
        { $set: { attachedParticipant: restored } }
      );
    }
  }

  const users: UserSummary[] = (
    await User.aggregate([
      {
        $project: {
          email: 1,
          identifiers: 1,
          guardian: 1,
          hasPassword: { $ne: [{ $type: "$password" }, "missing"] },
        },
      },
    ])
  ).map((user) => ({
    _id: user._id,
    email: user.email,
    identifiers: (user.identifiers ?? []).map(String),
    incomplete: !!user.guardian && !user.hasPassword,
  }));

  const usersOfIdentifier = new Map<string, UserSummary[]>();
  const usersOfEmail = new Map<string, UserSummary[]>();
  const push = <K>(map: Map<K, UserSummary[]>, key: K, user: UserSummary) =>
    map.set(key, [...(map.get(key) ?? []), user]);
  for (const user of users) {
    for (const id of user.identifiers) push(usersOfIdentifier, id, user);
    if (user.email && !user.incomplete) push(usersOfEmail, user.email, user);
  }

  for (const [id, owners] of usersOfIdentifier) {
    if (owners.length > 1) report(result.identifiers.linkedToSeveralUsers, id);
  }

  const identifiersOfEmail = new Map<string, string[]>();
  for (const identifier of identifiers) {
    const id = String(identifier._id);
    if (!identifier.email || !participantOf.has(id)) continue;
    identifiersOfEmail.set(identifier.email, [
      ...(identifiersOfEmail.get(identifier.email) ?? []),
      id,
    ]);
  }

  for (const [email, group] of identifiersOfEmail) {
    const unlinked = group.filter((id) => !usersOfIdentifier.has(id));
    if (unlinked.length === 0) continue;

    const owners = group.flatMap((id) => usersOfIdentifier.get(id) ?? []);
    const candidates = new Map<string, UserSummary>();
    for (const user of [...owners, ...(usersOfEmail.get(email) ?? [])]) {
      candidates.set(String(user._id), user);
    }

    if (candidates.size > 1 || owners.some((user) => user.incomplete)) {
      for (const id of unlinked) report(result.identifiers.ambiguous, id);
      continue;
    }

    if (candidates.size === 1) {
      const [user] = [...candidates.values()];
      for (const id of unlinked) {
        report(result.identifiers.linkedToUser, id);
        user.identifiers.push(id);
        push(usersOfIdentifier, id, user);
      }
      if (apply) {
        await User.updateOne(
          { _id: user._id },
          { $addToSet: { identifiers: { $each: unlinked } } }
        );
      }
      continue;
    }

    if (new Set(group.map((id) => participantOf.get(id))).size < 2) continue;

    result.usersCreated += 1;
    const created: UserSummary = {
      _id: `new:${email}`,
      email,
      identifiers: [...group],
      incomplete: false,
    };
    if (apply) {
      const user = await new User({ email, identifiers: group }).save();
      created._id = user._id;
    }
    for (const id of group) {
      report(result.identifiers.groupedInNewUser, id);
      push(usersOfIdentifier, id, created);
    }
  }

  const cursor = Consent.find()
    .select(
      "user providerUserIdentifier consumerUserIdentifier dataProvider dataConsumer"
    )
    .lean()
    .cursor();
  for await (const consent of cursor) {
    result.consents.total += 1;
    const provider = consent.providerUserIdentifier
      ? String(consent.providerUserIdentifier)
      : "";
    const consumer = consent.consumerUserIdentifier
      ? String(consent.consumerUserIdentifier)
      : "";

    const owners = [provider, consumer]
      .filter(Boolean)
      .flatMap((id) => usersOfIdentifier.get(id) ?? []);
    if (
      consent.user &&
      !owners.some((user) => String(user._id) === String(consent.user))
    ) {
      report(result.consents.userMismatch, consent._id);
    }

    const outsideParty = (identifier: string, party: unknown) =>
      !!identifier &&
      participantOf.has(identifier) &&
      participantOf.get(identifier) !== String(party);
    if (
      outsideParty(provider, consent.dataProvider) ||
      outsideParty(consumer, consent.dataConsumer)
    ) {
      report(result.consents.identifierNotParty, consent._id);
    }
  }

  return result;
};
