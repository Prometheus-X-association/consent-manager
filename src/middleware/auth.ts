import { NextFunction, Request, Response } from "express";
import jwt, { JwtPayload } from "jsonwebtoken";
import Participant from "../models/Participant/Participant.model";
import UserIdentifier from "../models/UserIdentifier/UserIdentifier.model";
import User from "../models/User/User.model";
import { isValidObjectId } from "mongoose";
import PdiTicket, { hashPdiTicket } from "../models/PdiTicket/PdiTicket.model";
import { Logger } from "../libs/loggers";

type DecodedServiceJWT = {
  serviceKey: string;
};

type AsyncMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction
) => Promise<unknown>;

/**
 * Forwards errors thrown by an async auth middleware to the error handler
 */
const catchAuthErrors =
  (middleware: AsyncMiddleware) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await middleware(req, res, next);
    } catch (err) {
      next(err);
    }
  };

type AuthFailure = { status: number; body: Record<string, unknown> };

type ParticipantAuth = { participantId: string; decodedToken?: JwtPayload };

/**
 * Authenticates the participant behind the Bearer token: a JWT issued by this consent manager
 * at participant login, or a JWT signed by the connector with its clientSecret
 */
const authenticateParticipant = async (
  req: Request
): Promise<ParticipantAuth | AuthFailure> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return {
      status: 401,
      body: { message: "Authorization header missing or invalid" },
    };
  }

  const token = authHeader.slice(7);
  const data = token.split(".");

  if (data.length < 3) {
    return {
      status: 401,
      body: { message: "'" + token + "' is not a valid authorization token" },
    };
  }

  let authObject: DecodedServiceJWT;
  try {
    authObject = JSON.parse(Buffer.from(data[1], "base64").toString());
  } catch (error) {
    return { status: 401, body: { message: "Invalid or expired token" } };
  }

  if (!authObject || typeof authObject !== "object") {
    return { status: 401, body: { message: "Invalid or expired token" } };
  }

  if (!authObject.serviceKey) {
    try {
      const decodedToken = jwt.verify(
        token,
        process.env.JWT_SECRET_KEY
      ) as JwtPayload;
      return { participantId: decodedToken.sub, decodedToken };
    } catch (error) {
      return { status: 401, body: { message: "Invalid or expired token" } };
    }
  }

  const { serviceKey } = authObject;

  if (typeof serviceKey !== "string") {
    return {
      status: 401,
      body: { success: false, message: "Unauthorized resource" },
    };
  }

  const participant = await Participant.findOne({
    clientID: serviceKey,
  }).lean();

  if (!participant)
    return {
      status: 401,
      body: { success: false, message: "Unauthorized resource" },
    };

  try {
    const decoded = jwt.verify(token, participant.clientSecret);
    if (!decoded) {
      return {
        status: 401,
        body: { error: "token-decode-error", message: "Unauthorized resource" },
      };
    }
    return { participantId: participant._id.toString() };
  } catch (error) {
    return { status: 401, body: { error, message: "Unauthorized resource" } };
  }
};

const isAuthFailure = (value: object): value is AuthFailure =>
  "status" in value;

const participantJWTMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const auth = await authenticateParticipant(req);
  if (isAuthFailure(auth)) return res.status(auth.status).json(auth.body);

  if (auth.decodedToken) req.decodedToken = auth.decodedToken;
  req.userParticipant = { id: auth.participantId };
  return next();
};

export const verifyParticipantJWT = catchAuthErrors(participantJWTMiddleware);

const pdiEntryMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const { ticket, participant } = req.query;

  if (ticket !== undefined) {
    if (typeof ticket !== "string" || !/^[a-f0-9]{64}$/.test(ticket)) {
      return res.status(401).json({ message: "Invalid or expired ticket" });
    }
    const consumed = await PdiTicket.findOneAndDelete({
      token: hashPdiTicket(ticket),
      expiresAt: { $gt: new Date() },
    }).lean();
    if (!consumed) {
      return res.status(401).json({ message: "Invalid or expired ticket" });
    }
    req.pdiTicket = {
      participant: String(consumed.participant),
      userIdentifier: String(consumed.userIdentifier),
    };
    return next();
  }

  if (participant !== undefined && !req.headers.authorization) {
    if (
      process.env.ALLOW_PARTICIPANT_TOKEN_IN_QUERY !== "true" ||
      typeof participant !== "string"
    ) {
      return res.status(401).json({
        message: "Participant token in query string is not accepted",
      });
    }
    req.headers.authorization = `Bearer ${participant}`;
  }

  return participantJWTMiddleware(req, res, next);
};

/**
 * Authenticates the PDI entry route.
 * A ticket is consumed and only yields its (participant, userIdentifier) binding: no participant credential, no session.
 * A participant JWT is accepted from the Authorization header, and from the query string only when ALLOW_PARTICIPANT_TOKEN_IN_QUERY is "true".
 */
export const verifyPdiEntry = catchAuthErrors(pdiEntryMiddleware);

