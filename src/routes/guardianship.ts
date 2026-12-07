import { Router } from "express";
import { verifyUserSession } from "../middleware/auth";
import {
  verifyGuardianship,
  verifyGuardianshipForConsent,
} from "../middleware/guardianship";
import {
  completeChildAccount,
  confirmGuardianship,
  getChild,
  getChildConsentById,
  getChildConsents,
  giveChildConsent,
  inviteChildCompletion,
  listChildren,
  listMyGuardians,
  reConfirmChildConsent,
  refuseChildConsent,
  removeGuardianship,
  removeMyGuardian,
  revokeChildConsent,
  terminateChildConsent,
  validateClaimToken,
  validatePendingGuardianship,
} from "../controllers/guardianshipController";

const r: Router = Router();

// Autonomous (completed) user managing their own guardian
r.get("/guardians", verifyUserSession, listMyGuardians);
r.delete("/guardians/:parentId", verifyUserSession, removeMyGuardian);

// Public account completion ("claim") flow
r.get("/claim/:token", validateClaimToken);
r.post("/claim/:token", completeChildAccount);

// Public / authenticated guardianship validation flow (initiated by connector)
r.get("/validate/:token", validatePendingGuardianship);
r.post("/validate/:token", verifyUserSession, confirmGuardianship);

// Guardian managing their managed accounts
r.get("/children", verifyUserSession, listChildren);
r.get("/children/:childId", verifyUserSession, verifyGuardianship, getChild);
r.delete(
  "/children/:childId",
  verifyUserSession,
  verifyGuardianship,
  removeGuardianship
);
r.post(
  "/children/:childId/invite",
  verifyUserSession,
  verifyGuardianship,
  inviteChildCompletion
);

// Managed account consents
r.get(
  "/children/:childId/consents",
  verifyUserSession,
  verifyGuardianship,
  getChildConsents
);
r.get(
  "/children/:childId/consents/:id",
  verifyUserSession,
  verifyGuardianship,
  getChildConsentById
);
r.post(
  "/children/:childId/consents",
  verifyUserSession,
  verifyGuardianship,
  giveChildConsent
);
r.delete(
  "/children/:childId/consents/:consentId",
  verifyUserSession,
  verifyGuardianshipForConsent,
  revokeChildConsent
);
r.post(
  "/children/:childId/consents/:consentId/refuse",
  verifyUserSession,
  verifyGuardianshipForConsent,
  refuseChildConsent
);
r.post(
  "/children/:childId/consents/:consentId/re-confirm",
  verifyUserSession,
  verifyGuardianshipForConsent,
  reConfirmChildConsent
);
r.post(
  "/children/:childId/consents/:consentId/terminate",
  verifyUserSession,
  verifyGuardianshipForConsent,
  terminateChildConsent
);

export default r;
