import { NextFunction, Request, Response } from "express";
import { isValidObjectId } from "mongoose";
import Consent from "../models/Consent/Consent.model";

/**
 * Consent filter of a participant acting on behalf of a user: only the consents it is a party to, null otherwise
 */
export const delegationConsentScope = (req: Request) =>
  req.delegation
    ? {
        $or: [
          { dataProvider: req.delegation.participant },
          { dataConsumer: req.delegation.participant },
        ],
      }
    : null;

/**
 * Consent filter of the authenticated caller: its own consents, narrowed to the acting participant's ones when delegated.
 * A participant also reaches the consents made with the identifier it acts with, so that an identifier
 * linked to several accounts of the same person gives the same result whichever account is resolved.
 */
export const callerConsentFilter = (req: Request) => {
  const and: object[] = [];
  if (req.user?.id && req.delegation) {
    and.push({
      $or: [
        { user: req.user.id },
        { consumerUserIdentifier: req.delegation.userIdentifier },
        { providerUserIdentifier: req.delegation.userIdentifier },
      ],
    });
  } else if (req.user?.id) {
    and.push({ user: req.user.id });
  } else if (req.userIdentifier?.id) {
    and.push({
      $or: [
        { consumerUserIdentifier: req.userIdentifier.id },
        { providerUserIdentifier: req.userIdentifier.id },
      ],
    });
  } else {
    return null;
  }
  const scope = delegationConsentScope(req);
  if (scope) and.push(scope);
  return { $and: and };
};

/**
 * Lets the request through only if the consent of the given route param belongs to the caller (404 otherwise)
 */
export const requireCallerConsent =
  (param: string) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const consentId = req.params[param];
      const filter = callerConsentFilter(req);
      if (!filter)
        return res.status(401).json({ error: "user unauthenticated" });
      if (!isValidObjectId(consentId))
        return res.status(404).json({ error: "Consent not found" });

      const owned = await Consent.exists({ _id: consentId, ...filter });
      if (!owned) return res.status(404).json({ error: "Consent not found" });
      return next();
    } catch (err) {
      next(err);
    }
  };
