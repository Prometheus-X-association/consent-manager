import { Schema, model } from "mongoose";
import { IPendingConsentValidation } from "../../types/models";

const pendingConsentValidationSchema = new Schema<IPendingConsentValidation>(
  {
    token: { type: String, required: true, unique: true },
    context: {
      privacyNotice: { type: String, required: true },
      dataProvider: { type: String, required: true },
      dataConsumer: { type: String, required: true },
      providerUser: { type: String },
      consumerUser: { type: String },
      providerUserIdentifier: { type: String },
      consumerUserIdentifier: { type: String },
      triggerDataExchange: { type: String },
      data: { type: String },
    },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

pendingConsentValidationSchema.index(
  { expiresAt: 1 },
  { expireAfterSeconds: 3600 }
);

const PendingConsentValidation = model<IPendingConsentValidation>(
  "PendingConsentValidation",
  pendingConsentValidationSchema
);

export default PendingConsentValidation;
