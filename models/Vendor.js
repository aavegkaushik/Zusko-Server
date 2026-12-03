import mongoose from "mongoose";

const VendorSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true },
    email: { type: String, lowercase: true, trim: true },
    password: { type: String, required: true },
    isActive: { type: Boolean, default: true },
    avatar: { type: String, default: "" },
    role: {
      type: String,
      enum: ["admin", "vendor", "customer", "superadmin"],
      default: "vendor",
    },
    storeName: { type: String, default: "" },
    storeAddress: { type: String, default: "" },
    storePhone: { type: String, default: "" },
    notifications: {
      orderUpdates: { type: Boolean, default: true },
      marketing: { type: Boolean, default: true },
    },
  },
  { collection: "vendors" }
);

const Vendor =
  mongoose.models.Vendor || mongoose.model("Vendor", VendorSchema);

export default Vendor;
