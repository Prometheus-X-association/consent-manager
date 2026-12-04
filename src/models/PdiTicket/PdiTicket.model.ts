import crypto from "crypto";
import { Schema, model } from "mongoose";
import { IPdiTicket } from "../../types/models";

const pdiTicketSchema = new Schema<IPdiTicket>(
  {
    token: { type: String, required: true, unique: true },
    participant: {
      type: Schema.Types.ObjectId,
      ref: "Participant",
      required: true,
    },
    userIdentifier: {
      type: Schema.Types.ObjectId,
      ref: "UserIdentifier",
      required: true,
    },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

pdiTicketSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 300 });

/**
 * Hashes a PDI ticket before storage or lookup.
 */
export const hashPdiTicket = (ticket: string) =>
  crypto.createHash("sha256").update(ticket).digest("hex");

const PdiTicket = model<IPdiTicket>("PdiTicket", pdiTicketSchema);

export default PdiTicket;