/**
 * Resolves the x-user-key identifier of a participant acting for one of its users.
 * The Bearer token must authenticate the participant the identifier is attached to;
 * without it the key is only accepted when ALLOW_UNAUTHENTICATED_USER_KEY is "true" (migration of the connectors),
 * with a warning naming the participant whose connector is not updated yet.
 * The request is then bound to that participant through req.delegation.
 */
const resolveDelegatedIdentifier = async (
  req: Request,
  unknownIdentifierMessage: string
) => {
  const key = req.headers["x-user-key"];
  if (typeof key !== "string" || !isValidObjectId(key)) {
    return { status: 401, body: { message: unknownIdentifierMessage } };
  }

  const userIdentifier = await UserIdentifier.findById(key).lean();
  if (!userIdentifier) {
    return { status: 401, body: { message: unknownIdentifierMessage } };
  }

  const ownerId = String(userIdentifier.attachedParticipant);

  if (req.headers.authorization) {
    const auth = await authenticateParticipant(req);
    if (isAuthFailure(auth)) return auth;
    if (auth.participantId !== ownerId) {
      return {
        status: 403,
        body: {
          message: "This user identifier is not attached to the participant",
        },
      };
    }
  } else if (process.env.ALLOW_UNAUTHENTICATED_USER_KEY !== "true") {
    return {
      status: 401,
      body: {
        message: "x-user-key requires the participant Authorization header",
      },
    };
  } else {
    Logger.warn({
      message: `x-user-key accepted without participant authentication for participant ${ownerId}: its connector must be updated before ALLOW_UNAUTHENTICATED_USER_KEY is removed`,
      location: "auth.resolveDelegatedIdentifier",
    });
  }

  req.delegation = {
    participant: ownerId,
    userIdentifier: String(userIdentifier._id),
  };
  return { userIdentifier };
};

const userKeyMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  if (!req.headers["x-user-key"]) {
    return res
      .status(401)
      .json({ message: "Authorization header missing or invalid" });
  }

  const resolved = await resolveDelegatedIdentifier(
    req,
    "User Identifier does not exists in the consent manager."
  );
  if (isAuthFailure(resolved))
    return res.status(resolved.status).json(resolved.body);

  req.userIdentifier = { id: resolved.userIdentifier._id };
  return next();
};

export const verifyUserKey = catchAuthErrors(userKeyMiddleware);

/**
 * Finds the user linked to an identifier, linking it first to the autonomous or completed account
 * that has the same email. An incomplete guardian-managed account may share its email with its guardian:
 * it is never auto-linked. The participant session stays bound to its own consents by req.delegation.
 */
const findOrLinkUser = async (userIdentifier: { _id: any; email?: string }) => {
  const linked = await User.findOne({
    identifiers: { $in: userIdentifier._id },
  });
  if (linked) return linked;
  if (!userIdentifier.email) return null;

  const sameEmail = await User.findOne({
    email: userIdentifier.email,
    $or: [{ guardian: { $eq: null } }, { password: { $exists: true } }],
  });
  if (!sameEmail) return null;

  if (
    !sameEmail.identifiers.some(
      (id) => String(id) === String(userIdentifier._id)
    )
  ) {
    sameEmail.identifiers.push(userIdentifier._id);
    await sameEmail.save();
  }
  return sameEmail;
};

/**
 * Authenticates a user: through a participant acting for it (x-user-key), its session or its OAuth token.
 * An identifier with no user yet (registered on one side of the contract only) is passed on as
 * req.userIdentifier so that the controller drives the registration.
 */
const userJWTMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  if (req.headers["x-user-key"]) {
    const resolved = await resolveDelegatedIdentifier(
      req,
      "Invalid or expired token"
    );
    if (isAuthFailure(resolved))
      return res.status(resolved.status).json(resolved.body);

    const user = await findOrLinkUser(resolved.userIdentifier);
    if (user) {
      req.user = { id: user._id };
    } else {
      req.userIdentifier = { id: resolved.userIdentifier._id };
    }
    return next();
  }

  if (req.session.user) {
    req.user = {
      id: req.session.user.id,
    };
    return next();
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res
      .status(401)
      .json({ message: "Authorization header missing or invalid" });
  }

  const token = authHeader.slice(7);

  try {
    const decodedToken = jwt.verify(
      token,
      process.env.OAUTH_SECRET_KEY
    ) as JwtPayload;

    req.decodedToken = decodedToken;
    req.user = {
      id: decodedToken.sub,
    };

    return next();
  } catch (error) {
    return res.status(401).json({ message: "Invalid or expired token" });
  }
};

export const verifyUserJWT = catchAuthErrors(userJWTMiddleware);

/**
 * Refuses a request made by a participant on behalf of a user (x-user-key):
 * for routes that manage the account itself rather than the participant's consents
 */
export const refuseDelegatedSession = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  if (req.delegation) {
    return res.status(403).json({
      message: "Not available to a participant acting on behalf of a user",
    });
  }
  return next();
};

/**
 * Authenticates the user for routes that manage the account itself: a participant acting with x-user-key is refused
 */
export const verifyUserSession = [verifyUserJWT, refuseDelegatedSession];
