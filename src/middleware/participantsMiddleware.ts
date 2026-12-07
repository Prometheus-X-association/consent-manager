import { NextFunction, Request, Response } from "express";
import { isObjectID } from "./objectIdFormatCheck";
import User from "../models/User/User.model";
import UserIdentifier from "../models/UserIdentifier/UserIdentifier.model";
import { NotFoundError } from "../errors/NotFoundError";

/**
 * Sets req.user.id to the actual user attached
 * to the userIdentifier passed in by the participant,
 * which must own that identifier: the request is then bound to its consents (req.delegation)
 */
export const setUserIdForParticipant = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const userIdentifier = req.params.userId;
    isObjectID(userIdentifier);

    const owned = await UserIdentifier.exists({
      _id: userIdentifier,
      attachedParticipant: req.userParticipant?.id,
    });
    if (!owned) {
      return res.status(403).json({
        code: 403,
        error: "Forbidden",
        message: "This user identifier is not attached to the participant",
      });
    }

    const user = await User.findOne({ identifiers: userIdentifier });
    if (!user) {
      return res.status(404).json({
        code: 404,
        error: "Resource not found",
        message: `User with userIdentifier ${userIdentifier} not found`,
      });
    }

    req.user = {
      id: user._id,
    };
    req.delegation = {
      participant: String(req.userParticipant.id),
      userIdentifier: String(userIdentifier),
    };
    next();
  } catch (err) {
    next(err);
  }
};
