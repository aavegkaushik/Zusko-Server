import mongoose from "mongoose";
import { isCloudflareWorker } from "../utils/runtime.js";

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      default: "Guest",
    },

    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    isEmailVerified: {
      type: Boolean,
      default: false,
    },

    phone: {
      type: String,
      default: "",
    },

    // password: {
    //   type: String,
    // },

    avatar: {
      type: String,
      default: "",
    },

    loyaltyPoints: {
      type: Number,
      default: 0,
    },

    savedPaymentMethods: [
      {
        _id: {
          type: mongoose.Schema.Types.ObjectId,
          auto: true,
        },

        type: {
          type: String,
          enum: ["UPI", "CARD", "COD", "WALLET"],
          required: true,
        },

        provider: {
          type: String,
          default: "",
        },

        maskedDetails: {
          type: String,
          required: true,
        },

        gatewayCustomerId: {
          type: String,
          default: "",
        },

        gatewayToken: {
          type: String,
          default: "",
        },

        isDefault: {
          type: Boolean,
          default: false,
        },

        createdAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],

    referralCode: {
      type: String,
      unique: true,
    },

    isPhoneVerified: {
      type: Boolean,
      default: false,
    },

    role: {
      type: String,
      enum: ["user", "admin", "vendor", "superadmin"],
      default: "user",
    },

    // isEmailVerified: {
    //   type: Boolean,
    //   default: false,
    // },
  },
  {
    timestamps: true,
  },
);

const User =
  mongoose.models.User ||
  mongoose.model("User", userSchema);

// Safely drop legacy unique index on phone if present in long-lived Node server startup
if (!isCloudflareWorker() && User.collection) {
  User.collection.dropIndex("phone_1").catch(() => {});
}

export default User;
