import Razorpay from "razorpay";

let cachedRazorpayInstance = null;
let cachedRazorpayKeySignature = "";
let testRazorpayClientOverride = null;

export function setTestRazorpayClient(mockClient) {
  testRazorpayClientOverride = mockClient || null;
}

export function getRazorpayInstance() {
  if (testRazorpayClientOverride && process.env.NODE_ENV === "test") {
    return testRazorpayClientOverride;
  }

  const keyId = process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || "";
  const keySecret =
    process.env.RAZORPAY_KEY_SECRET || process.env.VITE_RAZORPAY_KEY_SECRET || "";

  if (!keyId || !keySecret) {
    throw new Error("RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be configured.");
  }

  const sig = `${keyId}:${keySecret.slice(0, 6)}`;
  if (!cachedRazorpayInstance || cachedRazorpayKeySignature !== sig) {
    cachedRazorpayInstance = new Razorpay({
      key_id: keyId,
      key_secret: keySecret,
    });
    cachedRazorpayKeySignature = sig;
  }
  return cachedRazorpayInstance;
}

export const razorpay = new Proxy(
  {},
  {
    get(_target, prop) {
      return getRazorpayInstance()[prop];
    },
  }
);
